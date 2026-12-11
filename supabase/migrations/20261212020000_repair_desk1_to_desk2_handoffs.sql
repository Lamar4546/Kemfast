-- Make the Desk 1 -> Desk 2 handoff independent of older workflow RPC
-- overloads and remove the legacy required-document transfer gate.
-- Existing application rows, statuses, and uploaded files are preserved.
begin;

create or replace function public.guard_desk2_document_handoff()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  return new;
end;
$$;
revoke all on function public.guard_desk2_document_handoff() from public,anon,authenticated;

create or replace function public.transfer_desk1_application_to_desk2(
  p_application_id uuid,
  p_notes text,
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
  v_target_label text;
  v_notes text := nullif(left(trim(coalesce(p_notes,'')),4000),'');
begin
  if v_role is null or v_role not in ('admin','desk1') then
    raise exception 'Only Admin or Desk 1 can transfer an intake application to Desk 2.' using errcode = '42501';
  end if;
  if v_notes is null then
    raise exception 'Add the Desk 1 intake notes before transferring.' using errcode = '22023';
  end if;
  select desk_label into v_actor_label from public.admin_users where user_id = auth.uid();
  select workflow_stage,current_desk,status,assigned_to
    into v_stage,v_current_desk,v_status,v_owner
    from public.loan_applications
    where id = p_application_id and deleted_at is null
    for update;
  if not found then raise exception 'Application not found or archived.' using errcode = 'P0002'; end if;
  if coalesce(v_stage,'desk1_intake') <> 'desk1_intake' then
    raise exception 'This application is no longer at Desk 1 intake.' using errcode = '22023';
  end if;
  if v_role = 'desk1' and (v_current_desk <> 'desk1' or v_owner is distinct from auth.uid()) then
    raise exception 'Claim this application before transferring it.' using errcode = '42501';
  end if;
  if v_status in ('approved','rejected','fraud','cancelled','disbursed') then
    raise exception 'A closed application cannot be transferred to Desk 2.' using errcode = '22023';
  end if;
  select desk_label into v_target_label
    from public.admin_users
    where user_id = p_assigned_to and role = 'desk2';
  if not found then raise exception 'Choose an active Desk 2 staff member to receive this application.' using errcode = '22023'; end if;

  update public.loan_applications
    set desk1_notes = v_notes,
        workflow_stage = 'desk2_review',
        current_desk = 'desk2',
        assigned_desk = 'desk2',
        assigned_to = p_assigned_to
    where id = p_application_id;

  insert into public.application_activity(application_id,actor_id,actor_email,actor_role,action,from_stage,to_stage,notes)
  values(p_application_id,auth.uid(),coalesce(auth.jwt() ->> 'email','staff'),v_role,
    coalesce(v_actor_label,'Desk 1') || ' transferred application to ' || coalesce(v_target_label,'Desk 2'),
    coalesce(v_stage,'desk1_intake'),'desk2_review',v_notes);
end;
$$;
revoke all on function public.transfer_desk1_application_to_desk2(uuid,text,uuid) from public,anon;
grant execute on function public.transfer_desk1_application_to_desk2(uuid,text,uuid) to authenticated;

notify pgrst,'reload schema';
commit;
