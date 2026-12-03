-- Add role based intake/review/agreement workflow without removing existing records.
-- Apply after schema.sql in Supabase SQL Editor.

alter table public.admin_users
  add column if not exists role text not null default 'admin'
  check (role in ('admin','desk1','desk2','desk3'));
alter table public.admin_users add column if not exists staff_email text;
update public.admin_users a set staff_email = u.email
from auth.users u where u.id = a.user_id and a.staff_email is null;

alter table public.loan_applications
  add column if not exists workflow_stage text not null default 'desk1_intake',
  add column if not exists assigned_desk text not null default 'desk1',
  add column if not exists desk1_notes text,
  add column if not exists desk2_review_notes text,
  add column if not exists desk2_recommendation text,
  add column if not exists admin_review_notes text,
  add column if not exists admin_decision text,
  add column if not exists desk2_final_notes text,
  add column if not exists desk3_agreement_notes text;

alter table public.loan_applications drop constraint if exists loan_applications_status_check;
alter table public.loan_applications add constraint loan_applications_status_check
  check (status in ('new','pending_approval','processing','approved','rejected','fraud','cancelled'));
alter table public.loan_applications drop constraint if exists loan_applications_workflow_stage_check;
alter table public.loan_applications add constraint loan_applications_workflow_stage_check
  check (workflow_stage in ('desk1_intake','desk2_review','admin_review','desk2_final','desk3_agreement','complete'));
alter table public.loan_applications drop constraint if exists loan_applications_assigned_desk_check;
alter table public.loan_applications add constraint loan_applications_assigned_desk_check
  check (assigned_desk in ('admin','desk1','desk2','desk3'));

-- Keep applications already closed before this workflow under administrator oversight.
update public.loan_applications
set workflow_stage = 'complete', assigned_desk = 'admin'
where status in ('approved','rejected','fraud','cancelled');

create index if not exists loan_applications_assigned_desk_idx
  on public.loan_applications (assigned_desk, created_at desc);

create table if not exists public.application_activity (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null references public.loan_applications(id) on delete cascade,
  actor_id uuid references auth.users(id) on delete set null,
  actor_email text not null,
  actor_role text not null check (actor_role in ('admin','desk1','desk2','desk3')),
  action text not null,
  from_stage text,
  to_stage text,
  notes text,
  created_at timestamptz not null default now()
);
create index if not exists application_activity_created_at_idx on public.application_activity (created_at desc);
create index if not exists application_activity_application_idx on public.application_activity (application_id, created_at desc);
alter table public.application_activity enable row level security;
revoke all on public.application_activity from anon, authenticated;
grant select on public.application_activity to authenticated;

create or replace function public.kemlan_staff_role()
returns text language sql stable security definer set search_path = ''
as $$ select role from public.admin_users where user_id = (select auth.uid()) limit 1 $$;
revoke all on function public.kemlan_staff_role() from public;
grant execute on function public.kemlan_staff_role() to authenticated;

create or replace function public.is_kemlan_admin()
returns boolean language sql stable security definer set search_path = ''
as $$ select coalesce(public.kemlan_staff_role() = 'admin', false) $$;
revoke all on function public.is_kemlan_admin() from public;
grant execute on function public.is_kemlan_admin() to authenticated;

drop policy if exists "Kemlan staff can view applications" on public.loan_applications;
drop policy if exists "Assigned desk or admin can view applications" on public.loan_applications;
create policy "Assigned desk or admin can view applications" on public.loan_applications
  for select to authenticated using (
    (select public.kemlan_staff_role()) = 'admin'
    or assigned_desk = (select public.kemlan_staff_role())
  );
drop policy if exists "Kemlan staff can update application status" on public.loan_applications;
drop policy if exists "Admins can update application status" on public.loan_applications;
create policy "Admins can update application status" on public.loan_applications
  for update to authenticated using ((select public.is_kemlan_admin()))
  with check ((select public.is_kemlan_admin()));
drop policy if exists "Kemlan staff can delete applications" on public.loan_applications;
drop policy if exists "Admins can delete applications" on public.loan_applications;
create policy "Admins can delete applications" on public.loan_applications
  for delete to authenticated using ((select public.is_kemlan_admin()));
drop policy if exists "Admins can view their own allowlist entry" on public.admin_users;
drop policy if exists "Staff can view their own role" on public.admin_users;
drop policy if exists "Staff and admins can view staff directory" on public.admin_users;
create policy "Staff and admins can view staff directory" on public.admin_users
  for select to authenticated using (user_id = (select auth.uid()) or (select public.is_kemlan_admin()));
drop policy if exists "Admins can view activity" on public.application_activity;
drop policy if exists "Admins can view all application activity" on public.application_activity;
create policy "Admins can view all application activity" on public.application_activity
  for select to authenticated using ((select public.is_kemlan_admin()));

