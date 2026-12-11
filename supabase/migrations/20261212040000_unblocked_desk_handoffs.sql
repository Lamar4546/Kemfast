-- Remove operational form and recipient-selection requirements from desk
-- handoffs. Keep role, ownership, and application-existence checks.
-- Existing applications, reports, and statuses are preserved.
begin;

-- Retain the old trigger as a no-op for projects that still have it installed.
create or replace function public.guard_desk2_document_handoff()
returns trigger language plpgsql security definer set search_path = ''
as $$ begin return new; end; $$;
revoke all on function public.guard_desk2_document_handoff() from public,anon,authenticated;

create or replace function public.transfer_desk1_application_to_desk2(
  p_application_id uuid,
  p_notes text default null,
  p_assigned_to uuid default null
)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := public.kemlan_staff_role();
  v_stage text;
  v_current_desk text;
  v_status text;
  v_owner uuid;
  v_actor_label text;
  v_target_label text := 'Desk 2 team';
  v_notes text := nullif(left(trim(coalesce(p_notes,'')),4000),'');
begin
  if v_role is null or v_role not in ('admin','desk1') then
    raise exception 'Only Admin or Desk 1 can transfer an intake application to Desk 2.' using errcode = '42501';
  end if;
  select desk_label into v_actor_label from public.admin_users where user_id = auth.uid();
  select workflow_stage,current_desk,status,assigned_to
    into v_stage,v_current_desk,v_status,v_owner
    from public.loan_applications where id = p_application_id and deleted_at is null for update;
  if not found then raise exception 'Application not found or archived.' using errcode = 'P0002'; end if;
  if coalesce(v_stage,'desk1_intake') <> 'desk1_intake' then
    raise exception 'This application is no longer at Desk 1 intake.' using errcode = '22023';
  end if;
  if v_role = 'desk1' and (v_current_desk <> 'desk1' or (v_owner is not null and v_owner is distinct from auth.uid())) then
    raise exception 'This application belongs to another desk or employee.' using errcode = '42501';
  end if;
  if v_status in ('approved','rejected','fraud','cancelled','disbursed') then
    raise exception 'A closed application cannot be transferred to Desk 2.' using errcode = '22023';
  end if;
  if p_assigned_to is not null then
    select desk_label into v_target_label from public.admin_users where user_id = p_assigned_to and role = 'desk2';
    if not found then raise exception 'The selected recipient is not a Desk 2 employee.' using errcode = '22023'; end if;
  end if;
  update public.loan_applications
    set desk1_notes = coalesce(v_notes,desk1_notes),workflow_stage = 'desk2_review',
        current_desk = 'desk2',assigned_desk = 'desk2',assigned_to = p_assigned_to
    where id = p_application_id;
  insert into public.application_activity(application_id,actor_id,actor_email,actor_role,action,from_stage,to_stage,notes)
  values(p_application_id,auth.uid(),coalesce(auth.jwt() ->> 'email','staff'),v_role,
    coalesce(v_actor_label,'Desk 1') || ' transferred application to ' || v_target_label,
    coalesce(v_stage,'desk1_intake'),'desk2_review',v_notes);
end;
$$;
revoke all on function public.transfer_desk1_application_to_desk2(uuid,text,uuid) from public,anon;
grant execute on function public.transfer_desk1_application_to_desk2(uuid,text,uuid) to authenticated;

create or replace function public.submit_desk2_application_to_admin(
  p_application_id uuid,
  p_notes text default null,
  p_recommendation text default null,
  p_assigned_to uuid default null
)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := public.kemlan_staff_role();
  v_stage text;
  v_current_desk text;
  v_status text;
  v_owner uuid;
  v_actor_label text;
  v_target_label text := 'Admin team';
  v_notes text := nullif(left(trim(coalesce(p_notes,'')),4000),'');
  v_recommendation text := nullif(p_recommendation,'');
