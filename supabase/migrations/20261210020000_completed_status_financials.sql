-- Completed means all required files are present and Desk 1 has not begun review.
-- Processing begins when a Desk 1 employee claims the application.
-- No application rows or applicant fields are deleted.
begin;

alter table public.loan_applications drop constraint if exists loan_applications_status_check;
alter table public.loan_applications add constraint loan_applications_status_check
  check (status in ('new','completed','incomplete','pending_approval','processing','approved','rejected','fraud','cancelled','disbursed'));

alter table public.application_status_history drop constraint if exists application_status_history_old_status_check;
alter table public.application_status_history drop constraint if exists application_status_history_new_status_check;
alter table public.application_status_history add constraint application_status_history_old_status_check
  check (old_status is null or old_status in ('new','completed','incomplete','pending_approval','processing','approved','rejected','fraud','cancelled','disbursed'));
alter table public.application_status_history add constraint application_status_history_new_status_check
  check (new_status in ('new','completed','incomplete','pending_approval','processing','approved','rejected','fraud','cancelled','disbursed'));

-- Reclassify unclaimed Desk 1 intake records whose status came from the old
-- upload-only Processing rule. Claimed/reviewed files retain Processing.
do $$
declare
  app record;
  next_status text;
begin
  for app in
    select id, status, uploaded_documents
    from public.loan_applications
    where deleted_at is null
      and coalesce(current_desk, assigned_desk, 'desk1') = 'desk1'
      and coalesce(workflow_stage, 'desk1_intake') = 'desk1_intake'
      and assigned_to is null
      and desk1_notes is null
      and status in ('new','pending_approval','processing')
    for update
  loop
    next_status := case when cardinality(public.missing_required_loan_documents(app.uploaded_documents)) > 0
      then 'incomplete' else 'completed' end;
    if app.status is distinct from next_status then
      update public.loan_applications set status = next_status where id = app.id;
      insert into public.application_status_history
        (application_id, old_status, new_status, changed_by, changed_by_email, changed_by_role, note)
      values (app.id, app.status, next_status, null, 'System status update', 'system',
        'Reclassified under the completed-before-review workflow.');
    end if;
  end loop;
end;
$$;

-- The insert and upload triggers derive Completed/Incomplete. Upload completion
-- stays Completed until Desk 1 has claimed the file, then becomes Processing.
create or replace function public.set_loan_document_completeness()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  v_missing integer;
begin
  v_missing := cardinality(public.missing_required_loan_documents(new.uploaded_documents));
  if tg_op = 'INSERT' then
    new.status := case when v_missing > 0 then 'incomplete' else 'completed' end;
  elsif new.current_desk = 'desk1'
      and new.workflow_stage = 'desk1_intake'
      and old.status in ('new','incomplete','completed','pending_approval') then
    if v_missing > 0 then
      new.status := 'incomplete';
    elsif new.assigned_to is not null then
      new.status := 'processing';
    else
      new.status := 'completed';
    end if;
  end if;
  return new;
end;
$$;
drop trigger if exists loan_application_document_completeness_insert on public.loan_applications;
drop trigger if exists loan_application_document_completeness_update on public.loan_applications;
create trigger loan_application_document_completeness_insert
before insert on public.loan_applications
for each row execute function public.set_loan_document_completeness();
create trigger loan_application_document_completeness_update
before update of uploaded_documents on public.loan_applications
for each row execute function public.set_loan_document_completeness();
drop trigger if exists loan_application_complete_uploads_processing on public.loan_applications;

create or replace function public.record_document_completeness_status()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if old.status is distinct from new.status then
    insert into public.application_status_history
      (application_id, old_status, new_status, changed_by, changed_by_email, changed_by_role, note)
    values (new.id, old.status, new.status, auth.uid(), coalesce(auth.jwt() ->> 'email','System document verification'),
      coalesce(public.kemlan_staff_role(),'system'), 'Status updated after required document verification.');
  end if;
  return new;
end;
$$;
drop trigger if exists loan_application_document_completeness_history on public.loan_applications;
create trigger loan_application_document_completeness_history
after update of uploaded_documents on public.loan_applications
for each row execute function public.record_document_completeness_status();

drop policy if exists "Anyone can submit an application" on public.loan_applications;
create policy "Anyone can submit an application" on public.loan_applications
  for insert to anon, authenticated with check (status in ('new','completed','incomplete'));

