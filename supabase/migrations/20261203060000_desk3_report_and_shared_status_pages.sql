-- Add Desk 3's underwriting report before the administrator's final decision,
-- preserve deleted files for an all-staff Deleted page, and expose terminal
-- records to all authenticated desk accounts.

alter table public.loan_applications
  add column if not exists desk3_assessment jsonb,
  add column if not exists desk3_assessment_notes text,
  add column if not exists deleted_at timestamptz,
  add column if not exists deleted_by uuid references auth.users(id) on delete set null;

alter table public.loan_applications drop constraint if exists loan_applications_workflow_stage_check;
alter table public.loan_applications add constraint loan_applications_workflow_stage_check
  check (workflow_stage in ('desk1_intake','desk2_review','desk3_assessment','admin_review','desk2_final','desk3_agreement','complete'));

-- Desk 2 now hands its review to Desk 3 for the structured report, then Desk 3
-- submits the report to Admin. Existing open Admin-review files are safely
-- handed to Desk 3 so they receive the new assessment before a decision.
update public.loan_applications
set workflow_stage = 'desk3_assessment', assigned_desk = 'desk3'
where workflow_stage = 'admin_review'
  and status in ('processing','pending_approval')
  and deleted_at is null;

drop function if exists public.advance_application(uuid,text,text,text,numeric);
create function public.advance_application(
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
  v_next text;
  v_assignee text;
  v_action text;
  v_email text := coalesce((select auth.jwt() ->> 'email'), 'staff');
  v_notes text := nullif(left(trim(coalesce(p_notes, '')), 4000), '');
  v_requested_amount numeric;
  v_has_assessment boolean;
  v_approved_amount text;
begin
  if v_role is null then raise exception 'Staff access required.' using errcode = '42501'; end if;
  select workflow_stage, loan_amount, desk3_assessment is not null
    into v_stage, v_requested_amount, v_has_assessment
  from public.loan_applications where id = p_application_id for update;
  if not found then raise exception 'Application not found.' using errcode = 'P0002'; end if;

  if v_role = 'desk1' and v_stage = 'desk1_intake' then
    if v_notes is null then raise exception 'Add the intake notes before transferring.' using errcode = '22023'; end if;
    v_next := 'desk2_review'; v_assignee := 'desk2'; v_action := 'Desk 1 completed intake and transferred to Desk 2';
    update public.loan_applications set desk1_notes = v_notes, workflow_stage = v_next, assigned_desk = v_assignee, status = 'processing' where id = p_application_id;
  elsif v_role = 'desk2' and v_stage = 'desk2_review' then
    if v_notes is null then raise exception 'Add the Desk 2 findings before transferring.' using errcode = '22023'; end if;
    if p_recommendation is null or p_recommendation not in ('approve','decline','review') then raise exception 'Choose an affordability recommendation.' using errcode = '22023'; end if;
    if p_recommendation = 'approve' and (p_recommended_amount is null or p_recommended_amount < 1 or p_recommended_amount > v_requested_amount) then
      raise exception 'Enter a recommended amount between JMD $1 and the requested amount.' using errcode = '22023';
    end if;
    if p_recommendation <> 'approve' then p_recommended_amount := null; end if;
    v_next := 'desk3_assessment'; v_assignee := 'desk3';
    v_action := 'Desk 2 submitted findings to Desk 3 · Recommendation: ' || p_recommendation;
    update public.loan_applications
    set desk2_review_notes = v_notes, desk2_recommendation = p_recommendation,
        desk2_recommended_amount = p_recommended_amount,
        workflow_stage = v_next, assigned_desk = v_assignee, status = 'processing'
    where id = p_application_id;
  elsif v_role = 'desk3' and v_stage = 'desk3_assessment' then
    if p_report is null or jsonb_typeof(p_report) <> 'object' then raise exception 'Complete the Desk 3 assessment report.' using errcode = '22023'; end if;
    if nullif(trim(coalesce(p_report ->> 'analyst_report','')), '') is null then raise exception 'Add the analyst report summary.' using errcode = '22023'; end if;
    if coalesce(p_report ->> 'recommendation','') not in ('approve','approve_with_conditions','refer','decline') then raise exception 'Choose a final credit recommendation.' using errcode = '22023'; end if;
    v_notes := coalesce(v_notes, left(p_report ->> 'analyst_report', 4000));
    v_next := 'admin_review'; v_assignee := 'admin'; v_action := 'Desk 3 submitted credit risk and fraud report to Admin';
    update public.loan_applications
    set desk3_assessment = p_report, desk3_assessment_notes = v_notes,
        workflow_stage = v_next, assigned_desk = v_assignee, status = 'processing'
    where id = p_application_id;
  elsif v_role = 'admin' and v_stage = 'admin_review' then
    if v_notes is null then raise exception 'Add the administrative decision notes.' using errcode = '22023'; end if;
    if p_decision is null or p_decision not in ('approve','approve_with_conditions','reject','fraud','cancel') then raise exception 'Choose an administrative decision.' using errcode = '22023'; end if;
    if v_has_assessment and p_report is not null and jsonb_typeof(p_report) <> 'object' then raise exception 'Invalid report decision details.' using errcode = '22023'; end if;
    if p_decision in ('approve','approve_with_conditions') and v_has_assessment then
      v_approved_amount := p_report ->> 'approved_amount';
      if coalesce(v_approved_amount,'') !~ '^[0-9]+(\.[0-9]+)?$' then
        raise exception 'Enter the approved loan amount and term in the management decision.' using errcode = '22023';
      end if;
      if v_approved_amount::numeric < 1 or v_approved_amount::numeric > v_requested_amount
         or nullif(trim(coalesce(p_report ->> 'approved_term','')), '') is null then
        raise exception 'Enter the approved loan amount and term in the management decision.' using errcode = '22023';
      end if;
    end if;
    if p_decision in ('approve','approve_with_conditions') then
      v_next := 'desk3_agreement'; v_assignee := 'desk3';
      v_action := 'Admin approved the application and transferred it to Desk 3';
      update public.loan_applications
      set admin_review_notes = v_notes, admin_decision = p_decision,
          desk3_assessment = case when v_has_assessment then coalesce(p_report, desk3_assessment) else desk3_assessment end,
          workflow_stage = v_next, assigned_desk = v_assignee, status = 'approved'
      where id = p_application_id;
    else
      v_next := 'complete'; v_assignee := 'admin'; v_action := 'Admin decision: ' || p_decision;
      update public.loan_applications
      set admin_review_notes = v_notes, admin_decision = p_decision,
          workflow_stage = v_next, assigned_desk = v_assignee,
          status = case p_decision when 'fraud' then 'fraud' when 'cancel' then 'cancelled' else 'rejected' end
      where id = p_application_id;
    end if;
  elsif v_role = 'desk3' and v_stage = 'desk3_agreement' then
    if v_notes is null then raise exception 'Record the agreement and disbursement details before marking this loan disbursed.' using errcode = '22023'; end if;
    v_next := 'complete'; v_assignee := 'admin'; v_action := 'Desk 3 marked the loan as disbursed';
    update public.loan_applications set desk3_agreement_notes = v_notes, workflow_stage = v_next, assigned_desk = v_assignee, status = 'disbursed' where id = p_application_id;
  else
    raise exception 'This application is not assigned to your desk, or this action is not available at its current stage.' using errcode = '42501';
  end if;

  insert into public.application_activity (application_id, actor_id, actor_email, actor_role, action, from_stage, to_stage, notes)
  values (p_application_id, auth.uid(), v_email, v_role, v_action, v_stage, v_next, v_notes);
end;
$$;
revoke all on function public.advance_application(uuid,text,text,text,numeric,jsonb) from public;
grant execute on function public.advance_application(uuid,text,text,text,numeric,jsonb) to authenticated;

-- Keep deleted submissions for audit and let every desk view terminal records.
drop policy if exists "Assigned desk or admin can view applications" on public.loan_applications;
create policy "Staff can view assigned and terminal applications" on public.loan_applications
  for select to authenticated using (
    (select public.kemlan_staff_role()) = 'admin'
    or assigned_desk = (select public.kemlan_staff_role())
    or deleted_at is not null
    or status in ('approved','rejected','fraud','cancelled','disbursed')
  );

drop policy if exists "Admins can delete applications" on public.loan_applications;
revoke delete on public.loan_applications from anon, authenticated;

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
  update public.loan_applications set deleted_at = now(), deleted_by = auth.uid(), workflow_stage = 'complete', assigned_desk = 'admin' where id = p_application_id;
  insert into public.application_activity (application_id, actor_id, actor_email, actor_role, action, from_stage, to_stage, notes)
  values (p_application_id, auth.uid(), v_email, 'admin', 'Administrator moved application to Deleted', v_stage, 'complete', nullif(left(trim(coalesce(p_notes,'')),4000),''));
end;
$$;
revoke all on function public.soft_delete_application(uuid,text) from public;
grant execute on function public.soft_delete_application(uuid,text) to authenticated;

notify pgrst, 'reload schema';