begin
  if v_role is null or v_role not in ('admin','desk2') then
    raise exception 'Only Admin or Desk 2 can transfer this application to Admin.' using errcode = '42501';
  end if;
  if v_recommendation is not null and v_recommendation not in ('approve','approve_with_conditions','refer','decline','review') then
    raise exception 'Choose a valid recommendation or leave it blank.' using errcode = '22023';
  end if;
  select desk_label into v_actor_label from public.admin_users where user_id = auth.uid();
  select workflow_stage,current_desk,status,assigned_to
    into v_stage,v_current_desk,v_status,v_owner
    from public.loan_applications where id = p_application_id and deleted_at is null for update;
  if not found then raise exception 'Application not found or archived.' using errcode = 'P0002'; end if;
  if v_stage <> 'desk2_review' or v_current_desk <> 'desk2' then
    raise exception 'This application is no longer assigned to Desk 2.' using errcode = '22023';
  end if;
  if v_role = 'desk2' and v_owner is not null and v_owner is distinct from auth.uid() then
    raise exception 'This application belongs to another Desk 2 employee.' using errcode = '42501';
  end if;
  if v_status in ('approved','rejected','fraud','cancelled','disbursed') then
    raise exception 'A closed application cannot be transferred to Admin.' using errcode = '22023';
  end if;
  if p_assigned_to is not null then
    select desk_label into v_target_label from public.admin_users where user_id = p_assigned_to and role = 'admin';
    if not found then raise exception 'The selected recipient is not an administrator.' using errcode = '22023'; end if;
  end if;
  update public.loan_applications
    set desk2_review_notes = coalesce(v_notes,desk2_review_notes),
        desk2_assessment_notes = coalesce(v_notes,desk2_assessment_notes),
        desk2_recommendation = coalesce(v_recommendation,desk2_recommendation),
        desk2_assessment = case when desk2_assessment ? '_draft_saved_at'
          then (desk2_assessment - '_draft_saved_at' - '_draft_saved_by') || jsonb_build_object('_submitted_at',clock_timestamp())
          else desk2_assessment end,
        workflow_stage = 'admin_review',current_desk = 'admin',assigned_desk = 'admin',assigned_to = p_assigned_to
    where id = p_application_id;
  insert into public.application_activity(application_id,actor_id,actor_email,actor_role,action,from_stage,to_stage,notes)
  values(p_application_id,auth.uid(),coalesce(auth.jwt() ->> 'email','staff'),v_role,
    coalesce(v_actor_label,'Desk 2') || ' sent application to ' || v_target_label,
    'desk2_review','admin_review',v_notes);
end;
$$;
revoke all on function public.submit_desk2_application_to_admin(uuid,text,text,uuid) from public,anon;
grant execute on function public.submit_desk2_application_to_admin(uuid,text,text,uuid) to authenticated;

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
  v_target_label text;
  v_email text := coalesce((select auth.jwt() ->> 'email'),'staff');
begin
  if public.kemlan_staff_role() is distinct from 'admin' then raise exception 'Administrator access required.' using errcode = '42501'; end if;
  if p_current_desk not in ('desk1','desk2','desk3','admin') then raise exception 'Choose a valid desk owner.' using errcode = '22023'; end if;
  if p_assigned_to is not null then
    select desk_label into v_target_label from public.admin_users where user_id = p_assigned_to and role = p_current_desk;
    if not found then raise exception 'The selected recipient does not belong to the selected desk.' using errcode = '22023'; end if;
  end if;
  select status,workflow_stage into v_status,v_old_stage
    from public.loan_applications where id = p_application_id and deleted_at is null for update;
  if not found then raise exception 'Application not found or archived.' using errcode = 'P0002'; end if;
  v_next_stage := case
    when v_status in ('approved','rejected','fraud','cancelled','disbursed') then 'complete'
    when p_current_desk = 'desk1' then 'desk1_intake'
    when p_current_desk = 'desk2' then 'desk2_review'
    when p_current_desk = 'desk3' then 'desk3_agreement'
    else 'admin_review'
  end;
  update public.loan_applications set current_desk = p_current_desk,assigned_desk = p_current_desk,
    assigned_to = p_assigned_to,workflow_stage = v_next_stage where id = p_application_id;
  insert into public.application_activity(application_id,actor_id,actor_email,actor_role,action,from_stage,to_stage,notes)
  values(p_application_id,auth.uid(),v_email,'admin',
    'Administrator sent application to ' || coalesce(v_target_label,p_current_desk || ' team'),
    v_old_stage,v_next_stage,'Application status was not changed (' || v_status || ').');
end;
$$;
revoke all on function public.assign_application_owner(uuid,text,uuid) from public,anon;
grant execute on function public.assign_application_owner(uuid,text,uuid) to authenticated;

create or replace function public.admin_decide_application(
  p_application_id uuid,
  p_decision text,
  p_notes text default null,
  p_assigned_to uuid default null
)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  v_stage text;
  v_status text;
  v_note text := nullif(left(trim(coalesce(p_notes,'')),4000),'');
  v_target_label text := 'Desk 3 team';
  v_new_status text;
