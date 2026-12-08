-- Rollback companion for 20261208020000_central_status_and_ownership.sql
-- Restores the previous upload-driven status trigger and desk visibility.
-- It intentionally keeps current_desk, assigned_to, and application_status_history
-- so no ownership or audit data is discarded. Existing application rows remain.

begin;

drop trigger if exists loan_application_complete_uploads_processing on public.loan_applications;
drop function if exists public.advance_complete_uploads_to_processing();

create or replace function public.set_loan_document_completeness()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    if cardinality(public.missing_required_loan_documents(new.uploaded_documents)) > 0 then
      new.status := 'incomplete';
    else
      new.status := 'processing';
    end if;
  elsif new.assigned_desk = 'desk1'
      and new.workflow_stage = 'desk1_intake'
      and old.status in ('incomplete','new','processing','pending_approval') then
    if cardinality(public.missing_required_loan_documents(new.uploaded_documents)) > 0 then
      new.status := 'incomplete';
    else
      new.status := 'processing';
    end if;
  end if;
  return new;
end;
$$;
drop trigger if exists loan_application_document_completeness_update on public.loan_applications;
create trigger loan_application_document_completeness_update
before update of uploaded_documents on public.loan_applications
for each row execute function public.set_loan_document_completeness();

drop policy if exists "Staff can view current desk and terminal applications" on public.loan_applications;
create policy "Assigned desk or admin can view applications" on public.loan_applications
  for select to authenticated using (
    (select public.kemlan_staff_role()) = 'admin'
    or assigned_desk = (select public.kemlan_staff_role())
  );

grant update (status) on public.loan_applications to authenticated;

notify pgrst, 'reload schema';
commit;
