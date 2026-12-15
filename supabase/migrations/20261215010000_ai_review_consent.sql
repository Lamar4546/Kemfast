-- Record an applicant's optional consent before any documents or identifying
-- details are sent to an external AI provider for staff-assisted review.
-- Existing applications default to false and are not changed otherwise.
begin;

alter table public.loan_applications
  add column if not exists ai_processing_consent boolean not null default false;

grant insert (ai_processing_consent) on public.loan_applications to anon, authenticated;

notify pgrst, 'reload schema';
commit;
