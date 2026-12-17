-- Restore Desk 1 claim-time processing while preserving optional Processing reopen reasons and Desk 2 cancellation. Rejection
-- does not require a note; fraud and cancellation still require an audit reason.
-- Admin status overrides and regular desk transition limits are preserved.
begin;

-- Ensure all immediate and scheduled applicant status emails share a queue
-- that supports cancellation events. This is safe for an existing queue.
create table if not exists public.application_email_events (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null references public.loan_applications(id) on delete cascade,
  event_type text not null,
  incomplete_cycle_id uuid,
  email_status text not null default 'pending' check (email_status in ('pending','sending','sent','failed','skipped')),
  recipient_email text,
  provider_message_id text,
  last_error text,
  attempt_count integer not null default 0,
  created_at timestamptz not null default now(),
  sent_at timestamptz
);
alter table public.application_email_events drop constraint if exists application_email_events_event_type_check;
alter table public.application_email_events add constraint application_email_events_event_type_check
  check (event_type in ('processing_started','fraud_cancelled','incomplete_reminder_1','incomplete_reminder_2','incomplete_reminder_3','incomplete_cancelled','applicant_cancelled'));
create unique index if not exists application_email_events_status_once_idx
  on public.application_email_events(application_id,event_type) where incomplete_cycle_id is null;
create unique index if not exists application_email_events_incomplete_cycle_idx
  on public.application_email_events(application_id,event_type,incomplete_cycle_id) where incomplete_cycle_id is not null;
create index if not exists application_email_events_pending_idx
  on public.application_email_events(email_status,created_at) where email_status in ('pending','failed');
alter table public.application_email_events enable row level security;
revoke all on public.application_email_events from public,anon,authenticated;
grant select,insert,update on public.application_email_events to service_role;

create or replace function public.enqueue_application_status_email()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if old.status is distinct from new.status and new.status in ('processing','fraud') then
    insert into public.application_email_events(application_id,event_type)
    values(new.id,case when new.status = 'processing' then 'processing_started' else 'fraud_cancelled' end)
    on conflict do nothing;
  end if;
  return new;
end;
$$;
revoke all on function public.enqueue_application_status_email() from public,anon,authenticated;
drop trigger if exists loan_application_enqueue_status_email on public.loan_applications;
create trigger loan_application_enqueue_status_email
after update of status on public.loan_applications
for each row execute function public.enqueue_application_status_email();

-- Ensure delivery columns exist, then expose only a narrowly scoped server RPC.
alter table public.application_status_history
  add column if not exists rejection_email_status text,
  add column if not exists rejection_email_sent_at timestamptz,
  add column if not exists rejection_email_error text;
alter table public.application_status_history drop constraint if exists application_status_history_rejection_email_status_check;
alter table public.application_status_history add constraint application_status_history_rejection_email_status_check
  check (rejection_email_status is null or rejection_email_status in ('pending','sending','sent','failed'));

create or replace function public.update_rejection_email_delivery_server(
  p_application_id uuid,
  p_history_id bigint,
  p_status text,
  p_error text default null
)
returns boolean language plpgsql security definer set search_path = ''
as $$
declare
  v_updated integer;
begin
  if p_status not in ('sending','sent','failed') then
    raise exception 'Choose a valid rejection email delivery status.' using errcode = '22023';
  end if;
  if p_status = 'sending' then
    update public.application_status_history h
    set rejection_email_status = 'sending', rejection_email_error = null
    from public.loan_applications a
    where h.id = p_history_id and h.application_id = p_application_id and h.application_id = a.id
      and h.new_status = 'rejected' and h.rejection_email_status in ('pending','failed')
      and a.status = 'rejected' and a.deleted_at is null;
  else
    update public.application_status_history h
    set rejection_email_status = p_status,
        rejection_email_sent_at = case when p_status = 'sent' then now() else h.rejection_email_sent_at end,
        rejection_email_error = case when p_status = 'failed' then left(nullif(trim(coalesce(p_error,'')),''),500) else null end
    from public.loan_applications a
    where h.id = p_history_id and h.application_id = p_application_id and h.application_id = a.id
      and h.new_status = 'rejected' and h.rejection_email_status = 'sending'
      and a.status = 'rejected' and a.deleted_at is null;
  end if;
  get diagnostics v_updated = row_count;
  return v_updated > 0;
end;
$$;
revoke all on function public.update_rejection_email_delivery_server(uuid,bigint,text,text) from public,anon,authenticated;
grant execute on function public.update_rejection_email_delivery_server(uuid,bigint,text,text) to service_role;

create or replace function public.set_application_status(
  p_application_id uuid,
  p_status text,
  p_notes text default null
)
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

  if p_status in ('fraud','cancelled') and v_note is null then
    raise exception 'Add a reason before saving the % status.',p_status using errcode = '22023';
  end if;

  if v_role is distinct from 'admin' then
    if v_old_normalized in ('approved','rejected','fraud','cancelled','disbursed') and p_status in ('completed','incomplete','processing') then
      raise exception 'Only an administrator can reopen an application.' using errcode = '42501';
    elsif not (
      (v_old_normalized = 'completed' and p_status in ('processing','rejected','cancelled'))
      or (v_old_normalized = 'incomplete' and p_status in ('completed','rejected','cancelled'))
      or (v_old_normalized = 'processing' and p_status in ('approved','rejected','fraud','cancelled'))
      or (v_old_normalized = 'approved' and p_status in ('disbursed','cancelled','rejected'))
    ) then
      raise exception 'Cannot change application status from % to %.',v_old,p_status using errcode = '22023';
    end if;
  elsif v_old_normalized in ('approved','rejected','fraud','cancelled','disbursed') and p_status in ('completed','incomplete','processing') then
    v_reopening := true;
    if v_note is null and p_status <> 'processing' then raise exception 'Add a reason before reopening this application.' using errcode = '22023'; end if;
  end if;

  if v_role is distinct from 'admin' and p_status = 'completed'
     and cardinality(public.missing_required_loan_documents(v_documents)) > 0 then
    raise exception 'The application cannot be marked Completed until all required documents are uploaded.' using errcode = '22023';
  end if;

  if v_role is null then
    raise exception 'Staff access required.' using errcode = '42501';
  elsif v_role = 'admin' then
    null;
  elsif v_role in ('desk1','desk2','desk3') then
    if p_status = 'processing' and v_role = 'desk1'
       and v_old_normalized = 'completed' and v_current_desk = 'desk1'
       and v_assigned_to is not distinct from auth.uid()
       and cardinality(public.missing_required_loan_documents(v_documents)) = 0 then
      null; -- Desk 1 claim starts processing for a claimed complete application.
    elsif p_status = 'rejected'
       and v_old_normalized in ('completed','incomplete','processing','approved')
       and v_current_desk = v_role and v_assigned_to is not distinct from auth.uid() then
      null;
    elsif p_status = 'cancelled'
       and v_old_normalized in ('completed','incomplete','processing','approved')
       and v_current_desk = v_role and v_assigned_to is not distinct from auth.uid()
       and ((v_role in ('desk1','desk2') and v_note = 'Cancelled by Kemlan.') or v_note = 'Cancelled at applicant request.') then
      null;
    elsif p_status = 'disbursed' and v_role = 'desk3' and v_old_normalized = 'approved'
       and v_current_desk = 'desk3' and v_assigned_to is not distinct from auth.uid() then
      null;
    else
      raise exception 'This desk can only reject or record an authorized cancellation for its assigned application.' using errcode = '42501';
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
notify pgrst,'reload schema';
commit;
