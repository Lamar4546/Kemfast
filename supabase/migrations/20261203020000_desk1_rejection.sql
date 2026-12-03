-- Let Desk 1 close an intake file as rejected with a recorded reason.
-- Admins retain all existing status controls; no application rows are removed.

create or replace function public.set_application_status(p_application_id uuid, p_status text, p_notes text default null)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := public.kemlan_staff_role();
  v_email text := coalesce((select auth.jwt() ->> 'email'), 'staff');
  v_old text;
  v_assigned_desk text;
  v_stage text;
  v_notes text := nullif(left(trim(coalesce(p_notes, '')),4000),'');
begin
  if v_role is null then raise exception 'Staff access required.' using errcode = '42501'; end if;
  if p_status is null or p_status not in ('new','incomplete','processing','approved','rejected','fraud','cancelled') then
    raise exception 'Invalid application status.' using errcode = '22023';
  end if;
  select status, assigned_desk, workflow_stage into v_old, v_assigned_desk, v_stage
  from public.loan_applications where id = p_application_id for update;
  if not found then raise exception 'Application not found.' using errcode = 'P0002'; end if;

  if v_role = 'desk1' then
    if p_status <> 'rejected' then raise exception 'Desk 1 can only reject an application through this action.' using errcode = '42501'; end if;
    if v_assigned_desk <> 'desk1' or v_stage <> 'desk1_intake' then
      raise exception 'This application is no longer assigned to Desk 1 intake.' using errcode = '42501';
    end if;
    if v_notes is null then raise exception 'Add a reason before rejecting this application.' using errcode = '22023'; end if;
  elsif v_role <> 'admin' then
    raise exception 'Only Desk 1 or an administrator can change this application status.' using errcode = '42501';
  end if;

  update public.loan_applications
  set status = p_status,
      workflow_stage = case when p_status in ('approved','rejected','fraud','cancelled') then 'complete' else workflow_stage end,
      assigned_desk = case when p_status in ('approved','rejected','fraud','cancelled') then 'admin' else assigned_desk end
  where id = p_application_id;

  insert into public.application_activity (application_id, actor_id, actor_email, actor_role, action, notes)
  values (
    p_application_id,
    auth.uid(),
    v_email,
    v_role,
    case when v_role = 'desk1' then 'Desk 1 rejected the application' else 'Admin changed status from ' || coalesce(v_old, 'new') || ' to ' || p_status end,
    v_notes
  );
end;
$$;
revoke all on function public.set_application_status(uuid,text,text) from public;
grant execute on function public.set_application_status(uuid,text,text) to authenticated;

notify pgrst, 'reload schema';
