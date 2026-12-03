-- The Vercel document-check endpoint authenticates staff first, then writes
-- the minimized result with the server-only Supabase key.
grant insert on public.application_document_checks to service_role;
drop policy if exists "Server can save document checks" on public.application_document_checks;
create policy "Server can save document checks" on public.application_document_checks
  for insert to service_role with check (true);

notify pgrst, 'reload schema';
