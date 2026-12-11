-- Queue application status emails and track each incomplete follow-up cycle.
-- No application, status-history, or uploaded-document rows are deleted.
begin;

alter table public.loan_applications
  add column if not exists incomplete_since timestamptz,
  add column if not exists incomplete_cycle_id uuid;

update public.loan_applications
set incomplete_since = coalesce(incomplete_since,now()),
    incomplete_cycle_id = coalesce(incomplete_cycle_id,gen_random_uuid())
where status = 'incomplete';
update public.loan_applications
set incomplete_since = null,incomplete_cycle_id = null
where status <> 'incomplete' and (incomplete_since is not null or incomplete_cycle_id is not null);

create table if not exists public.application_email_events (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null references public.loan_applications(id) on delete cascade,
  event_type text not null check (event_type in ('processing_started','fraud_cancelled','incomplete_reminder_1','incomplete_reminder_2','incomplete_reminder_3','incomplete_cancelled')),
  incomplete_cycle_id uuid,
  email_status text not null default 'pending' check (email_status in ('pending','sending','sent','failed','skipped')),
  recipient_email text,
  provider_message_id text,
  last_error text,
  attempt_count integer not null default 0,
  created_at timestamptz not null default now(),
  sent_at timestamptz
);
create unique index if not exists application_email_events_status_once_idx
  on public.application_email_events(application_id,event_type) where incomplete_cycle_id is null;
create unique index if not exists application_email_events_incomplete_cycle_idx
  on public.application_email_events(application_id,event_type,incomplete_cycle_id) where incomplete_cycle_id is not null;
create index if not exists application_email_events_pending_idx
  on public.application_email_events(email_status,created_at) where email_status in ('pending','failed');
alter table public.application_email_events enable row level security;
revoke all on public.application_email_events from public,anon,authenticated;
grant select,insert,update on public.application_email_events to service_role;

-- Track start/end of incomplete periods after the document completeness
-- trigger has determined the final NEW.status value.
create or replace function public.track_incomplete_application_cycle()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if new.status = 'incomplete' then
    if tg_op = 'INSERT' then
      new.incomplete_since := now();
      new.incomplete_cycle_id := gen_random_uuid();
    elsif old.status is distinct from 'incomplete' or old.incomplete_cycle_id is null then
      new.incomplete_since := now();
      new.incomplete_cycle_id := gen_random_uuid();
    else
      new.incomplete_since := old.incomplete_since;
      new.incomplete_cycle_id := old.incomplete_cycle_id;
    end if;
  else
    new.incomplete_since := null;
    new.incomplete_cycle_id := null;
  end if;
  return new;
end;
$$;
revoke all on function public.track_incomplete_application_cycle() from public,anon,authenticated;
drop trigger if exists zz_track_incomplete_application_cycle on public.loan_applications;
create trigger zz_track_incomplete_application_cycle
before insert or update of status,uploaded_documents on public.loan_applications
for each row execute function public.track_incomplete_application_cycle();

create or replace function public.enqueue_application_status_email()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if old.status is distinct from new.status and new.status in ('processing','fraud') then
    insert into public.application_email_events(application_id,event_type)
    values(new.id,case when new.status = 'processing' then 'processing_started' else 'fraud_cancelled' end)
    on conflict do nothing;
  end if;
  return new;
end;
$$;
revoke all on function public.enqueue_application_status_email() from public,anon,authenticated;
drop trigger if exists loan_application_enqueue_status_email on public.loan_applications;
create trigger loan_application_enqueue_status_email
after update of status on public.loan_applications
for each row execute function public.enqueue_application_status_email();

-- Day-four cancellation runs only after all three daily reminder messages have
-- been accepted by the email provider and the file is still incomplete.
create or replace function public.cancel_incomplete_application_after_reminders(p_application_id uuid,p_cycle_id uuid)
returns boolean language plpgsql security definer set search_path = ''
as $$
declare
  v_application public.loan_applications%rowtype;
  v_missing text[];
begin
  select * into v_application from public.loan_applications
    where id = p_application_id and status = 'incomplete' and incomplete_cycle_id = p_cycle_id
      and (incomplete_since at time zone 'America/Jamaica')::date <= (now() at time zone 'America/Jamaica')::date - 4
      and deleted_at is null
    for update;
  if not found then return false; end if;
  if exists (
    select required.event_type from (values ('incomplete_reminder_1'),('incomplete_reminder_2'),('incomplete_reminder_3')) required(event_type)
    left join public.application_email_events event
      on event.application_id = p_application_id and event.incomplete_cycle_id = p_cycle_id
        and event.event_type = required.event_type and event.email_status = 'sent'
    where event.id is null
  ) then return false; end if;
  v_missing := public.missing_required_loan_documents(v_application.uploaded_documents);
  if cardinality(v_missing) = 0 then return false; end if;
  update public.loan_applications set status = 'cancelled',current_desk = 'admin',assigned_desk = 'admin',assigned_to = null
    where id = p_application_id;
  insert into public.application_status_history
    (application_id,old_status,new_status,changed_by,changed_by_email,changed_by_role,note)
  values(p_application_id,'incomplete','cancelled',null,'Automated incomplete follow-up','system',
    'Cancelled after three daily missing-document reminders and four days without all required documents. Missing: ' || array_to_string(v_missing,', '));
  insert into public.application_email_events(application_id,event_type,incomplete_cycle_id)
    values(p_application_id,'incomplete_cancelled',p_cycle_id) on conflict do nothing;
  update public.document_upload_requests set revoked_at = now()
    where application_id = p_application_id and revoked_at is null;
  return true;
end;
$$;
revoke all on function public.cancel_incomplete_application_after_reminders(uuid,uuid) from public,anon,authenticated;
grant execute on function public.cancel_incomplete_application_after_reminders(uuid,uuid) to service_role;

notify pgrst,'reload schema';
commit;
