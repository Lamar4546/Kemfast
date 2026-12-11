-- Let Desk 2 submit a completed recommendation without a maximum loan amount
-- or a separate review-notes field. Existing assessment and amount data remain.
begin;

create or replace function public.submit_desk2_assessment_to_admin(
  p_application_id uuid,
  p_report jsonb,
  p_assigned_to uuid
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
  v_admin_label text;
  v_analyst_report text;
  v_recommendation text;
begin
  if v_role is null or v_role not in ('admin','desk2') then
    raise exception 'Only Admin or Desk 2 can submit this assessment.' using errcode = '42501';
  end if;
  if p_report is null or jsonb_typeof(p_report) <> 'object' then
    raise exception 'Complete the Desk 2 assessment before submitting.' using errcode = '22023';
  end if;
  v_analyst_report := nullif(left(trim(coalesce(p_report ->> 'analyst_report','')),4000),'');
  v_recommendation := p_report ->> 'recommendation';
  if v_analyst_report is null or coalesce(v_recommendation,'') not in ('approve','approve_with_conditions','refer','decline')
     or coalesce(p_report ->> 'certification_confirmed','') <> 'Yes' then
    raise exception 'Complete the analyst report, choose a recommendation, and confirm the analyst certification.' using errcode = '22023';
  end if;
  select desk_label into v_actor_label from public.admin_users where user_id = auth.uid();
  select workflow_stage,current_desk,status,assigned_to
    into v_stage,v_current_desk,v_status,v_owner
    from public.loan_applications
    where id = p_application_id and deleted_at is null
    for update;
  if not found then raise exception 'Application not found or archived.' using errcode = 'P0002'; end if;
  if v_stage <> 'desk2_review' or v_current_desk <> 'desk2' then
    raise exception 'This application is no longer assigned to Desk 2 for review.' using errcode = '22023';
  end if;
  if v_status in ('approved','rejected','fraud','cancelled','disbursed') then
    raise exception 'A closed application cannot be submitted to Admin.' using errcode = '22023';
  end if;
  if v_role = 'desk2' and v_owner is distinct from auth.uid() then
    raise exception 'Claim this application before submitting your assessment.' using errcode = '42501';
  end if;
  select desk_label into v_admin_label
    from public.admin_users where user_id = p_assigned_to and role = 'admin';
  if not found then raise exception 'Choose an administrator to receive this assessment.' using errcode = '22023'; end if;

  update public.loan_applications
    set desk2_review_notes = v_analyst_report,
        desk2_recommendation = case v_recommendation
          when 'approve' then 'approve'
          when 'approve_with_conditions' then 'approve'
          when 'decline' then 'decline'
          else 'review'
        end,
        desk2_assessment = p_report,
        desk2_assessment_notes = v_analyst_report,
        workflow_stage = 'admin_review',
        current_desk = 'admin',
        assigned_desk = 'admin',
        assigned_to = p_assigned_to
    where id = p_application_id;

  insert into public.application_activity(application_id,actor_id,actor_email,actor_role,action,from_stage,to_stage,notes)
  values(p_application_id,auth.uid(),coalesce(auth.jwt() ->> 'email','staff'),v_role,
    coalesce(v_actor_label,'Desk 2') || ' submitted findings to ' || coalesce(v_admin_label,'Admin'),
    'desk2_review','admin_review',v_analyst_report);
end;
$$;
revoke all on function public.submit_desk2_assessment_to_admin(uuid,jsonb,uuid) from public,anon;
grant execute on function public.submit_desk2_assessment_to_admin(uuid,jsonb,uuid) to authenticated;

notify pgrst,'reload schema';
commit;
