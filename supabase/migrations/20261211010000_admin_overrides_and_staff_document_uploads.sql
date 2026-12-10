-- Give administrators full workflow/status control, allow document uploads from
-- every staff desk, and remove the required-document transfer gate.
-- No existing application rows or uploaded objects are deleted.
begin;

-- Desk transfers never depend on the applicant having uploaded every file.
-- Document completeness remains visible as Completed/Incomplete while files
-- are being gathered; Processing is still started by Desk 1 claiming work.
create or replace function public.set_loan_document_completeness()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  v_missing integer;
begin
  v_missing := cardinality(public.missing_required_loan_documents(new.uploaded_documents));
  if tg_op = 'INSERT' then
    new.status := case when v_missing > 0 then 'incomplete' else 'completed' end;
  elsif old.status in ('new','completed','incomplete','pending_approval') then
    if v_missing > 0 then
      new.status := 'incomplete';
    elsif old.current_desk = 'desk1' and old.workflow_stage = 'desk1_intake' and old.assigned_to is not null then
      new.status := 'processing';
    else
      new.status := 'completed';
    end if;
  end if;
  return new;
end;
$$;

-- Append only a verified object for an application visible to the caller's desk.
create or replace function public.append_application_document(p_application_id uuid,p_document jsonb)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := public.kemlan_staff_role();
  v_path text := p_document ->> 'path';
  v_type text := p_document ->> 'document_type';
  v_name text := p_document ->> 'name';
begin
  if v_role is null or v_role not in ('admin','desk1','desk2','desk3') then
    raise exception 'Authorized staff access is required.' using errcode = '42501';
  end if;
  if jsonb_typeof(p_document) <> 'object'
     or v_path is null or v_path not like p_application_id::text || '/%'
     or v_name is null or length(v_name) > 180
     or v_type not in ('Government ID','TRN','Recent photograph','Proof of address / JP letter','3 months payslips','2 months bank statements','Work ID')
     or coalesce(p_document ->> 'content_type','') not in ('application/pdf','image/jpeg') then
    raise exception 'The uploaded document details are invalid.' using errcode = '22023';
  end if;
  if v_type = '2 months bank statements' and p_document ->> 'content_type' <> 'application/pdf' then
    raise exception 'Bank statements must be PDF files.' using errcode = '22023';
  end if;
  if not exists (select 1 from storage.objects where bucket_id = 'loan-documents' and name = v_path) then
    raise exception 'The uploaded file could not be verified in secure storage.' using errcode = '22023';
  end if;
  perform 1 from public.loan_applications where id = p_application_id and deleted_at is null for update;
  if not found then raise exception 'Application not found or archived.' using errcode = 'P0002'; end if;
  update public.loan_applications
    set uploaded_documents = coalesce(uploaded_documents,'[]'::jsonb) || jsonb_build_array(p_document)
    where id = p_application_id;
  insert into public.application_activity(application_id,actor_id,actor_email,actor_role,action,from_stage,to_stage,notes)
    select p_application_id,auth.uid(),coalesce(auth.jwt() ->> 'email','staff'),v_role,
      'Uploaded applicant document',workflow_stage,workflow_stage,v_type || ' · ' || v_name
    from public.loan_applications where id = p_application_id;
end;
$$;
revoke all on function public.append_application_document(uuid,jsonb) from public,anon;
grant execute on function public.append_application_document(uuid,jsonb) to authenticated;

-- Admin can set any supported status at any time. Desk-specific restrictions
-- continue to apply to non-admin users.
create or replace function public.set_application_status(p_application_id uuid,p_status text,p_notes text default null)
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
  if p_status in ('rejected','fraud','cancelled') and v_note is null then
    raise exception 'Add a reason before saving the % status.',p_status using errcode = '22023';
  end if;
  if v_old_normalized in ('approved','rejected','fraud','cancelled','disbursed')
     and p_status in ('completed','incomplete','processing') then
    v_reopening := true;
    if v_role is distinct from 'admin' then raise exception 'Only an administrator can reopen an application.' using errcode = '42501'; end if;
    if v_note is null then raise exception 'Add a reason before reopening this application.' using errcode = '22023'; end if;
  end if;
  if p_status = 'completed' and cardinality(public.missing_required_loan_documents(v_documents)) > 0 then
    raise exception 'The application cannot be marked Completed until all required documents are uploaded.' using errcode = '22023';
  end if;
  if v_role is null then
    raise exception 'Staff access required.' using errcode = '42501';
  elsif v_role = 'admin' then
    null; -- Admin status override is deliberately not constrained by workflow.
  elsif v_role = 'desk1' then
    if p_status <> 'rejected' or v_old_normalized not in ('completed','incomplete','processing')
       or v_current_desk <> 'desk1' or v_assigned_to is distinct from auth.uid() then
      raise exception 'Desk 1 can reject active applications assigned to the signed-in employee.' using errcode = '42501';
    end if;
  elsif v_role = 'desk3' then
    if p_status <> 'disbursed' or v_old_normalized <> 'approved' or v_current_desk <> 'desk3'
       or v_assigned_to is distinct from auth.uid() then
      raise exception 'Desk 3 can only mark its assigned approved application as disbursed.' using errcode = '42501';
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

