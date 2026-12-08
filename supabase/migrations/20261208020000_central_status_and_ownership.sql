-- Add a central status transition path and separate desk ownership from status.
-- Existing applications and their existing fields are retained. current_desk is
-- backfilled from assigned_desk; assigned_desk remains as a compatibility field.

alter table public.loan_applications
  add column if not exists current_desk text,
  add column if not exists assigned_to uuid references auth.users(id) on delete set null;

update public.loan_applications
set current_desk = case when assigned_desk in ('desk1','desk2','desk3','admin') then assigned_desk else 'desk1' end
where current_desk is null;

alter table public.loan_applications alter column current_desk set default 'desk1';
alter table public.loan_applications alter column current_desk set not null;
alter table public.loan_applications drop constraint if exists loan_applications_current_desk_check;
alter table public.loan_applications add constraint loan_applications_current_desk_check
  check (current_desk in ('desk1','desk2','desk3','admin'));
create index if not exists loan_applications_current_desk_created_idx
  on public.loan_applications (current_desk, created_at desc);

-- pending_approval remains accepted only so pre-existing rows are not rewritten;
-- the UI and all future status changes treat it as legacy Processing.
alter table public.loan_applications drop constraint if exists loan_applications_status_check;
alter table public.loan_applications add constraint loan_applications_status_check
  check (status in ('new','incomplete','pending_approval','processing','approved','rejected','fraud','cancelled','disbursed'));

create table if not exists public.application_status_history (
  id bigint generated always as identity primary key,
  application_id uuid not null references public.loan_applications(id) on delete cascade,
  old_status text,
  new_status text not null,
  changed_by uuid references auth.users(id) on delete set null,
  changed_by_email text not null,
  changed_by_role text not null check (changed_by_role in ('admin','desk1','desk2','desk3','applicant','system')),
  changed_at timestamptz not null default now(),
  note text,
  rejection_email_status text check (rejection_email_status is null or rejection_email_status in ('pending','sending','sent','failed')),
  rejection_email_sent_at timestamptz,
  rejection_email_error text,
  check (old_status is null or old_status in ('new','incomplete','pending_approval','processing','approved','rejected','fraud','cancelled','disbursed')),
  check (new_status in ('new','incomplete','pending_approval','processing','approved','rejected','fraud','cancelled','disbursed'))
);
-- Keep reruns safe if an earlier copy created the history table before the
-- rejection-email delivery fields were added.
alter table public.application_status_history
  add column if not exists rejection_email_status text,
  add column if not exists rejection_email_sent_at timestamptz,
  add column if not exists rejection_email_error text;
alter table public.application_status_history drop constraint if exists application_status_history_rejection_email_status_check;
alter table public.application_status_history add constraint application_status_history_rejection_email_status_check
  check (rejection_email_status is null or rejection_email_status in ('pending','sending','sent','failed'));
create index if not exists application_status_history_application_idx
  on public.application_status_history (application_id, changed_at desc);
alter table public.application_status_history enable row level security;
revoke all on public.application_status_history from anon, authenticated;
grant select on public.application_status_history to authenticated;
drop policy if exists "Staff can view application status history" on public.application_status_history;
create policy "Staff can view application status history" on public.application_status_history
  for select to authenticated using (
    exists (
      select 1 from public.loan_applications a
      where a.id = application_status_history.application_id
        and ((select public.kemlan_staff_role()) = 'admin'
          or a.current_desk = (select public.kemlan_staff_role())
          or a.status in ('approved','rejected','fraud','cancelled','disbursed')
          or a.deleted_at is not null)
    )
  );

create or replace function public.record_initial_application_status()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  insert into public.application_status_history
    (application_id, old_status, new_status, changed_by, changed_by_email, changed_by_role, note)
  values
    (new.id, null, new.status, null, 'Applicant submission', 'applicant', 'Initial status assigned on submission.');
  return new;
end;
$$;
drop trigger if exists loan_application_record_initial_status on public.loan_applications;
create trigger loan_application_record_initial_status
after insert on public.loan_applications
for each row execute function public.record_initial_application_status();

