-- Correct the assessment owner: Desk 2 completes the credit risk and fraud
-- report and submits it to Admin. Desk 3 remains agreement/disbursement only.

alter table public.loan_applications rename column desk3_assessment to desk2_assessment;
alter table public.loan_applications rename column desk3_assessment_notes to desk2_assessment_notes;

update public.loan_applications
set workflow_stage = 'desk2_review', assigned_desk = 'desk2'
where workflow_stage = 'desk3_assessment'
  and deleted_at is null;

alter table public.loan_applications drop constraint if exists loan_applications_workflow_stage_check;
alter table public.loan_applications add constraint loan_applications_workflow_stage_check
  check (workflow_stage in ('desk1_intake','desk2_review','admin_review','desk2_final','desk3_agreement','complete'));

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
  select workflow_stage, loan_amount, desk2_assessment is not null
    into v_stage, v_requested_amount, v_has_assessment
  from public.loan_applications where id = p_application_id for update;
  if not found then raise exception 'Application not found.' using errcode = 'P0002'; end if;

  if v_role = 'desk1' and v_stage = 'desk1_intake' then
    if v_notes is null then raise exception 'Add the intake notes before transferring.' using errcode = '22023'; end if;
    v_next := 'desk2_review'; v_assignee := 'desk2'; v_action := 'Desk 1 completed intake and transferred to Desk 2';
    update public.loan_applications set desk1_notes = v_notes, workflow_stage = v_next, assigned_desk = v_assignee, status = 'processing' where id = p_application_id;
  elsif v_role = 'desk2' and v_stage = 'desk2_review' then
    if p_report is null or jsonb_typeof(p_report) <> 'object' then raise exception 'Complete the Desk 2 credit risk and fraud report.' using errcode = '22023'; end if;
    if nullif(trim(coalesce(p_report ->> 'analyst_report','')), '') is null then raise exception 'Add the analyst report summary.' using errcode = '22023'; end if;
    if coalesce(p_report ->> 'recommendation','') not in ('approve','approve_with_conditions','refer','decline') then raise exception 'Choose a final credit recommendation.' using errcode = '22023'; end if;
    if coalesce(p_report ->> 'certification_confirmed','') <> 'Yes' then raise exception 'Confirm the analyst certification before submitting.' using errcode = '22023'; end if;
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
    v_notes := coalesce(v_notes, left(p_report ->> 'analyst_report', 4000));
    v_next := 'admin_review'; v_assignee := 'admin'; v_action := 'Desk 2 submitted credit risk and fraud report to Admin';
    update public.loan_applications
    set desk2_review_notes = v_notes,
        desk2_recommendation = p_recommendation,
        desk2_recommended_amount = p_recommended_amount,
        desk2_assessment = p_report,
        desk2_assessment_notes = v_notes,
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
      v_next := 'desk3_agreement'; v_assignee := 'desk3'; v_action := 'Admin approved the application and transferred it to Desk 3';
      update public.loan_applications
      set admin_review_notes = v_notes, admin_decision = p_decision,
          desk2_assessment = case when v_has_assessment then coalesce(p_report, desk2_assessment) else desk2_assessment end,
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

notify pgrst, 'reload schema';
