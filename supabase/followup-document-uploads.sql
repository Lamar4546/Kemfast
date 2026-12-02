-- Optional post-submission document uploads for the Kemlan QR application.
-- Additive migration: this creates a private request-token table and RPCs;
-- it does not delete or rewrite existing applications or uploaded files.
-- Run in the Supabase SQL Editor after the base Kemlan schema is installed.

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

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'document_upload_requests'
      and policyname = 'Kemlan staff can view document upload requests'
  ) then
    execute 'create policy "Kemlan staff can view document upload requests" on public.document_upload_requests for select to authenticated using ((select public.is_kemlan_admin()))';
  end if;
end;
$$;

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
  update public.document_upload_requests set revoked_at = now()
  where application_id = p_application_id and revoked_at is null;
  insert into public.document_upload_requests (application_id, token_hash, expires_at, created_by)
  values (p_application_id, p_token_hash, p_expires_at, auth.uid())
  returning id into request_id;
  return request_id;
end;
$$;
revoke all on function public.create_document_upload_request(uuid, text, timestamptz) from public;
grant execute on function public.create_document_upload_request(uuid, text, timestamptz) to authenticated;

create or replace function public.resolve_document_upload_request(p_token_hash text)
returns table (application_id uuid, applicant_first_name text, expires_at timestamptz)
language sql stable security definer set search_path = ''
as $$
  select r.application_id, a.first_name, r.expires_at
  from public.document_upload_requests r
  join public.loan_applications a on a.id = r.application_id
  where r.token_hash = p_token_hash and r.revoked_at is null and r.expires_at > now()
  limit 1;
$$;
revoke all on function public.resolve_document_upload_request(text) from public;
grant execute on function public.resolve_document_upload_request(text) to anon, authenticated;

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
  if coalesce(p_document ->> 'size', '') !~ '^[0-9]+$' or length(p_document ->> 'size') > 10 then return false; end if;
  document_size := (p_document ->> 'size')::bigint;
  if document_type not in ('Government ID','TRN','Recent photograph','Proof of address / JP letter','3 months payslips','2 months bank statements','Work ID')
     or document_mime not in ('application/pdf','image/jpeg')
     or document_size < 1 or document_size > 8388608
     or document_path is null or document_path ~ '\.\.' then return false; end if;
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