-- One status writer. It changes only status and writes the corresponding history row.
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
    (v_old_normalized = 'new' and p_status in ('incomplete','processing'))
    or (v_old_normalized = 'incomplete' and p_status = 'processing')
    or (v_old_normalized = 'processing' and p_status in ('approved','rejected','fraud','cancelled'))
    or (v_old_normalized = 'approved' and p_status in ('disbursed','cancelled'))
  ) then
    raise exception 'Cannot change application status from % to %.', v_old, p_status using errcode = '22023';
  end if;

  if p_status in ('rejected','fraud','cancelled') and v_note is null then
    raise exception 'Add a reason before saving the % status.', p_status using errcode = '22023';
  end if;

  if v_role is null then
    -- This branch is reachable only from the private upload-completeness trigger.
    if auth.uid() is not null or v_old_normalized <> 'incomplete' or p_status <> 'processing' then
      raise exception 'Staff access required.' using errcode = '42501';
    end if;
  elsif v_role = 'desk1' then
    if p_status <> 'rejected' or v_old_normalized <> 'processing' or v_current_desk <> 'desk1' then
      raise exception 'Desk 1 can only reject a Processing application assigned to Desk 1.' using errcode = '42501';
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

-- Public form inserts are allowed only their initial workflow states. The insert
-- trigger derives that initial status from uploaded required documents.
create or replace function public.set_loan_document_completeness()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if cardinality(public.missing_required_loan_documents(new.uploaded_documents)) > 0 then
    new.status := 'incomplete';
  else
    new.status := 'processing';
  end if;
  return new;
end;
$$;
drop trigger if exists loan_application_document_completeness_insert on public.loan_applications;
drop trigger if exists loan_application_document_completeness_update on public.loan_applications;
create trigger loan_application_document_completeness_insert
before insert on public.loan_applications
for each row execute function public.set_loan_document_completeness();

create or replace function public.advance_complete_uploads_to_processing()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if old.status = 'incomplete'
     and cardinality(public.missing_required_loan_documents(new.uploaded_documents)) = 0 then
    perform public.set_application_status(new.id, 'processing', 'Required documents received; automatically moved to Processing.');
  end if;
  return new;
end;
$$;
drop trigger if exists loan_application_complete_uploads_processing on public.loan_applications;
create trigger loan_application_complete_uploads_processing
after update of uploaded_documents on public.loan_applications
for each row execute function public.advance_complete_uploads_to_processing();

-- Prevent direct REST status writes; all staff status changes go through the RPC.
revoke update (status) on public.loan_applications from anon, authenticated;

-- current_desk controls work queues; terminal records remain visible to staff on
-- their status pages. Keep assigned_desk mirrored for older integrations.
drop policy if exists "Assigned desk or admin can view applications" on public.loan_applications;
drop policy if exists "Staff can view assigned and terminal applications" on public.loan_applications;
drop policy if exists "Staff can view current desk and terminal applications" on public.loan_applications;
create policy "Staff can view current desk and terminal applications" on public.loan_applications
  for select to authenticated using (
    (select public.kemlan_staff_role()) = 'admin'
    or current_desk = (select public.kemlan_staff_role())
    or status in ('approved','rejected','fraud','cancelled','disbursed')
    or deleted_at is not null
  );

-- Changing ownership never writes status.
create or replace function public.assign_application_owner(p_application_id uuid, p_current_desk text, p_assigned_to uuid default null)
returns void language plpgsql security definer set search_path = ''
as $$
begin
  if public.kemlan_staff_role() is distinct from 'admin' then raise exception 'Administrator access required.' using errcode = '42501'; end if;
  if p_current_desk not in ('desk1','desk2','desk3','admin') then raise exception 'Choose a valid desk owner.' using errcode = '22023'; end if;
  if p_assigned_to is not null and not exists (
    select 1 from public.admin_users where user_id = p_assigned_to and role = p_current_desk
  ) then raise exception 'The selected staff member does not belong to that desk.' using errcode = '22023'; end if;
  update public.loan_applications
  set current_desk = p_current_desk,
      assigned_desk = p_current_desk,
      assigned_to = p_assigned_to
  where id = p_application_id and deleted_at is null;
  if not found then raise exception 'Application not found or deleted.' using errcode = 'P0002'; end if;
end;
$$;
revoke all on function public.assign_application_owner(uuid,text,uuid) from public, anon;
grant execute on function public.assign_application_owner(uuid,text,uuid) to authenticated;

