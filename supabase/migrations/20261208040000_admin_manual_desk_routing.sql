-- Allow admins to route an application to any desk without changing its status.
-- Admin rerouting may intentionally override the Desk 1 document handoff guard;
-- Desk 1's own transfer remains subject to the required-document check.

create or replace function public.guard_desk2_document_handoff()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  missing text[];
begin
  if public.kemlan_staff_role() = 'admin' then return new; end if;
  if old.assigned_desk = 'desk1' and new.assigned_desk = 'desk2' then
    missing := public.missing_required_loan_documents(new.uploaded_documents);
    if cardinality(missing) > 0 then
      raise exception 'Cannot transfer to Desk 2. Missing required uploads: %', array_to_string(missing, ', ')
        using errcode = '22023';
    end if;
  end if;
  return new;
end;
$$;

create or replace function public.assign_application_owner(
  p_application_id uuid,
  p_current_desk text,
  p_assigned_to uuid default null
)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  v_status text;
  v_old_stage text;
  v_next_stage text;
  v_email text := coalesce((select auth.jwt() ->> 'email'), 'staff');
begin
  if public.kemlan_staff_role() is distinct from 'admin' then
    raise exception 'Administrator access required.' using errcode = '42501';
  end if;
  if p_current_desk not in ('desk1','desk2','desk3','admin') then
    raise exception 'Choose a valid desk owner.' using errcode = '22023';
  end if;
  if p_assigned_to is not null and not exists (
    select 1 from public.admin_users where user_id = p_assigned_to and role = p_current_desk
  ) then
    raise exception 'The selected staff member does not belong to that desk.' using errcode = '22023';
  end if;

  select status, workflow_stage into v_status, v_old_stage
  from public.loan_applications
  where id = p_application_id and deleted_at is null
  for update;
  if not found then raise exception 'Application not found or archived.' using errcode = 'P0002'; end if;

  v_next_stage := case
    when v_status in ('approved','rejected','fraud','cancelled','disbursed') then 'complete'
    when p_current_desk = 'desk1' then 'desk1_intake'
    when p_current_desk = 'desk2' then 'desk2_review'
    when p_current_desk = 'desk3' then 'desk3_agreement'
    else 'admin_review'
  end;

  update public.loan_applications
  set current_desk = p_current_desk,
      assigned_desk = p_current_desk,
      assigned_to = p_assigned_to,
      workflow_stage = v_next_stage
  where id = p_application_id;

  insert into public.application_activity
    (application_id, actor_id, actor_email, actor_role, action, from_stage, to_stage, notes)
  values
    (p_application_id, auth.uid(), v_email, 'admin',
     'Administrator reassigned application to ' || case when p_current_desk = 'admin' then 'Admin' else upper(p_current_desk) end,
     v_old_stage, v_next_stage,
     'Application status was not changed (' || v_status || ').');
end;
$$;
revoke all on function public.assign_application_owner(uuid,text,uuid) from public, anon;
grant execute on function public.assign_application_owner(uuid,text,uuid) to authenticated;

notify pgrst, 'reload schema';
