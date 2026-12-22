begin;

-- Desk 1 can view files they handed to Desk 2 in the dedicated transfer view.
-- This is read-only and does not change application ownership or status.
drop policy if exists "Desk 1 can view applications transferred to Desk 2" on public.loan_applications;
create policy "Desk 1 can view applications transferred to Desk 2" on public.loan_applications
  for select to authenticated
  using (
    (select public.kemlan_staff_role()) = 'desk1'
    and current_desk = 'desk2'
    and workflow_stage = 'desk2_review'
    and deleted_at is null
  );

commit;
