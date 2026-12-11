-- In-app notifications for the employee or desk receiving a handoff.
-- Existing activity and application rows are preserved.
begin;

create table if not exists public.application_notifications (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null references public.loan_applications(id) on delete cascade,
  target_role text not null check (target_role in ('admin','desk1','desk2','desk3')),
  target_user uuid references auth.users(id) on delete set null,
  message text not null,
  created_at timestamptz not null default now(),
  read_at timestamptz
);
create index if not exists application_notifications_target_unread_idx
  on public.application_notifications(target_role,target_user,created_at desc) where read_at is null;
alter table public.application_notifications enable row level security;
revoke all on public.application_notifications from anon,authenticated;
grant select on public.application_notifications to authenticated;
grant update(read_at) on public.application_notifications to authenticated;

drop policy if exists "Recipients can view transfer notifications" on public.application_notifications;
create policy "Recipients can view transfer notifications" on public.application_notifications
  for select to authenticated using (
    exists (
      select 1 from public.admin_users au
      where au.user_id = (select auth.uid())
        and ((application_notifications.target_user is null and au.role = application_notifications.target_role)
          or application_notifications.target_user = (select auth.uid()))
    )
  );
drop policy if exists "Recipients can mark transfer notifications read" on public.application_notifications;
create policy "Recipients can mark transfer notifications read" on public.application_notifications
  for update to authenticated using (
    exists (
      select 1 from public.admin_users au
      where au.user_id = (select auth.uid())
        and ((application_notifications.target_user is null and au.role = application_notifications.target_role)
          or application_notifications.target_user = (select auth.uid()))
    )
  ) with check (
    exists (
      select 1 from public.admin_users au
      where au.user_id = (select auth.uid())
        and ((application_notifications.target_user is null and au.role = application_notifications.target_role)
          or application_notifications.target_user = (select auth.uid()))
    )
  );

create or replace function public.notify_application_desk_transfer()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := new.current_desk;
  v_label text;
begin
  if v_role is null or v_role not in ('admin','desk1','desk2','desk3') then return new; end if;
  -- An approval first updates the status/owner, then the workflow RPC attaches
  -- the selected Desk 3 employee. Notify only on the final assignment update.
  if new.assigned_to is null and new.status in ('approved','rejected','fraud','cancelled','disbursed') then return new; end if;
  if old.current_desk is not distinct from new.current_desk
     and old.assigned_to is not distinct from new.assigned_to then return new; end if;
  select desk_label into v_label from public.admin_users where user_id = auth.uid();
  insert into public.application_notifications(application_id,target_role,target_user,message)
  values (new.id,v_role,new.assigned_to,
    coalesce(v_label,case when auth.uid() is null then 'The system' else upper(coalesce(public.kemlan_staff_role(),'staff')) end)
    || ' transferred an application to your desk.');
  return new;
end;
$$;
revoke all on function public.notify_application_desk_transfer() from public,anon,authenticated;

drop trigger if exists loan_application_notify_desk_transfer on public.loan_applications;
create trigger loan_application_notify_desk_transfer
after update of current_desk,assigned_to on public.loan_applications
for each row execute function public.notify_application_desk_transfer();

notify pgrst,'reload schema';
commit;
