-- Track Desk 1 intake SLAs and notify Admin once when either deadline passes.
-- Additive only: existing application and notification records are preserved.
begin;

create extension if not exists pg_cron;

alter table public.loan_applications
  add column if not exists desk1_claimed_at timestamptz;

alter table public.application_notifications
  add column if not exists dedupe_key text;

create unique index if not exists application_notifications_dedupe_key_uidx
  on public.application_notifications(dedupe_key)
  where dedupe_key is not null;

create index if not exists loan_applications_desk1_sla_idx
  on public.loan_applications(current_desk,workflow_stage,assigned_to,created_at)
  where deleted_at is null;

-- Add working hours in Jamaica time. Saturday and Sunday are excluded; each
-- workday is 8:30 a.m. through 4:30 p.m. Jamaica time.
create or replace function public.add_jamaica_business_hours(
  p_start timestamptz,
  p_hours numeric
)
returns timestamptz
language plpgsql immutable set search_path = ''
as $$
declare
  v_local timestamp := p_start at time zone 'America/Jamaica';
  v_remaining numeric := greatest(coalesce(p_hours,0),0);
  v_day_start timestamp;
  v_open timestamp;
  v_close timestamp;
  v_available numeric;
  v_dow integer;
begin
  if p_start is null then return null; end if;
  loop
    v_day_start := date_trunc('day',v_local);
    v_dow := extract(dow from v_local)::integer;
    if v_dow = 0 or v_dow = 6 then
      v_local := v_day_start + case when v_dow = 6 then interval '2 days' else interval '1 day' end + interval '8 hours 30 minutes';
      continue;
    end if;
    v_open := v_day_start + interval '8 hours 30 minutes';
    v_close := v_day_start + interval '16 hours 30 minutes';
    if v_local < v_open then v_local := v_open; end if;
    if v_local >= v_close then
      v_local := v_day_start + interval '1 day 8 hours 30 minutes';
      continue;
    end if;
    v_available := extract(epoch from (v_close - v_local)) / 3600.0;
    if v_remaining <= v_available then
      return (v_local + make_interval(secs => (v_remaining * 3600)::double precision)) at time zone 'America/Jamaica';
    end if;
    v_remaining := v_remaining - v_available;
    v_local := v_day_start + interval '1 day 8 hours 30 minutes';
  end loop;
end;
$$;

revoke all on function public.add_jamaica_business_hours(timestamptz,numeric) from public,anon,authenticated;

create or replace function public.set_desk1_claimed_at()
returns trigger
language plpgsql set search_path = ''
as $$
begin
  if coalesce(new.current_desk,new.assigned_desk,'desk1') = 'desk1' and new.assigned_to is not null then
    if tg_op = 'INSERT' then
      new.desk1_claimed_at := coalesce(new.desk1_claimed_at,now());
    elsif old.assigned_to is distinct from new.assigned_to
       or coalesce(old.current_desk,old.assigned_desk,'desk1') is distinct from coalesce(new.current_desk,new.assigned_desk,'desk1') then
      new.desk1_claimed_at := now();
    end if;
  else
    new.desk1_claimed_at := null;
  end if;
  return new;
end;
$$;

drop trigger if exists loan_applications_set_desk1_claimed_at on public.loan_applications;
create trigger loan_applications_set_desk1_claimed_at
before insert or update on public.loan_applications
for each row execute function public.set_desk1_claimed_at();

-- Existing Desk 1 assignments start their SLA from the application submission
-- timestamp. This update only fills the newly-added timestamp when absent.
update public.loan_applications
set desk1_claimed_at = created_at
where coalesce(current_desk,assigned_desk,'desk1') = 'desk1'
  and workflow_stage = 'desk1_intake'
  and assigned_to is not null
  and desk1_claimed_at is null;

create or replace function public.notify_overdue_desk1_sla()
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_application record;
  v_inserted integer := 0;
  v_anchor timestamptz;
  v_dedupe text;
  v_message text;
  v_reference text;
begin
  for v_application in
    select id,first_name,middle_name,last_name,created_at,desk1_claimed_at,assigned_to
    from public.loan_applications
    where deleted_at is null
      and coalesce(current_desk,assigned_desk,'desk1') = 'desk1'
      and coalesce(workflow_stage,'desk1_intake') = 'desk1_intake'
      and lower(coalesce(status,'')) not in ('approved','rejected','fraud','cancelled','disbursed')
      and (assigned_to is null or desk1_claimed_at is not null)
  loop
    if v_application.assigned_to is null then
      v_anchor := v_application.created_at;
      v_dedupe := 'desk1-unclaimed-24h:' || v_application.id::text;
      v_message := 'Desk 1 has not claimed this application within 24 business hours.';
    else
      v_anchor := v_application.desk1_claimed_at;
      v_dedupe := 'desk1-claimed-3days:' || v_application.id::text;
      v_message := 'Desk 1 has not completed or transferred this application within 3 business days of claiming it.';
    end if;
    if v_anchor is null or now() < public.add_jamaica_business_hours(v_anchor,24) then continue; end if;
    v_reference := upper(substr(v_application.id::text,1,8));
    v_message := coalesce(nullif(trim(concat_ws(' ',v_application.first_name,v_application.middle_name,v_application.last_name)),''),'Applicant')
      || ' · ' || v_reference || ': ' || v_message;
    insert into public.application_notifications(application_id,target_role,target_user,message,dedupe_key)
    values(v_application.id,'admin',null,v_message,v_dedupe)
    on conflict(dedupe_key) where dedupe_key is not null do nothing;
    if found then v_inserted := v_inserted + 1; end if;
  end loop;
  return v_inserted;
end;
$$;

revoke all on function public.notify_overdue_desk1_sla() from public,anon,authenticated;

select cron.schedule(
  'kemlan-desk1-business-sla',
  '*/15 * * * *',
  'select public.notify_overdue_desk1_sla();'
);

notify pgrst,'reload schema';
commit;
