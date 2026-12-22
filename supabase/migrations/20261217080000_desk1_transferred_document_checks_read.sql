begin;

-- Keep saved document-screening results available in the application folder
-- after Desk 1 hands the application to Desk 2.
drop policy if exists "Desk 1 can view checks for applications transferred to Desk 2" on public.application_document_checks;
create policy "Desk 1 can view checks for applications transferred to Desk 2" on public.application_document_checks
  for select to authenticated
  using (
    (select public.kemlan_staff_role()) = 'desk1'
    and exists (
      select 1
      from public.loan_applications a
      where a.id = application_document_checks.application_id
        and a.current_desk = 'desk2'
        and a.workflow_stage = 'desk2_review'
        and a.deleted_at is null
    )
  );

commit;