-- Keep archival ownership aligned while preserving Deleted as an archive flag,
-- not as a loan status.
create or replace function public.soft_delete_application(p_application_id uuid, p_notes text default null)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  v_email text := coalesce((select auth.jwt() ->> 'email'), 'staff');
  v_stage text;
begin
  if public.kemlan_staff_role() is distinct from 'admin' then raise exception 'Administrator access required.' using errcode = '42501'; end if;
  select workflow_stage into v_stage from public.loan_applications where id = p_application_id and deleted_at is null for update;
  if not found then raise exception 'Application not found or already deleted.' using errcode = 'P0002'; end if;
  update public.loan_applications set deleted_at = now(), deleted_by = auth.uid(), workflow_stage = 'complete',
    current_desk = 'admin', assigned_desk = 'admin', assigned_to = null where id = p_application_id;
  insert into public.application_activity (application_id, actor_id, actor_email, actor_role, action, from_stage, to_stage, notes)
  values (p_application_id, auth.uid(), v_email, 'admin', 'Administrator moved application to Deleted', v_stage, 'complete', nullif(left(trim(coalesce(p_notes,'')),4000),''));
end;
$$;
revoke all on function public.soft_delete_application(uuid,text) from public, anon;
grant execute on function public.soft_delete_application(uuid,text) to authenticated;

-- Workflow stage/notes and desk ownership are updated here; status changes are
-- delegated to set_application_status and are recorded in its history log.
drop function if exists public.advance_application(uuid,text,text,text,numeric,jsonb);
create or replace function public.advance_application(
  p_application_id uuid,
  p_notes text default null,
  p_recommendation text default null,
  p_decision text default null,
  p_recommended_amount numeric default null,
  p_report jsonb default null
)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := public.kemlan_staff_role();
  v_stage text;
  v_desk text;
  v_status text;
  v_next text;
  v_assignee text;
  v_notes text := nullif(left(trim(coalesce(p_notes, '')), 4000), '');
  v_requested_amount numeric;
  v_has_assessment boolean;
  v_approved_amount text;
  v_target_status text;
