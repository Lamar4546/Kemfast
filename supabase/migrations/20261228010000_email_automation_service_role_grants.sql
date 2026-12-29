-- Server-side email automation uses Supabase's service_role through the Data API.
-- RLS bypass does not replace PostgreSQL table grants, so explicitly grant only
-- the operations needed to read incomplete applications and create upload links.
begin;

grant select on public.loan_applications to service_role;
grant select, insert, update on public.document_upload_requests to service_role;

commit;
