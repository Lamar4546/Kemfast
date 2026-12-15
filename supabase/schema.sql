-- Run once in Supabase SQL Editor. This schema matches the Kemlan QR application.
-- Public visitors may submit. Only signed-in, allowlisted staff may read applications.
create extension if not exists pgcrypto;

create table if not exists public.loan_applications (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  status text not null default 'new' check (status in ('new','pending_approval','approved','rejected')),
  application_source text not null default 'website',
  first_name text not null,
  middle_name text,
  last_name text not null,
  date_of_birth date not null,
  trn text not null check (trn ~ '^\d{3}-?\d{3}-?\d{3}$'),
  id_type text not null,
  phone text not null,
  other_phone text,
  email text not null,
  home_address text not null,
  town text not null,
  parish text not null,
  residence text not null,
  time_at_address text not null,
  employment_status text not null,
  employment_duration text not null,
  employer_name text not null,
  employer_sector text not null,
  job_title text not null,
  branch_department text,
  company_address text not null,
  company_phone text not null,
  supervisor_name text not null,
  supervisor_phone text not null,
  salary_deduction_allowed text not null check (salary_deduction_allowed in ('Yes','No')),
  pay_frequency text not null,
  net_pay numeric(12,2) not null check (net_pay >= 0),
  next_pay_date date not null,
  has_additional_income text not null check (has_additional_income in ('Yes','No')),
  loan_amount numeric(12,2) not null check (loan_amount > 0),
  loan_term text not null,
  loan_purpose text not null,
  repayment_route text not null,
  promo_code text,
  loan_explanation text not null,
  has_off_payroll_loans text not null check (has_off_payroll_loans in ('Yes','No')),
  family_ref_name text not null,
  family_ref_phone text not null,
  family_ref_relationship text not null,
  family_ref_address text not null,
  other_ref_name text not null,
  other_ref_phone text not null,
  other_ref_relationship text not null,
  other_ref_address text not null,
  documents text[] not null default '{}',
  uploaded_documents jsonb not null default '[]'::jsonb check (jsonb_typeof(uploaded_documents) = 'array'),
  terms_accepted boolean not null default true,
  marketing_consent boolean not null default false,
  ai_processing_consent boolean not null default false
);

-- Upgrade the first QR-form schema if it has already been created in this project.
do $$
begin
  if exists (select 1 from information_schema.columns where table_schema='public' and table_name='loan_applications' and column_name='employment_length')
     and not exists (select 1 from information_schema.columns where table_schema='public' and table_name='loan_applications' and column_name='employment_duration') then
    alter table public.loan_applications rename column employment_length to employment_duration;
  end if;
  if exists (select 1 from information_schema.columns where table_schema='public' and table_name='loan_applications' and column_name='salary_cycle')
     and not exists (select 1 from information_schema.columns where table_schema='public' and table_name='loan_applications' and column_name='pay_frequency') then
    alter table public.loan_applications rename column salary_cycle to pay_frequency;
  end if;
end $$;

alter table public.loan_applications
  add column if not exists status text not null default 'new',
  add column if not exists application_source text not null default 'unknown',
  add column if not exists middle_name text,
  add column if not exists id_type text,
  add column if not exists other_phone text,
  add column if not exists residence text,
  add column if not exists time_at_address text,
  add column if not exists employment_status text,
  add column if not exists employment_duration text,
  add column if not exists employer_sector text,
  add column if not exists branch_department text,
  add column if not exists company_address text,
  add column if not exists company_phone text,
  add column if not exists supervisor_name text,
  add column if not exists supervisor_phone text,
  add column if not exists salary_deduction_allowed text,
  add column if not exists pay_frequency text,
  add column if not exists repayment_route text,
  add column if not exists promo_code text,
  add column if not exists loan_explanation text,
  add column if not exists family_ref_name text,
  add column if not exists family_ref_phone text,
  add column if not exists family_ref_relationship text,
  add column if not exists family_ref_address text,
  add column if not exists other_ref_name text,
  add column if not exists other_ref_phone text,
  add column if not exists other_ref_relationship text,
  add column if not exists other_ref_address text,
  add column if not exists documents text[] not null default '{}',
  add column if not exists uploaded_documents jsonb not null default '[]'::jsonb,
  add column if not exists terms_accepted boolean not null default true,
  add column if not exists marketing_consent boolean not null default false,
  add column if not exists ai_processing_consent boolean not null default false,
  add column if not exists has_off_payroll_loans text not null default 'No';

alter table public.loan_applications alter column application_source set default 'website';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'loan_applications_application_source_check') then
    alter table public.loan_applications add constraint loan_applications_application_source_check
      check (application_source in ('qr','website','unknown'));
  end if;
end $$;

