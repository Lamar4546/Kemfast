-- Correct active application records left in contradictory states by earlier
-- completeness rules. No application rows or applicant fields are deleted.
begin;

do $$
declare
  app record;
begin
  for app in
    select id, status, workflow_stage, current_desk, assigned_desk
    from public.loan_applications
    where deleted_at is null
      and status in ('new','pending_approval','processing')
      and cardinality(public.missing_required_loan_documents(uploaded_documents)) > 0
    for update
  loop
    update public.loan_applications
    set status = 'incomplete', workflow_stage = 'desk1_intake',
        current_desk = 'desk1', assigned_desk = 'desk1', assigned_to = null
    where id = app.id;

    insert into public.application_status_history
      (application_id, old_status, new_status, changed_by, changed_by_email, changed_by_role, changed_at, note)
    values
      (app.id, app.status, 'incomplete', null, 'System reconciliation', 'system', now(),
       'Corrected record: one or more required loan documents were missing. Returned to Desk 1 intake.');
  end loop;
end;
$$;

-- Active files must never display a terminal workflow stage. Incomplete files
-- always return to the intake stage so Desk 1 can request and review uploads.
update public.loan_applications
set workflow_stage = 'desk1_intake', current_desk = 'desk1', assigned_desk = 'desk1', assigned_to = null
where deleted_at is null and status = 'incomplete'
  and (workflow_stage = 'complete' or current_desk <> 'desk1' or assigned_desk <> 'desk1');

-- Repair a stale Complete stage on active files to the stage implied by their
-- current owner. This changes routing metadata only; application statuses stay put.
update public.loan_applications
set workflow_stage = case current_desk
      when 'desk2' then 'desk2_review'
      when 'admin' then 'admin_review'
      when 'desk3' then 'desk3_agreement'
      else 'desk1_intake'
    end
where deleted_at is null and status in ('new','processing') and workflow_stage = 'complete';

notify pgrst, 'reload schema';
commit;
