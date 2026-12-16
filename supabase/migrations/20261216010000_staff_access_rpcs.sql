-- Avoid staff login failures caused by direct admin_users RLS visibility.
-- These narrowly-scoped RPCs return only the authenticated staff profile and
-- directory fields required by the staff UI. They do not modify staff roles.
begin;

create or replace function public.current_staff_profile()
returns table(user_id uuid,role text,desk_label text,staff_email text)
language sql stable security definer set search_path = ''
as $$
  select au.user_id,au.role,au.desk_label,au.staff_email
  from public.admin_users au
  where au.user_id = auth.uid()
  limit 1
$$;

create or replace function public.list_staff_directory()
returns table(user_id uuid,staff_email text,role text,desk_label text,added_at timestamptz)
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not exists (select 1 from public.admin_users au where au.user_id = auth.uid()) then
    raise exception 'Authorized staff access is required.' using errcode = '42501';
  end if;
  return query
    select au.user_id,au.staff_email,au.role,au.desk_label,au.added_at
    from public.admin_users au
    order by au.added_at asc;
end;
$$;

revoke all on function public.current_staff_profile() from public,anon;
revoke all on function public.list_staff_directory() from public,anon;
grant execute on function public.current_staff_profile() to authenticated;
grant execute on function public.list_staff_directory() to authenticated;

notify pgrst,'reload schema';
commit;