-- Staff can follow their normal stage workflow. Administrators may operate a
-- stage directly from the Admin workspace, without signing into a desk account.
create or replace function public.advance_application(
  p_application_id uuid,
  p_notes text default null,
  p_recommendation text default null,
  p_decision text default null,
  p_recommended_amount numeric default null,
  p_report jsonb default null,
  p_assigned_to uuid default null
)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := public.kemlan_staff_role();
  v_stage text;
  v_desk text;
  v_status text;
  v_owner uuid;
  v_next text;
  v_assignee text;
  v_actor_label text;
  v_target_label text;
  v_notes text := nullif(left(trim(coalesce(p_notes,'')),4000),'');
  v_requested_amount numeric;
  v_has_assessment boolean;
  v_approved_amount text;
  v_target_status text;
begin
  if v_role is null then raise exception 'Staff access required.' using errcode = '42501'; end if;
  select desk_label into v_actor_label from public.admin_users where user_id = auth.uid();
  select workflow_stage,current_desk,status,assigned_to,loan_amount,desk2_assessment is not null
    into v_stage,v_desk,v_status,v_owner,v_requested_amount,v_has_assessment
    from public.loan_applications where id = p_application_id and deleted_at is null for update;
  if not found then raise exception 'Application not found.' using errcode = 'P0002'; end if;
  if v_role <> 'admin' and v_owner is distinct from auth.uid() then raise exception 'Claim this application before working on it.' using errcode = '42501'; end if;

  if v_stage = 'desk1_intake' and (v_role in ('desk1','admin')) then
    if v_notes is null then raise exception 'Add the intake notes before transferring.' using errcode = '22023'; end if;
    select desk_label into v_target_label from public.admin_users where user_id = p_assigned_to and role = 'desk2';
    if not found then raise exception 'Choose a Desk 2 employee to receive this application.' using errcode = '22023'; end if;
    v_next := 'desk2_review'; v_assignee := 'desk2';
    update public.loan_applications set desk1_notes = v_notes,workflow_stage = v_next,current_desk = v_assignee,assigned_desk = v_assignee,assigned_to = p_assigned_to where id = p_application_id;
  elsif v_stage = 'desk2_review' and v_role in ('desk2','admin') then
    if v_notes is null then raise exception 'Add the Desk 2 findings before transferring.' using errcode = '22023'; end if;
    if p_report is null or jsonb_typeof(p_report) <> 'object'
       or nullif(trim(coalesce(p_report ->> 'analyst_report','')),'') is null
       or coalesce(p_report ->> 'recommendation','') not in ('approve','approve_with_conditions','refer','decline')
       or coalesce(p_report ->> 'certification_confirmed','') <> 'Yes' then raise exception 'Complete the Desk 2 assessment and analyst certification before submitting.' using errcode = '22023'; end if;
    if p_recommendation is null or p_recommendation not in ('approve','decline','review') then raise exception 'Choose an affordability recommendation.' using errcode = '22023'; end if;
    if (p_report ->> 'recommendation' in ('approve','approve_with_conditions') and p_recommendation <> 'approve')
       or (p_report ->> 'recommendation' = 'decline' and p_recommendation <> 'decline')
       or (p_report ->> 'recommendation' = 'refer' and p_recommendation <> 'review') then raise exception 'Recommendation fields do not match.' using errcode = '22023'; end if;
    if p_recommendation = 'approve' and (p_recommended_amount is null or p_recommended_amount < 1 or p_recommended_amount > v_requested_amount) then raise exception 'Enter a recommended amount between JMD $1 and the requested amount.' using errcode = '22023'; end if;
    if p_recommendation <> 'approve' then p_recommended_amount := null; end if;
    select desk_label into v_target_label from public.admin_users where user_id = p_assigned_to and role = 'admin';
    if not found then raise exception 'Choose an administrator to receive this assessment.' using errcode = '22023'; end if;
    v_next := 'admin_review'; v_assignee := 'admin';
    update public.loan_applications set desk2_review_notes = v_notes,desk2_recommendation = p_recommendation,
      desk2_recommended_amount = p_recommended_amount,desk2_assessment = p_report,desk2_assessment_notes = v_notes,
      workflow_stage = v_next,current_desk = v_assignee,assigned_desk = v_assignee,assigned_to = p_assigned_to where id = p_application_id;
  elsif v_stage = 'admin_review' and v_role = 'admin' then
    if v_notes is null then raise exception 'Add the administrative decision notes.' using errcode = '22023'; end if;
    if p_decision is null or p_decision not in ('approve','approve_with_conditions','reject','fraud','cancel') then raise exception 'Choose an administrative decision.' using errcode = '22023'; end if;
    if p_decision in ('approve','approve_with_conditions') and v_has_assessment then
      v_approved_amount := p_report ->> 'approved_amount';
      if coalesce(v_approved_amount,'') !~ '^[0-9]+(\.[0-9]+)?$' or v_approved_amount::numeric < 1 or v_approved_amount::numeric > v_requested_amount or nullif(trim(coalesce(p_report ->> 'approved_term','')),'') is null then
        raise exception 'Enter the approved loan amount and term in the management decision.' using errcode = '22023';
      end if;
    end if;
    if p_decision in ('approve','approve_with_conditions') then
      select desk_label into v_target_label from public.admin_users where user_id = p_assigned_to and role = 'desk3';
      if not found then raise exception 'Choose a Desk 3 employee to receive this approved application.' using errcode = '22023'; end if;
    end if;
    v_target_status := case p_decision when 'approve' then 'approved' when 'approve_with_conditions' then 'approved' when 'reject' then 'rejected' when 'fraud' then 'fraud' else 'cancelled' end;
    perform public.set_application_status(p_application_id,v_target_status,v_notes);
    if v_target_status = 'approved' then
      v_next := 'desk3_agreement'; v_assignee := 'desk3';
      update public.loan_applications set admin_review_notes = v_notes,admin_decision = p_decision,
        desk2_assessment = case when v_has_assessment and p_report is not null then p_report else desk2_assessment end,
        workflow_stage = v_next,current_desk = v_assignee,assigned_desk = v_assignee,assigned_to = p_assigned_to where id = p_application_id;
    else
      v_next := 'complete'; v_assignee := 'admin';
      update public.loan_applications set admin_review_notes = v_notes,admin_decision = p_decision,
        desk2_assessment = case when v_has_assessment and p_report is not null then p_report else desk2_assessment end,
        workflow_stage = v_next,current_desk = v_assignee,assigned_desk = v_assignee,assigned_to = null where id = p_application_id;
    end if;
  elsif v_stage = 'desk3_agreement' and v_role in ('desk3','admin') then
    if v_notes is null then raise exception 'Record the agreement and disbursement details before marking this loan disbursed.' using errcode = '22023'; end if;
    perform public.set_application_status(p_application_id,'disbursed',v_notes);
    update public.loan_applications set desk3_agreement_notes = v_notes,workflow_stage = 'complete',current_desk = 'admin',assigned_desk = 'admin',assigned_to = null where id = p_application_id;
    v_next := 'complete'; v_assignee := 'admin';
  else
    raise exception 'This stage does not have a workflow action available.' using errcode = '42501';
  end if;
  insert into public.application_activity(application_id,actor_id,actor_email,actor_role,action,from_stage,to_stage,notes)
    values(p_application_id,auth.uid(),coalesce(auth.jwt() ->> 'email','staff'),v_role,
      case when v_stage = 'desk1_intake' then coalesce(v_actor_label,'Desk 1') || ' transferred application to ' || coalesce(v_target_label,'Desk 2')
        when v_stage = 'desk2_review' then coalesce(v_actor_label,'Desk 2') || ' submitted findings to ' || coalesce(v_target_label,'Admin')
        when v_stage = 'admin_review' and v_target_status = 'approved' then 'Administrator approved and assigned application to ' || coalesce(v_target_label,'Desk 3')
        when v_stage = 'admin_review' then 'Administrator recorded final decision: ' || coalesce(p_decision,'')
        else coalesce(v_actor_label,'Desk 3') || ' marked the loan as disbursed' end,
      v_stage,coalesce(v_next,v_stage),v_notes);
end;
$$;
revoke all on function public.advance_application(uuid,text,text,text,numeric,jsonb,uuid) from public,anon;
grant execute on function public.advance_application(uuid,text,text,text,numeric,jsonb,uuid) to authenticated;

notify pgrst,'reload schema';
commit;
