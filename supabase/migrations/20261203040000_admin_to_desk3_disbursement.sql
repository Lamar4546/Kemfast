-- Route Admin approvals directly to Desk 3 and complete the workflow on disbursement.
-- Existing application records are retained; in-flight old Desk 2 final reviews
-- are handed to Desk 3 so they can continue without being sent back.

alter table public.loan_applications
  add column if not exists desk2_recommended_amount numeric;

alter table public.loan_applications drop constraint if exists loan_applications_desk2_recommended_amount_check;
alter table public.loan_applications add constraint loan_applications_desk2_recommended_amount_check
  check (desk2_recommended_amount is null or (desk2_recommended_amount > 0 and desk2_recommended_amount <= loan_amount));

alter table public.loan_applications drop constraint if exists loan_applications_status_check;
alter table public.loan_applications add constraint loan_applications_status_check
  check (status in ('new','incomplete','pending_approval','processing','approved','rejected','fraud','cancelled','disbursed'));

update public.loan_applications
set workflow_stage = 'desk3_agreement', assigned_desk = 'desk3'
where workflow_stage = 'desk2_final' and assigned_desk = 'desk2';

drop function if exists public.advance_application(uuid,text,text,text);
create or replace function public.advance_application(
  p_application_id uuid,
  p_notes text default null,
  p_recommendation text default null,
  p_decision text default null,
  p_recommended_amount numeric default null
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
begin
  if v_role is null then raise exception 'Staff access required.' using errcode = '42501'; end if;
  if v_notes is null then raise exception 'Add the notes before transferring this application.' using errcode = '22023'; end if;
  select workflow_stage, loan_amount into v_stage, v_requested_amount
  from public.loan_applications where id = p_application_id for update;
  if not found then raise exception 'Application not found.' using errcode = 'P0002'; end if;

  if v_role = 'desk1' and v_stage = 'desk1_intake' then
    v_next := 'desk2_review'; v_assignee := 'desk2'; v_action := 'Desk 1 completed intake and transferred to Desk 2';
    update public.loan_applications set desk1_notes = v_notes, workflow_stage = v_next, assigned_desk = v_assignee, status = 'processing' where id = p_application_id;
  elsif v_role = 'desk2' and v_stage = 'desk2_review' then
    if p_recommendation is null or p_recommendation not in ('approve','decline','review') then
      raise exception 'Choose an affordability recommendation.' using errcode = '22023';
    end if;
    if p_recommendation = 'approve' and (p_recommended_amount is null or p_recommended_amount < 1 or p_recommended_amount > v_requested_amount) then
      raise exception 'Enter a recommended amount between JMD $1 and the requested amount.' using errcode = '22023';
    end if;
    if p_recommendation <> 'approve' then p_recommended_amount := null; end if;
    v_next := 'admin_review'; v_assignee := 'admin';
    v_action := 'Desk 2 submitted findings to Admin · Recommendation: ' || p_recommendation
      || case when p_recommended_amount is not null then ' · Recommended JMD $' || to_char(p_recommended_amount, 'FM999,999,999,990') else '' end;
    update public.loan_applications
    set desk2_review_notes = v_notes, desk2_recommendation = p_recommendation,
        desk2_recommended_amount = p_recommended_amount,
        workflow_stage = v_next, assigned_desk = v_assignee, status = 'processing'
    where id = p_application_id;
  elsif v_role = 'admin' and v_stage = 'admin_review' then
    if p_decision is null or p_decision not in ('approve','reject','fraud','cancel') then
      raise exception 'Choose an administrative decision.' using errcode = '22023';
    end if;
    if p_decision = 'approve' then
      v_next := 'desk3_agreement'; v_assignee := 'desk3';
      v_action := 'Admin approved the application and transferred it directly to Desk 3';
      update public.loan_applications
      set admin_review_notes = v_notes, admin_decision = p_decision,
          workflow_stage = v_next, assigned_desk = v_assignee, status = 'approved'
      where id = p_application_id;
    else
      v_next := 'complete'; v_assignee := 'admin';
      v_action := 'Admin decision: ' || p_decision;
      update public.loan_applications
      set admin_review_notes = v_notes, admin_decision = p_decision,
          workflow_stage = v_next, assigned_desk = v_assignee,
          status = case p_decision when 'fraud' then 'fraud' when 'cancel' then 'cancelled' else 'rejected' end
      where id = p_application_id;
    end if;
  elsif v_role = 'desk3' and v_stage = 'desk3_agreement' then
    v_next := 'complete'; v_assignee := 'admin'; v_action := 'Desk 3 marked the loan as disbursed';
    update public.loan_applications
    set desk3_agreement_notes = v_notes, workflow_stage = v_next, assigned_desk = v_assignee, status = 'disbursed'
    where id = p_application_id;
  else
    raise exception 'This application is not assigned to your desk, or this action is not available at its current stage.' using errcode = '42501';
  end if;

  insert into public.application_activity (application_id, actor_id, actor_email, actor_role, action, from_stage, to_stage, notes)
  values (p_application_id, auth.uid(), v_email, v_role, v_action, v_stage, v_next, v_notes);
end;
$$;
revoke all on function public.advance_application(uuid,text,text,text,numeric) from public;
grant execute on function public.advance_application(uuid,text,text,text,numeric) to authenticated;

-- Admin approval/rejection in the detail workflow is authoritative. Do not let
-- the generic status selector mark a loan approved or disbursed out of sequence.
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
  if p_status is null or p_status not in ('new','incomplete','processing','rejected','fraud','cancelled') then
    raise exception 'Use the workflow action to approve or disburse an application.' using errcode = '22023';
  end if;
  select status, assigned_desk, workflow_stage into v_old, v_assigned_desk, v_stage
  from public.loan_applications where id = p_application_id for update;
  if not found then raise exception 'Application not found.' using errcode = 'P0002'; end if;

  if v_role = 'desk1' then
    if p_status <> 'rejected' then raise exception 'Desk 1 can only reject an application through this action.' using errcode = '42501'; end if;
    if v_assigned_desk <> 'desk1' or v_stage <> 'desk1_intake' then raise exception 'This application is no longer assigned to Desk 1 intake.' using errcode = '42501'; end if;
    if v_notes is null then raise exception 'Add a reason before rejecting this application.' using errcode = '22023'; end if;
  elsif v_role <> 'admin' then
    raise exception 'Only Desk 1 or an administrator can change this application status.' using errcode = '42501';
  end if;

  update public.loan_applications
  set status = p_status,
      workflow_stage = case when p_status in ('rejected','fraud','cancelled') then 'complete' else workflow_stage end,
      assigned_desk = case when p_status in ('rejected','fraud','cancelled') then 'admin' else assigned_desk end
  where id = p_application_id;
  insert into public.application_activity (application_id, actor_id, actor_email, actor_role, action, notes)
  values (p_application_id, auth.uid(), v_email, v_role,
    case when v_role = 'desk1' then 'Desk 1 rejected the application' else 'Admin changed status from ' || coalesce(v_old, 'new') || ' to ' || p_status end,
    v_notes);
end;
$$;
revoke all on function public.set_application_status(uuid,text,text) from public;
grant execute on function public.set_application_status(uuid,text,text) to authenticated;

notify pgrst, 'reload schema';
