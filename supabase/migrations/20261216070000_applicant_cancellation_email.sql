-- Add applicant-requested cancellation emails and allow assigned desk staff
-- to record them. Existing applications and email history remain intact.
begin;

alter table public.application_email_events drop constraint if exists application_email_events_event_type_check;
alter table public.application_email_events add constraint application_email_events_event_type_check
  check (event_type in ('processing_started','fraud_cancelled','incomplete_reminder_1','incomplete_reminder_2','incomplete_reminder_3','incomplete_cancelled','applicant_cancelled'));

create or replace function public.set_application_status(
  p_application_id uuid,
  p_status text,
  p_notes text default null
)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := public.kemlan_staff_role();
  v_old text;
  v_old_normalized text;
  v_current_desk text;
  v_assigned_to uuid;
  v_documents jsonb;
  v_note text := nullif(left(trim(coalesce(p_notes,'')),4000),'');
  v_reopening boolean := false;
  v_email text := coalesce((select auth.jwt() ->> 'email'),'System status update');
begin
  if p_status is null or p_status not in ('completed','incomplete','processing','approved','rejected','fraud','cancelled','disbursed') then
    raise exception 'Choose a valid application status.' using errcode = '22023';
  end if;
  select status,current_desk,assigned_to,uploaded_documents into v_old,v_current_desk,v_assigned_to,v_documents
    from public.loan_applications where id = p_application_id for update;
  if not found then raise exception 'Application not found.' using errcode = 'P0002'; end if;
  if v_old = p_status then return; end if;
  v_old_normalized := case when v_old = 'new' then 'completed' when v_old = 'pending_approval' then 'processing' else v_old end;
  if v_old_normalized = p_status then return; end if;

  if v_old_normalized in ('approved','rejected','fraud','cancelled','disbursed') and p_status in ('completed','incomplete','processing') then
    v_reopening := true;
    if v_role is distinct from 'admin' then raise exception 'Only an administrator can reopen an application.' using errcode = '42501'; end if;
    if v_note is null then raise exception 'Add a reason before reopening this application.' using errcode = '22023'; end if;
    if p_status = 'processing' then raise exception 'Reopen as Completed first; Desk 1 starts Processing when an employee claims the application.' using errcode = '22023'; end if;
  elsif not (
    (v_old_normalized = 'completed' and p_status in ('processing','rejected','cancelled'))
    or (v_old_normalized = 'incomplete' and p_status in ('completed','rejected','cancelled'))
    or (v_old_normalized = 'processing' and p_status in ('approved','rejected','fraud','cancelled'))
    or (v_old_normalized = 'approved' and p_status in ('disbursed','cancelled','rejected'))
  ) then
    raise exception 'Cannot change application status from % to %.',v_old,p_status using errcode = '22023';
  end if;
  if p_status = 'completed' and cardinality(public.missing_required_loan_documents(v_documents)) > 0 then
    raise exception 'The application cannot be marked Completed until all required documents are uploaded.' using errcode = '22023';
  end if;
  if p_status in ('fraud','cancelled') and v_note is null then
    raise exception 'Add a reason before saving the % status.',p_status using errcode = '22023';
  end if;

  if v_role is null then
    raise exception 'Staff access required.' using errcode = '42501';
  elsif v_role = 'admin' then
    null;
  elsif v_role in ('desk1','desk2','desk3') then
    if p_status = 'rejected'
       and v_old_normalized in ('completed','incomplete','processing','approved')
       and v_current_desk = v_role and v_assigned_to is not distinct from auth.uid() then
      null;
    elsif p_status = 'cancelled'
       and v_old_normalized in ('completed','incomplete','processing','approved')
       and v_current_desk = v_role and v_assigned_to is not distinct from auth.uid()
       and ((v_role = 'desk1' and v_note = 'Cancelled by Kemlan.') or v_note = 'Cancelled at applicant request.') then
      null;
    elsif p_status = 'disbursed' and v_role = 'desk3' and v_old_normalized = 'approved'
       and v_current_desk = 'desk3' and v_assigned_to is not distinct from auth.uid() then
      null;
    else
      raise exception 'This desk can only reject or record an applicant-requested cancellation for its assigned application; Desk 1 can also cancel on behalf of Kemlan.' using errcode = '42501';
    end if;
  else
    raise exception 'Only an administrator can change application status.' using errcode = '42501';
  end if;

  update public.loan_applications set status = p_status,
    workflow_stage = case when p_status = 'approved' then 'desk3_agreement' when p_status in ('rejected','fraud','cancelled','disbursed') then 'complete' else workflow_stage end,
    current_desk = case when p_status = 'approved' then 'desk3' when p_status in ('rejected','fraud','cancelled','disbursed') then 'admin' else current_desk end,
    assigned_desk = case when p_status = 'approved' then 'desk3' when p_status in ('rejected','fraud','cancelled','disbursed') then 'admin' else assigned_desk end,
    assigned_to = case when p_status in ('approved','rejected','fraud','cancelled','disbursed') then null else assigned_to end
    where id = p_application_id;
  insert into public.application_status_history
    (application_id,old_status,new_status,changed_by,changed_by_email,changed_by_role,note,rejection_email_status)
  values (p_application_id,v_old,p_status,auth.uid(),v_email,coalesce(v_role,'system'),
    coalesce(v_note,case when v_reopening then 'Administrator reopened application.' else null end),
    case when p_status = 'rejected' then 'pending' else null end);
end;
$$;

revoke all on function public.set_application_status(uuid,text,text) from public,anon;
grant execute on function public.set_application_status(uuid,text,text) to authenticated;
notify pgrst,'reload schema';
commit;