create or replace function public.set_application_status(p_application_id uuid, p_status text, p_notes text default null)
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
    if v_role is distinct from 'admin' then raise exception 'Only an administrator can reopen a closed application.' using errcode = '42501'; end if;
    if v_note is null then raise exception 'Add a reason before reopening this application.' using errcode = '22023'; end if;
    if p_status = 'processing' then raise exception 'Reopen as Completed first; Desk 1 starts Processing when an employee claims the application.' using errcode = '22023'; end if;
  elsif not (
    (v_old_normalized = 'completed' and p_status in ('processing','rejected'))
    or (v_old_normalized = 'incomplete' and p_status in ('completed','rejected'))
    or (v_old_normalized = 'processing' and p_status in ('approved','rejected','fraud','cancelled'))
    or (v_old_normalized = 'approved' and p_status in ('disbursed','cancelled'))
  ) then
    raise exception 'Cannot change application status from % to %.',v_old,p_status using errcode = '22023';
  end if;
  if p_status = 'completed' and cardinality(public.missing_required_loan_documents(v_documents)) > 0 then
    raise exception 'The application cannot be marked Completed until all required documents are uploaded.' using errcode = '22023';
  end if;
  if p_status in ('rejected','fraud','cancelled') and v_note is null then
    raise exception 'Add a reason before saving the % status.',p_status using errcode = '22023';
  end if;
  if v_role is null then
    raise exception 'Staff access required.' using errcode = '42501';
  elsif v_role = 'desk1' then
    if p_status = 'processing' and v_old_normalized = 'completed' and v_current_desk = 'desk1'
       and v_assigned_to = auth.uid() and cardinality(public.missing_required_loan_documents(v_documents)) = 0 then
      null; -- Desk 1 claim/start-review transition.
    elsif p_status <> 'rejected' or v_old_normalized not in ('completed','incomplete','processing')
       or v_current_desk <> 'desk1' or v_assigned_to is distinct from auth.uid() then
      raise exception 'Desk 1 can start review on its claimed completed files or reject its assigned active applications.' using errcode = '42501';
    end if;
  elsif v_role = 'desk3' then
    if p_status <> 'disbursed' or v_old_normalized <> 'approved' or v_current_desk <> 'desk3'
       or v_assigned_to is distinct from auth.uid() then
      raise exception 'Desk 3 can only mark its assigned approved application as disbursed.' using errcode = '42501';
    end if;
  elsif v_role = 'admin' and p_status = 'processing' and v_old_normalized = 'completed' then
    raise exception 'Desk 1 starts Processing by claiming the completed application.' using errcode = '42501';
  elsif v_role <> 'admin' then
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

-- Desk 1 claiming a complete submission is the event that starts Processing.
create or replace function public.claim_application(p_application_id uuid)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := public.kemlan_staff_role();
  v_label text;
  v_stage text;
  v_status text;
  v_documents jsonb;
  v_next_status text;
begin
  if v_role is null or v_role not in ('desk1','desk2','desk3') then raise exception 'Only desk staff can claim applications.' using errcode = '42501'; end if;
  select desk_label into v_label from public.admin_users where user_id = auth.uid() and role = v_role;
  select workflow_stage,status,uploaded_documents into v_stage,v_status,v_documents
    from public.loan_applications where id = p_application_id and current_desk = v_role and assigned_to is null
      and deleted_at is null and status not in ('approved','rejected','fraud','cancelled','disbursed') for update;
  if not found then raise exception 'This application is no longer available to claim.' using errcode = 'P0002'; end if;
  update public.loan_applications set assigned_to = auth.uid() where id = p_application_id;
  if v_role = 'desk1' then
    if cardinality(public.missing_required_loan_documents(v_documents)) = 0 then
      perform public.set_application_status(p_application_id,'processing','Desk 1 began reviewing the application.');
    else
      update public.loan_applications set status = 'incomplete' where id = p_application_id;
      v_stage := coalesce(v_stage,'desk1_intake');
    end if;
  end if;
  v_next_status := case when v_role = 'desk1' and cardinality(public.missing_required_loan_documents(v_documents)) > 0 then 'incomplete' else 'processing' end;
  insert into public.application_activity(application_id,actor_id,actor_email,actor_role,action,from_stage,to_stage,notes)
  values(p_application_id,auth.uid(),coalesce((select auth.jwt() ->> 'email'),'staff'),v_role,
    'Claimed application as ' || coalesce(v_label,upper(v_role)),v_stage,v_stage,
    case when v_role = 'desk1' and v_next_status = 'processing' then 'Desk 1 review started; status set to Processing.' else 'Status was not changed.' end);
end;
$$;
revoke all on function public.claim_application(uuid) from public,anon;
grant execute on function public.claim_application(uuid) to authenticated;

notify pgrst,'reload schema';
commit;
