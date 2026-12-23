-- Record ownership changes for every desk. Recover historical claims from activity when available.
begin;
alter table public.loan_applications add column if not exists claimed_at timestamptz;

create or replace function public.set_application_claimed_at()
returns trigger language plpgsql set search_path = ''
as $$
begin
  if new.assigned_to is null then
    new.claimed_at := null;
  elsif tg_op = 'INSERT' then
    new.claimed_at := coalesce(new.claimed_at,now());
  elsif old.assigned_to is distinct from new.assigned_to
     or coalesce(old.current_desk,old.assigned_desk) is distinct from coalesce(new.current_desk,new.assigned_desk) then
    new.claimed_at := now();
  else
    new.claimed_at := coalesce(old.claimed_at,new.claimed_at);
  end if;
  return new;
end;
$$;
drop trigger if exists loan_applications_set_claimed_at on public.loan_applications;
create trigger loan_applications_set_claimed_at before insert or update on public.loan_applications
for each row execute function public.set_application_claimed_at();
revoke all on function public.set_application_claimed_at() from public,anon,authenticated;

with claims as (
  select distinct on (application_id,actor_id,actor_role) application_id,actor_id,actor_role,created_at
  from public.application_activity where action like 'Claimed application as %'
  order by application_id,actor_id,actor_role,created_at desc
)
update public.loan_applications a set claimed_at = c.created_at
from claims c where a.id = c.application_id and a.assigned_to = c.actor_id
  and coalesce(a.current_desk,a.assigned_desk,'desk1') = c.actor_role and a.claimed_at is null;

-- Desk 1 already records this timestamp. Never invent a time for missing audit records.
update public.loan_applications set claimed_at = desk1_claimed_at
where claimed_at is null and assigned_to is not null
  and coalesce(current_desk,assigned_desk,'desk1') = 'desk1' and desk1_claimed_at is not null;
notify pgrst,'reload schema';
commit;