-- Keep applicant files private. Uploads are made through short-lived signed URLs.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('loan-documents', 'loan-documents', false, 8388608, array['application/pdf','image/jpeg'])
on conflict (id) do update set
  name = excluded.name,
  public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'loan_applications_uploaded_documents_array') then
    alter table public.loan_applications add constraint loan_applications_uploaded_documents_array
      check (jsonb_typeof(uploaded_documents) = 'array');
  end if;
end $$;

-- Keep the allowed review states in sync with the admin dashboard.
alter table public.loan_applications drop constraint if exists loan_applications_status_check;
alter table public.loan_applications add constraint loan_applications_status_check
  check (status in ('new','pending_approval','approved','rejected'));

alter table public.loan_applications drop constraint if exists loan_applications_has_off_payroll_loans_check;
alter table public.loan_applications add constraint loan_applications_has_off_payroll_loans_check
  check (has_off_payroll_loans in ('Yes','No'));

-- The admin lists recent records and filters by status/source. These indexes keep
-- those reads responsive as the application table grows.
create index if not exists loan_applications_created_at_idx
  on public.loan_applications (created_at desc);
create index if not exists loan_applications_status_created_at_idx
  on public.loan_applications (status, created_at desc);
create index if not exists loan_applications_source_created_at_idx
  on public.loan_applications (application_source, created_at desc);

create table if not exists public.admin_users (
  user_id uuid primary key references auth.users(id) on delete cascade,
  role text not null default 'admin' check (role in ('admin','desk1','desk2','desk3')),
  staff_email text,
  added_at timestamptz not null default now()
);
alter table public.admin_users add column if not exists role text not null default 'admin';
alter table public.admin_users add column if not exists staff_email text;
alter table public.admin_users drop constraint if exists admin_users_role_check;
alter table public.admin_users add constraint admin_users_role_check check (role in ('admin','desk1','desk2','desk3'));

alter table public.loan_applications enable row level security;
alter table public.admin_users enable row level security;

create or replace function public.is_kemlan_admin()
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (select 1 from public.admin_users where user_id = (select auth.uid()) and role = 'admin');
$$;
revoke all on function public.is_kemlan_admin() from public;
grant execute on function public.is_kemlan_admin() to authenticated;

drop policy if exists "Anyone can submit an application" on public.loan_applications;
create policy "Anyone can submit an application" on public.loan_applications
  for insert to anon, authenticated with check (status = 'new');

drop policy if exists "Kemlan staff can view applications" on public.loan_applications;
create policy "Kemlan staff can view applications" on public.loan_applications
  for select to authenticated using ((select public.is_kemlan_admin()));

drop policy if exists "Admins can view their own allowlist entry" on public.admin_users;
drop policy if exists "Staff and admins can view staff directory" on public.admin_users;
create policy "Staff and admins can view staff directory" on public.admin_users
  for select to authenticated using (user_id = (select auth.uid()) or (select public.is_kemlan_admin()));

revoke all on public.loan_applications from anon, authenticated;
revoke insert (status, created_at) on public.loan_applications from anon, authenticated;
grant insert (
  id, application_source, first_name, middle_name, last_name, date_of_birth,
  trn, id_type, phone, other_phone, email, home_address, town, parish, residence,
  time_at_address, employment_status, employment_duration, employer_name,
  employer_sector, job_title, branch_department, company_address, company_phone,
  supervisor_name, supervisor_phone, salary_deduction_allowed, pay_frequency,
  net_pay, next_pay_date, has_additional_income, loan_amount, loan_term,
  loan_purpose, repayment_route, promo_code, loan_explanation,
  has_off_payroll_loans, family_ref_name, family_ref_phone,
  family_ref_relationship, family_ref_address, other_ref_name, other_ref_phone,
  other_ref_relationship, other_ref_address, documents, uploaded_documents,
  terms_accepted, marketing_consent, ai_processing_consent
) on public.loan_applications to anon, authenticated;
grant select on public.loan_applications to authenticated;
grant update (status) on public.loan_applications to authenticated;
grant delete on public.loan_applications to authenticated;
drop policy if exists "Kemlan staff can update application status" on public.loan_applications;
create policy "Kemlan staff can update application status" on public.loan_applications
  for update to authenticated using ((select public.is_kemlan_admin()))
  with check ((select public.is_kemlan_admin()));
drop policy if exists "Kemlan staff can delete applications" on public.loan_applications;
create policy "Kemlan staff can delete applications" on public.loan_applications
  for delete to authenticated using ((select public.is_kemlan_admin()));
revoke all on public.admin_users from anon, authenticated;
grant select on public.admin_users to authenticated;

-- Applicants can send missing documents later through a short-lived link.
-- Only staff can create/revoke links; the raw link token is never stored.
create table if not exists public.document_upload_requests (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null references public.loan_applications(id) on delete cascade,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);
create index if not exists document_upload_requests_application_idx
  on public.document_upload_requests (application_id, created_at desc);