begin
  if v_role is null then raise exception 'Staff access required.' using errcode = '42501'; end if;
  select workflow_stage, current_desk, status, loan_amount, desk2_assessment is not null
    into v_stage, v_desk, v_status, v_requested_amount, v_has_assessment
  from public.loan_applications where id = p_application_id and deleted_at is null for update;
  if not found then raise exception 'Application not found.' using errcode = 'P0002'; end if;

  if v_role = 'desk1' and v_desk = 'desk1' and v_stage = 'desk1_intake' then
    if v_notes is null then raise exception 'Add the intake notes before transferring.' using errcode = '22023'; end if;
    if cardinality(public.missing_required_loan_documents((select uploaded_documents from public.loan_applications where id = p_application_id))) > 0 then
      raise exception 'Cannot transfer to Desk 2 until all required documents are uploaded.' using errcode = '22023';
    end if;
    v_next := 'desk2_review'; v_assignee := 'desk2';
    update public.loan_applications set desk1_notes = v_notes, workflow_stage = v_next,
      current_desk = v_assignee, assigned_desk = v_assignee, assigned_to = null where id = p_application_id;
  elsif v_role = 'desk2' and v_desk = 'desk2' and v_stage = 'desk2_review' then
    if v_notes is null then raise exception 'Add the Desk 2 findings before transferring.' using errcode = '22023'; end if;
    if p_report is null or jsonb_typeof(p_report) <> 'object'
       or nullif(trim(coalesce(p_report ->> 'analyst_report','')), '') is null
       or coalesce(p_report ->> 'recommendation','') not in ('approve','approve_with_conditions','refer','decline')
       or coalesce(p_report ->> 'certification_confirmed','') <> 'Yes' then
      raise exception 'Complete the Desk 2 assessment and analyst certification before submitting.' using errcode = '22023';
    end if;
    if p_recommendation is null or p_recommendation not in ('approve','decline','review') then raise exception 'Choose an affordability recommendation.' using errcode = '22023'; end if;
    if (p_report ->> 'recommendation' in ('approve','approve_with_conditions') and p_recommendation <> 'approve')
       or (p_report ->> 'recommendation' = 'decline' and p_recommendation <> 'decline')
       or (p_report ->> 'recommendation' = 'refer' and p_recommendation <> 'review') then
      raise exception 'Recommendation fields do not match.' using errcode = '22023';
    end if;
    if p_recommendation = 'approve' and (p_recommended_amount is null or p_recommended_amount < 1 or p_recommended_amount > v_requested_amount) then
      raise exception 'Enter a recommended amount between JMD $1 and the requested amount.' using errcode = '22023';
    end if;
    if p_recommendation <> 'approve' then p_recommended_amount := null; end if;
    v_next := 'admin_review'; v_assignee := 'admin';
    update public.loan_applications set desk2_review_notes = v_notes, desk2_recommendation = p_recommendation,
      desk2_recommended_amount = p_recommended_amount, desk2_assessment = p_report,
      desk2_assessment_notes = v_notes, workflow_stage = v_next,
      current_desk = v_assignee, assigned_desk = v_assignee, assigned_to = null where id = p_application_id;
  elsif v_role = 'admin' and v_desk = 'admin' and v_stage = 'admin_review' then
    if v_notes is null then raise exception 'Add the administrative decision notes.' using errcode = '22023'; end if;
    if p_decision is null or p_decision not in ('approve','approve_with_conditions','reject','fraud','cancel') then raise exception 'Choose an administrative decision.' using errcode = '22023'; end if;
    if p_decision in ('approve','approve_with_conditions') and v_has_assessment then
      v_approved_amount := p_report ->> 'approved_amount';
      if coalesce(v_approved_amount,'') !~ '^[0-9]+(\.[0-9]+)?$'
         or v_approved_amount::numeric < 1 or v_approved_amount::numeric > v_requested_amount
         or nullif(trim(coalesce(p_report ->> 'approved_term','')), '') is null then
        raise exception 'Enter the approved loan amount and term in the management decision.' using errcode = '22023';
      end if;
    end if;
    v_target_status := case p_decision when 'approve' then 'approved' when 'approve_with_conditions' then 'approved' when 'reject' then 'rejected' when 'fraud' then 'fraud' else 'cancelled' end;
    perform public.set_application_status(p_application_id, v_target_status, v_notes);
    if v_target_status = 'approved' then v_next := 'desk3_agreement'; v_assignee := 'desk3';
    else v_next := 'complete'; v_assignee := 'admin'; end if;
    update public.loan_applications set admin_review_notes = v_notes, admin_decision = p_decision,
      desk2_assessment = case when v_has_assessment and p_report is not null then p_report else desk2_assessment end,
      workflow_stage = v_next, current_desk = v_assignee, assigned_desk = v_assignee, assigned_to = null
    where id = p_application_id;
  elsif v_role = 'desk3' and v_desk = 'desk3' and v_stage = 'desk3_agreement' then
    if v_notes is null then raise exception 'Record the agreement and disbursement details before marking this loan disbursed.' using errcode = '22023'; end if;
    perform public.set_application_status(p_application_id, 'disbursed', v_notes);
    update public.loan_applications set desk3_agreement_notes = v_notes, workflow_stage = 'complete',
      current_desk = 'admin', assigned_desk = 'admin', assigned_to = null where id = p_application_id;
  else
    raise exception 'This application is not assigned to your desk, or this action is not available at its current stage.' using errcode = '42501';
  end if;

  insert into public.application_activity (application_id, actor_id, actor_email, actor_role, action, from_stage, to_stage, notes)
  values (p_application_id, auth.uid(), coalesce((select auth.jwt() ->> 'email'),'staff'), v_role,
    case when v_role = 'desk1' then 'Desk 1 transferred the application to Desk 2'
      when v_role = 'desk2' then 'Desk 2 submitted its findings to Admin'
      when v_role = 'admin' then 'Admin recorded the final decision: ' || coalesce(p_decision,'')
      else 'Desk 3 marked the loan as disbursed' end,
    v_stage, coalesce(v_next, v_stage), v_notes);
end;
$$;
revoke all on function public.advance_application(uuid,text,text,text,numeric,jsonb) from public, anon;
grant execute on function public.advance_application(uuid,text,text,text,numeric,jsonb) to authenticated;

notify pgrst, 'reload schema';
