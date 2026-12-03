-- Automatically move Desk 1 applications into Processing once all required
-- documents have been uploaded. Applications with missing files stay Incomplete.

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

-- A BEFORE INSERT trigger sets Processing after it verifies the document list,
-- so permit that trigger-generated status in the public insert policy.
drop policy if exists "Anyone can submit an application" on public.loan_applications;
create policy "Anyone can submit an application" on public.loan_applications
  for insert to anon, authenticated
  with check (status in ('new','incomplete','processing'));

-- Bring already complete intake records into the same state without changing
-- their assignment or workflow stage.
update public.loan_applications
set status = 'processing'
where assigned_desk = 'desk1'
  and workflow_stage = 'desk1_intake'
  and status in ('new','incomplete')
  and cardinality(public.missing_required_loan_documents(uploaded_documents)) = 0;

notify pgrst, 'reload schema';