alter table public.document_upload_requests enable row level security;
revoke all on public.document_upload_requests from anon, authenticated;
grant select on public.document_upload_requests to authenticated;
drop policy if exists "Kemlan staff can view document upload requests" on public.document_upload_requests;
create policy "Kemlan staff can view document upload requests" on public.document_upload_requests
  for select to authenticated using ((select public.is_kemlan_admin()));

-- Revoke older links and create the replacement atomically.
create or replace function public.create_document_upload_request(p_application_id uuid, p_token_hash text, p_expires_at timestamptz)
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  request_id uuid;
begin
  if not public.is_kemlan_admin() then raise exception 'Staff access required.' using errcode = '42501'; end if;
  if p_token_hash !~ '^[0-9a-f]{64}$' or p_expires_at <= now() or p_expires_at > now() + interval '8 days' then
    raise exception 'Invalid document upload request.' using errcode = '22023';
  end if;
  perform 1 from public.loan_applications where id = p_application_id for update;
  if not found then
    raise exception 'Application not found.' using errcode = 'P0002';
  end if;
  update public.document_upload_requests
  set revoked_at = now()
  where application_id = p_application_id and revoked_at is null;
  insert into public.document_upload_requests (application_id, token_hash, expires_at, created_by)
  values (p_application_id, p_token_hash, p_expires_at, auth.uid())
  returning id into request_id;
  return request_id;
end;
$$;
revoke all on function public.create_document_upload_request(uuid, text, timestamptz) from public;
grant execute on function public.create_document_upload_request(uuid, text, timestamptz) to authenticated;

-- Expose only the minimum applicant context needed to confirm a valid upload link.
create or replace function public.resolve_document_upload_request(p_token_hash text)
returns table (application_id uuid, applicant_first_name text, expires_at timestamptz)
language sql stable security definer set search_path = ''
as $$
  select r.application_id, a.first_name, r.expires_at
  from public.document_upload_requests r
  join public.loan_applications a on a.id = r.application_id
  where r.token_hash = p_token_hash
    and r.revoked_at is null
    and r.expires_at > now()
  limit 1;
$$;
revoke all on function public.resolve_document_upload_request(text) from public;
grant execute on function public.resolve_document_upload_request(text) to anon, authenticated;

-- Append document metadata atomically, and only for an active, unexpired token.
create or replace function public.record_followup_document(p_token_hash text, p_document jsonb)
returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
  target_application_id uuid;
  document_path text;
  document_type text;
  document_mime text;
  document_size bigint;
begin
  if jsonb_typeof(p_document) <> 'object' then return false; end if;
  document_path := p_document ->> 'path';
  document_type := p_document ->> 'document_type';
  document_mime := p_document ->> 'content_type';
  if coalesce(p_document ->> 'size', '') !~ '^[0-9]+$' then return false; end if;
  if length(p_document ->> 'size') > 10 then return false; end if;
  document_size := (p_document ->> 'size')::bigint;
  if document_type not in ('Government ID','TRN','Recent photograph','Proof of address / JP letter','3 months payslips','2 months bank statements','Work ID')
     or document_mime not in ('application/pdf','image/jpeg')
     or document_size < 1 or document_size > 8388608
     or document_path is null or document_path ~ '\.\.' then
    return false;
  end if;
  if document_type = '2 months bank statements' and document_mime <> 'application/pdf' then return false; end if;
  if (document_mime = 'application/pdf' and document_path !~ '\.pdf$')
     or (document_mime = 'image/jpeg' and document_path !~ '\.(jpg|jpeg)$') then return false; end if;

  select r.application_id into target_application_id
  from public.document_upload_requests r
  where r.token_hash = p_token_hash and r.revoked_at is null and r.expires_at > now()
  limit 1 for update;
  if target_application_id is null or document_path not like target_application_id::text || '/%' then return false; end if;
  if not exists (select 1 from storage.objects where bucket_id = 'loan-documents' and name = document_path) then return false; end if;

  if exists (
    select 1 from public.loan_applications a,
      lateral jsonb_array_elements(coalesce(a.uploaded_documents, '[]'::jsonb)) as docs(doc)
    where a.id = target_application_id and docs.doc ->> 'path' = document_path
  ) then return true; end if;

  update public.loan_applications
  set uploaded_documents = coalesce(uploaded_documents, '[]'::jsonb) || jsonb_build_array(p_document)
  where id = target_application_id;
  return found;
end;
$$;
revoke all on function public.record_followup_document(text, jsonb) from public;
grant execute on function public.record_followup_document(text, jsonb) to anon, authenticated;

notify pgrst, 'reload schema';

-- After adding the first admin in Supabase Auth > Users, register it with its email:
-- insert into public.admin_users (user_id, role, staff_email)
-- select id, 'admin', email from auth.users where email = 'manager@kemlanfinancing.com';