begin
  if public.kemlan_staff_role() is distinct from 'admin' then raise exception 'Administrator access required.' using errcode = '42501'; end if;
  if coalesce(p_decision,'') not in ('approve','approve_with_conditions','reject','fraud','cancel') then raise exception 'Choose an administrative decision.' using errcode = '22023'; end if;
  select workflow_stage,status into v_stage,v_status from public.loan_applications
    where id = p_application_id and deleted_at is null for update;
  if not found then raise exception 'Application not found or archived.' using errcode = 'P0002'; end if;
  if v_stage <> 'admin_review' then raise exception 'This application is not awaiting an Admin decision.' using errcode = '22023'; end if;
  if p_decision in ('approve','approve_with_conditions') and p_assigned_to is not null then
    select desk_label into v_target_label from public.admin_users where user_id = p_assigned_to and role = 'desk3';
    if not found then raise exception 'The selected recipient is not a Desk 3 employee.' using errcode = '22023'; end if;
  end if;
  v_new_status := case when p_decision in ('approve','approve_with_conditions') then 'approved'
    when p_decision = 'reject' then 'rejected' when p_decision = 'fraud' then 'fraud' else 'cancelled' end;
  if v_note is null and v_new_status in ('rejected','fraud','cancelled') then
    v_note := 'Administrator recorded decision: ' || p_decision || '.';
  end if;
  perform public.set_application_status(p_application_id,v_new_status,v_note);
  if v_new_status = 'approved' then
    update public.loan_applications set admin_decision = p_decision,admin_review_notes = v_note,
      workflow_stage = 'desk3_agreement',current_desk = 'desk3',assigned_desk = 'desk3',assigned_to = p_assigned_to
      where id = p_application_id;
  else
    update public.loan_applications set admin_decision = p_decision,admin_review_notes = v_note,
      workflow_stage = 'complete',current_desk = 'admin',assigned_desk = 'admin',assigned_to = null
      where id = p_application_id;
  end if;
  insert into public.application_activity(application_id,actor_id,actor_email,actor_role,action,from_stage,to_stage,notes)
  values(p_application_id,auth.uid(),coalesce(auth.jwt() ->> 'email','staff'),'admin',
    'Administrator recorded final decision: ' || p_decision,
    'admin_review',case when v_new_status = 'approved' then 'desk3_agreement' else 'complete' end,v_note);
end;
$$;
revoke all on function public.admin_decide_application(uuid,text,text,uuid) from public,anon;
grant execute on function public.admin_decide_application(uuid,text,text,uuid) to authenticated;

create or replace function public.mark_application_disbursed(p_application_id uuid,p_notes text default null)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := public.kemlan_staff_role();
  v_stage text;
  v_status text;
  v_owner uuid;
  v_note text := nullif(left(trim(coalesce(p_notes,'')),4000),'');
begin
  if v_role is null or v_role not in ('admin','desk3') then raise exception 'Only Admin or Desk 3 can mark a loan disbursed.' using errcode = '42501'; end if;
  select workflow_stage,status,assigned_to into v_stage,v_status,v_owner
    from public.loan_applications where id = p_application_id and deleted_at is null for update;
  if not found then raise exception 'Application not found or archived.' using errcode = 'P0002'; end if;
  if v_stage <> 'desk3_agreement' or v_status <> 'approved' then raise exception 'This application is not awaiting Desk 3 disbursement.' using errcode = '22023'; end if;
  if v_role = 'desk3' and v_owner is not null and v_owner is distinct from auth.uid() then raise exception 'This application belongs to another Desk 3 employee.' using errcode = '42501'; end if;
  perform public.set_application_status(p_application_id,'disbursed',v_note);
  update public.loan_applications set desk3_agreement_notes = coalesce(v_note,desk3_agreement_notes),workflow_stage = 'complete',current_desk = 'admin',assigned_desk = 'admin',assigned_to = null where id = p_application_id;
  insert into public.application_activity(application_id,actor_id,actor_email,actor_role,action,from_stage,to_stage,notes)
  values(p_application_id,auth.uid(),coalesce(auth.jwt() ->> 'email','staff'),v_role,
    'Marked loan as disbursed','desk3_agreement','complete',v_note);
end;
$$;
revoke all on function public.mark_application_disbursed(uuid,text) from public,anon;
grant execute on function public.mark_application_disbursed(uuid,text) to authenticated;

-- Notify a whole desk queue when an approved application is handed to Desk 3
-- without a named individual assignment.
create or replace function public.notify_application_desk_transfer()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare v_role text := new.current_desk; v_label text;
begin
  if v_role is null or v_role not in ('admin','desk1','desk2','desk3') then return new; end if;
  if new.assigned_to is null and new.status in ('rejected','fraud','cancelled','disbursed') then return new; end if;
  if old.current_desk is not distinct from new.current_desk and old.assigned_to is not distinct from new.assigned_to then return new; end if;
  select desk_label into v_label from public.admin_users where user_id = auth.uid();
  insert into public.application_notifications(application_id,target_role,target_user,message)
  values(new.id,v_role,new.assigned_to,
    coalesce(v_label,case when auth.uid() is null then 'The system' else upper(coalesce(public.kemlan_staff_role(),'staff')) end)
    || ' sent an application to your desk.');
  return new;
end;
$$;
revoke all on function public.notify_application_desk_transfer() from public,anon,authenticated;

notify pgrst,'reload schema';
commit;
