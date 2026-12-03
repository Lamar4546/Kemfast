-- Add the email field and admin-only directory visibility for the Staff Users page.
alter table public.admin_users add column if not exists staff_email text;

update public.admin_users a
set staff_email = u.email
from auth.users u
where u.id = a.user_id and a.staff_email is null;

drop policy if exists "Admins can view their own allowlist entry" on public.admin_users;
drop policy if exists "Staff can view their own role" on public.admin_users;
drop policy if exists "Staff and admins can view staff directory" on public.admin_users;
create policy "Staff and admins can view staff directory" on public.admin_users
  for select to authenticated
  using (user_id = (select auth.uid()) or (select public.is_kemlan_admin()));

grant select on public.admin_users to authenticated;
notify pgrst, 'reload schema';
