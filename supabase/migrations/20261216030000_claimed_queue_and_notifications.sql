-- Make each staff member's claimed queue readable and make claim confirmation
-- visible in the bell. This migration preserves existing applications.
begin;

drop policy if exists "Staff can view own claimed applications" on public.loan_applications;
create policy "Staff can view own claimed applications" on public.loan_applications
  for select to authenticated
  using (assigned_to = (select auth.uid()));

create or replace function public.list_my_assigned_applications()
returns setof public.loan_applications
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_role text := public.kemlan_staff_role();
begin
  if v_role is null or v_role not in ('desk1','desk2','desk3') then
    raise exception 'Desk staff access is required.' using errcode = '42501';
  end if;
  return query
    select a.* from public.loan_applications a
    where a.assigned_to = auth.uid() and a.deleted_at is null
    order by a.created_at desc;
end;
$$;
revoke all on function public.list_my_assigned_applications() from public,anon;
grant execute on function public.list_my_assigned_applications() to authenticated;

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
  if v_role is null or v_role not in ('desk1','desk2','desk3') then
    raise exception 'Only desk staff can claim applications.' using errcode = '42501';
  end if;
  select desk_label into v_label from public.admin_users where user_id = auth.uid() and role = v_role;
  select workflow_stage,status,uploaded_documents into v_stage,v_status,v_documents
    from public.loan_applications
    where id = p_application_id and current_desk = v_role and assigned_to is null
      and deleted_at is null and status not in ('approved','rejected','fraud','cancelled','disbursed')
    for update;
  if not found then raise exception 'This application is no longer available to claim.' using errcode = 'P0002'; end if;

  update public.loan_applications
    set current_desk = v_role,assigned_desk = v_role,assigned_to = auth.uid()
    where id = p_application_id;
  if v_role = 'desk1' then
    if cardinality(public.missing_required_loan_documents(v_documents)) = 0 then
      perform public.set_application_status(p_application_id,'processing','Desk 1 began reviewing the application.');
    else
      update public.loan_applications set status = 'incomplete' where id = p_application_id;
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

create or replace function public.notify_application_desk_transfer()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := new.current_desk;
  v_label text;
  v_message text;
begin
  if v_role is null or v_role not in ('admin','desk1','desk2','desk3') then return new; end if;
  if new.assigned_to is null and new.status in ('approved','rejected','fraud','cancelled','disbursed') then return new; end if;
  if old.current_desk is not distinct from new.current_desk
     and old.assigned_to is not distinct from new.assigned_to then return new; end if;
  select desk_label into v_label from public.admin_users where user_id = auth.uid();
  if old.current_desk is not distinct from new.current_desk and new.assigned_to = auth.uid() then
    v_message := 'You claimed this application. It is now in My claimed applications.';
  else
    v_message := coalesce(v_label,case when auth.uid() is null then 'The system' else upper(coalesce(public.kemlan_staff_role(),'staff')) end)
      || ' transferred an application to your desk.';
  end if;
  insert into public.application_notifications(application_id,target_role,target_user,message)
  values(new.id,v_role,new.assigned_to,v_message);
  return new;
end;
$$;
revoke all on function public.notify_application_desk_transfer() from public,anon,authenticated;

drop trigger if exists loan_application_notify_desk_transfer on public.loan_applications;
create trigger loan_application_notify_desk_transfer
after update of current_desk,assigned_to on public.loan_applications
for each row execute function public.notify_application_desk_transfer();

notify pgrst,'reload schema';
commit;
