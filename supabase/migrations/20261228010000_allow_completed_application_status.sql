-- Ensure the production constraint accepts statuses assigned by the document
-- completeness trigger. No application rows are changed by this migration.
begin;

alter table public.loan_applications
  drop constraint if exists loan_applications_status_check;

alter table public.loan_applications
  add constraint loan_applications_status_check
  check (status in (
    'new', 'completed', 'incomplete', 'pending_approval', 'processing',
    'approved', 'rejected', 'fraud', 'cancelled', 'disbursed'
  ));

-- Initial status history is written by an AFTER INSERT trigger. Keep its
-- allow-list in sync too, otherwise a valid Completed/Incomplete insert can
-- still fail with SQLSTATE 23514 after the application row is inserted.
alter table public.application_status_history
  drop constraint if exists application_status_history_old_status_check;
alter table public.application_status_history
  drop constraint if exists application_status_history_new_status_check;
alter table public.application_status_history
  add constraint application_status_history_old_status_check
  check (old_status is null or old_status in (
    'new', 'completed', 'incomplete', 'pending_approval', 'processing',
    'approved', 'rejected', 'fraud', 'cancelled', 'disbursed'
  ));
alter table public.application_status_history
  add constraint application_status_history_new_status_check
  check (new_status in (
    'new', 'completed', 'incomplete', 'pending_approval', 'processing',
    'approved', 'rejected', 'fraud', 'cancelled', 'disbursed'
  ));

-- The BEFORE INSERT completeness trigger can assign Completed or Incomplete.
drop policy if exists "Anyone can submit an application" on public.loan_applications;
create policy "Anyone can submit an application" on public.loan_applications
  for insert to anon, authenticated
  with check (status in ('new', 'completed', 'incomplete'));

notify pgrst, 'reload schema';
commit;