create or replace function public.advance_application(
  p_application_id uuid,
  p_notes text default null,
  p_recommendation text default null,
  p_decision text default null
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
begin
  if v_role is null then raise exception 'Staff access required.' using errcode = '42501'; end if;
  if v_notes is null then raise exception 'Add the review notes or agreement draft before transferring this application.' using errcode = '22023'; end if;
  select workflow_stage into v_stage from public.loan_applications where id = p_application_id for update;
  if not found then raise exception 'Application not found.' using errcode = 'P0002'; end if;

  if v_role = 'desk1' and v_stage = 'desk1_intake' then
    v_next := 'desk2_review'; v_assignee := 'desk2'; v_action := 'Desk 1 completed intake and transferred to Desk 2';
    update public.loan_applications set desk1_notes = v_notes, workflow_stage = v_next, assigned_desk = v_assignee, status = 'processing' where id = p_application_id;
  elsif v_role = 'desk2' and v_stage = 'desk2_review' then
    if p_recommendation is null or p_recommendation not in ('approve','decline','review') then raise exception 'Choose an affordability recommendation.' using errcode = '22023'; end if;
    v_next := 'admin_review'; v_assignee := 'admin'; v_action := 'Desk 2 submitted findings to Admin · Recommendation: ' || p_recommendation;
    update public.loan_applications set desk2_review_notes = v_notes, desk2_recommendation = p_recommendation, workflow_stage = v_next, assigned_desk = v_assignee, status = 'processing' where id = p_application_id;
  elsif v_role = 'admin' and v_stage = 'admin_review' then
    if p_decision is null or p_decision not in ('approve','reject','fraud','cancel') then raise exception 'Choose an administrative decision.' using errcode = '22023'; end if;
    v_action := 'Admin decision: ' || p_decision;
    if p_decision in ('reject','fraud','cancel') then
      v_next := 'complete'; v_assignee := 'admin';
      update public.loan_applications set admin_review_notes = v_notes, admin_decision = p_decision, workflow_stage = v_next, assigned_desk = v_assignee,
        status = case p_decision when 'fraud' then 'fraud' when 'cancel' then 'cancelled' else 'rejected' end where id = p_application_id;
    else
      v_next := 'desk2_final'; v_assignee := 'desk2';
      update public.loan_applications set admin_review_notes = v_notes, admin_decision = p_decision, workflow_stage = v_next, assigned_desk = v_assignee, status = 'processing' where id = p_application_id;
    end if;
  elsif v_role = 'desk2' and v_stage = 'desk2_final' then
    v_next := 'desk3_agreement'; v_assignee := 'desk3'; v_action := 'Desk 2 completed final review and transferred to Desk 3';
    update public.loan_applications set desk2_final_notes = v_notes, workflow_stage = v_next, assigned_desk = v_assignee, status = 'processing' where id = p_application_id;
  elsif v_role = 'desk3' and v_stage = 'desk3_agreement' then
    v_next := 'complete'; v_assignee := 'admin'; v_action := 'Desk 3 drafted the agreement and marked the file complete';
    update public.loan_applications set desk3_agreement_notes = v_notes, workflow_stage = v_next, assigned_desk = v_assignee, status = 'approved' where id = p_application_id;
  else
    raise exception 'This application is not assigned to your desk, or this action is not available at its current stage.' using errcode = '42501';
  end if;

  insert into public.application_activity (application_id, actor_id, actor_email, actor_role, action, from_stage, to_stage, notes)
  values (p_application_id, auth.uid(), v_email, v_role, v_action, v_stage, v_next, v_notes);
end;
$$;
revoke all on function public.advance_application(uuid,text,text,text) from public;
grant execute on function public.advance_application(uuid,text,text,text) to authenticated;

-- Let intake/review desks request missing files for an application they can see.
create or replace function public.create_document_upload_request(p_application_id uuid, p_token_hash text, p_expires_at timestamptz)
returns uuid language plpgsql security definer set search_path = ''
as $$
declare
  request_id uuid;
begin
  if coalesce(public.kemlan_staff_role() in ('admin','desk1','desk2'), false) = false then
    raise exception 'Authorized staff access required.' using errcode = '42501';
  end if;
  if p_token_hash !~ '^[0-9a-f]{64}$' or p_expires_at <= now() or p_expires_at > now() + interval '8 days' then
    raise exception 'Invalid document upload request.' using errcode = '22023';
  end if;
  perform 1 from public.loan_applications
  where id = p_application_id
    and (assigned_desk = public.kemlan_staff_role() or public.kemlan_staff_role() = 'admin')
  for update;
  if not found then raise exception 'Application not found.' using errcode = 'P0002'; end if;
  update public.document_upload_requests set revoked_at = now()
  where application_id = p_application_id and revoked_at is null;
  insert into public.document_upload_requests (application_id, token_hash, expires_at, created_by)
  values (p_application_id, p_token_hash, p_expires_at, auth.uid()) returning id into request_id;
  return request_id;
end;
$$;
revoke all on function public.create_document_upload_request(uuid,text,timestamptz) from public;
grant execute on function public.create_document_upload_request(uuid,text,timestamptz) to authenticated;

create or replace function public.set_application_status(p_application_id uuid, p_status text, p_notes text default null)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := public.kemlan_staff_role();
  v_email text := coalesce((select auth.jwt() ->> 'email'), 'staff');
  v_old text;
begin
  if v_role is distinct from 'admin' then raise exception 'Only an administrator can change final status.' using errcode = '42501'; end if;
  if p_status is null or p_status not in ('new','processing','approved','rejected','fraud','cancelled') then raise exception 'Invalid application status.' using errcode = '22023'; end if;
  select status into v_old from public.loan_applications where id = p_application_id for update;
  if not found then raise exception 'Application not found.' using errcode = 'P0002'; end if;
  update public.loan_applications
  set status = p_status,
      workflow_stage = case when p_status in ('approved','rejected','fraud','cancelled') then 'complete' else workflow_stage end,
      assigned_desk = case when p_status in ('approved','rejected','fraud','cancelled') then 'admin' else assigned_desk end
  where id = p_application_id;
  insert into public.application_activity (application_id, actor_id, actor_email, actor_role, action, notes)
  values (p_application_id, auth.uid(), v_email, v_role, 'Admin changed status from ' || coalesce(v_old, 'new') || ' to ' || p_status, nullif(left(trim(coalesce(p_notes, '')),4000),''));
end;
$$;
revoke all on function public.set_application_status(uuid,text,text) from public;
grant execute on function public.set_application_status(uuid,text,text) to authenticated;

notify pgrst, 'reload schema';
