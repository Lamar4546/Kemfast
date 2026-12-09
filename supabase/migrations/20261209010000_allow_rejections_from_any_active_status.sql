-- Permit Desk 1 and Admin to reject an application at any active status.
-- This changes the status transition function only; it does not rewrite rows.
create or replace function public.set_application_status(p_application_id uuid, p_status text, p_notes text default null)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := public.kemlan_staff_role();
  v_old text;
  v_old_normalized text;
  v_current_desk text;
  v_note text := nullif(left(trim(coalesce(p_notes, '')), 4000), '');
  v_reopening boolean := false;
  v_email text := coalesce((select auth.jwt() ->> 'email'), 'System document-completeness trigger');
begin
  if p_status is null or p_status not in ('new','incomplete','processing','approved','rejected','fraud','cancelled','disbursed') then
    raise exception 'Choose a valid application status.' using errcode = '22023';
  end if;
  select status, current_desk into v_old, v_current_desk
  from public.loan_applications where id = p_application_id for update;
  if not found then raise exception 'Application not found.' using errcode = 'P0002'; end if;
  if v_old = p_status then return; end if;
  v_old_normalized := case when v_old = 'pending_approval' then 'processing' else v_old end;

  if v_old_normalized in ('approved','rejected','fraud','cancelled','disbursed')
     and p_status in ('new','incomplete','processing') then
    v_reopening := true;
    if v_role is distinct from 'admin' then raise exception 'Only an administrator can reopen a closed application.' using errcode = '42501'; end if;
    if v_note is null then raise exception 'Add a reason before reopening this application.' using errcode = '22023'; end if;
  elsif not (
    (v_old_normalized = 'new' and p_status in ('incomplete','processing','rejected'))
    or (v_old_normalized = 'incomplete' and p_status in ('processing','rejected'))
    or (v_old_normalized = 'processing' and p_status in ('approved','rejected','fraud','cancelled'))
    or (v_old_normalized = 'approved' and p_status in ('disbursed','cancelled'))
  ) then
    raise exception 'Cannot change application status from % to %.', v_old, p_status using errcode = '22023';
  end if;

  if p_status in ('rejected','fraud','cancelled') and v_note is null then
    raise exception 'Add a reason before saving the % status.', p_status using errcode = '22023';
  end if;

  if v_role is null then
    if auth.uid() is not null or v_old_normalized <> 'incomplete' or p_status <> 'processing' then
      raise exception 'Staff access required.' using errcode = '42501';
    end if;
  elsif v_role = 'desk1' then
    if p_status <> 'rejected'
       or v_old_normalized not in ('new','incomplete','processing')
       or v_current_desk <> 'desk1' then
      raise exception 'Desk 1 can reject active applications assigned to Desk 1.' using errcode = '42501';
    end if;
  elsif v_role = 'desk3' then
    if p_status <> 'disbursed' or v_old_normalized <> 'approved' or v_current_desk <> 'desk3' then
      raise exception 'Desk 3 can only mark an approved application assigned to Desk 3 as disbursed.' using errcode = '42501';
    end if;
  elsif v_role <> 'admin' then
    raise exception 'Only an administrator can change application status.' using errcode = '42501';
  end if;

  update public.loan_applications
  set status = p_status,
      workflow_stage = case
        when p_status = 'approved' then 'desk3_agreement'
        when p_status in ('rejected','fraud','cancelled','disbursed') then 'complete'
        else workflow_stage end,
      current_desk = case when p_status = 'approved' then 'desk3'
        when p_status in ('rejected','fraud','cancelled','disbursed') then 'admin'
        else current_desk end,
      assigned_desk = case when p_status = 'approved' then 'desk3'
        when p_status in ('rejected','fraud','cancelled','disbursed') then 'admin'
        else assigned_desk end,
      assigned_to = case when p_status in ('approved','rejected','fraud','cancelled','disbursed') then null
        else assigned_to end
  where id = p_application_id;
  insert into public.application_status_history
    (application_id, old_status, new_status, changed_by, changed_by_email, changed_by_role, note, rejection_email_status)
  values
    (p_application_id, v_old, p_status, auth.uid(), v_email, coalesce(v_role, 'system'),
      coalesce(v_note, case when v_reopening then 'Administrator reopened application.' else null end),
      case when p_status = 'rejected' then 'pending' else null end);
end;
$$;
revoke all on function public.set_application_status(uuid,text,text) from public, anon;
grant execute on function public.set_application_status(uuid,text,text) to authenticated;

notify pgrst, 'reload schema';
