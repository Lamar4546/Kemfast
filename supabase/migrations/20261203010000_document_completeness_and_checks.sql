-- Track applications that were submitted before their required files were ready.
-- The application form remains optional; Desk 1 cannot hand off an incomplete file.

create or replace function public.missing_required_loan_documents(p_documents jsonb)
returns text[] language sql immutable set search_path = ''
as $$
  select coalesce(array_agg(required.document_type order by required.position), '{}'::text[])
  from unnest(array[
    'Government ID',
    'TRN',
    'Recent photograph',
    'Proof of address / JP letter',
    '3 months payslips',
    '2 months bank statements'
  ]) with ordinality as required(document_type, position)
  where not exists (
    select 1
    from jsonb_array_elements(case when jsonb_typeof(p_documents) = 'array' then p_documents else '[]'::jsonb end) as uploaded(document)
    where uploaded.document ->> 'document_type' = required.document_type
  );
$$;
revoke all on function public.missing_required_loan_documents(jsonb) from public, anon, authenticated;

alter table public.loan_applications drop constraint if exists loan_applications_status_check;
alter table public.loan_applications add constraint loan_applications_status_check
  check (status in ('new','incomplete','pending_approval','processing','approved','rejected','fraud','cancelled'));

create or replace function public.set_loan_document_completeness()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    if cardinality(public.missing_required_loan_documents(new.uploaded_documents)) > 0 then
      new.status := 'incomplete';
    end if;
  elsif old.status = 'incomplete'
      and cardinality(public.missing_required_loan_documents(new.uploaded_documents)) = 0 then
    new.status := 'new';
  end if;
  return new;
end;
$$;

drop trigger if exists loan_application_document_completeness_insert on public.loan_applications;
create trigger loan_application_document_completeness_insert
before insert on public.loan_applications
for each row execute function public.set_loan_document_completeness();

drop trigger if exists loan_application_document_completeness_update on public.loan_applications;
create trigger loan_application_document_completeness_update
before update of uploaded_documents on public.loan_applications
for each row execute function public.set_loan_document_completeness();

-- Mark open intake files that were submitted before this rule was introduced.
update public.loan_applications
set status = 'incomplete'
where assigned_desk = 'desk1'
  and workflow_stage = 'desk1_intake'
  and status in ('new','processing','pending_approval')
  and cardinality(public.missing_required_loan_documents(uploaded_documents)) > 0;

create or replace function public.guard_desk2_document_handoff()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  missing text[];
begin
  if old.assigned_desk = 'desk1' and new.assigned_desk = 'desk2' then
    missing := public.missing_required_loan_documents(new.uploaded_documents);
    if cardinality(missing) > 0 then
      raise exception 'Cannot transfer to Desk 2. Missing required uploads: %', array_to_string(missing, ', ')
        using errcode = '22023';
    end if;
  end if;
  return new;
end;
$$;
drop trigger if exists loan_application_guard_desk2_handoff on public.loan_applications;
create trigger loan_application_guard_desk2_handoff
before update of assigned_desk, workflow_stage on public.loan_applications
for each row execute function public.guard_desk2_document_handoff();

drop policy if exists "Anyone can submit an application" on public.loan_applications;
create policy "Anyone can submit an application" on public.loan_applications
  for insert to anon, authenticated with check (status in ('new','incomplete'));

create table if not exists public.application_document_checks (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null references public.loan_applications(id) on delete cascade,
  document_path text not null,
  document_name text not null,
  provider text not null default 'ExifTools.com',
  result jsonb not null check (jsonb_typeof(result) = 'object'),
  checked_by uuid references auth.users(id) on delete set null,
  staff_role text not null check (staff_role in ('admin','desk1','desk2')),
  checked_at timestamptz not null default now()
);
create index if not exists application_document_checks_application_idx
  on public.application_document_checks (application_id, checked_at desc);
alter table public.application_document_checks enable row level security;
revoke all on public.application_document_checks from anon, authenticated;
grant select on public.application_document_checks to authenticated;
grant insert on public.application_document_checks to service_role;
drop policy if exists "Assigned staff can view document checks" on public.application_document_checks;
create policy "Assigned staff can view document checks" on public.application_document_checks
  for select to authenticated using (
    exists (
      select 1 from public.loan_applications a
      where a.id = application_document_checks.application_id
        and ((select public.kemlan_staff_role()) = 'admin'
          or a.assigned_desk = (select public.kemlan_staff_role()))
    )
  );
drop policy if exists "Server can save document checks" on public.application_document_checks;
create policy "Server can save document checks" on public.application_document_checks
  for insert to service_role with check (true);

create or replace function public.set_application_status(p_application_id uuid, p_status text, p_notes text default null)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := public.kemlan_staff_role();
  v_email text := coalesce((select auth.jwt() ->> 'email'), 'staff');
  v_old text;
begin
  if v_role is distinct from 'admin' then raise exception 'Only an administrator can change final status.' using errcode = '42501'; end if;
  if p_status is null or p_status not in ('new','incomplete','processing','approved','rejected','fraud','cancelled') then raise exception 'Invalid application status.' using errcode = '22023'; end if;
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

-- Restrict public submissions to the two statuses generated by this migration.
notify pgrst, 'reload schema';
