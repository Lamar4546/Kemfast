-- Autosave Desk 2 assessment drafts in the existing application JSON column.
-- This does not change application status, ownership, or applicant fields.
begin;

create or replace function public.save_desk2_assessment_draft(
  p_application_id uuid,
  p_report jsonb
)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := public.kemlan_staff_role();
  v_stage text;
  v_current_desk text;
  v_owner uuid;
  v_report jsonb;
begin
  if v_role is null or v_role not in ('admin','desk2') then
    raise exception 'Only Desk 2 or Admin can save this assessment.' using errcode = '42501';
  end if;
  if p_report is null or jsonb_typeof(p_report) <> 'object' then
    raise exception 'Assessment draft must be an object.' using errcode = '22023';
  end if;
  if pg_column_size(p_report) > 32000 then
    raise exception 'Assessment draft is too large.' using errcode = '22023';
  end if;
  select workflow_stage,current_desk,assigned_to
    into v_stage,v_current_desk,v_owner
    from public.loan_applications
    where id = p_application_id and deleted_at is null
    for update;
  if not found then raise exception 'Application not found or archived.' using errcode = 'P0002'; end if;
  if v_stage <> 'desk2_review' or v_current_desk <> 'desk2' then
    raise exception 'This application is not assigned to Desk 2.' using errcode = '22023';
  end if;
  if v_role = 'desk2' and v_owner is not null and v_owner is distinct from auth.uid() then
    raise exception 'This application belongs to another Desk 2 employee.' using errcode = '42501';
  end if;

  v_report := p_report - '_draft_saved_at' - '_draft_saved_by';
  update public.loan_applications
    set desk2_assessment = coalesce(desk2_assessment,'{}'::jsonb)
      || v_report
      || jsonb_build_object('_draft_saved_at',clock_timestamp(),'_draft_saved_by',auth.uid())
    where id = p_application_id;
end;
$$;

revoke all on function public.save_desk2_assessment_draft(uuid,jsonb) from public,anon;
grant execute on function public.save_desk2_assessment_draft(uuid,jsonb) to authenticated;

-- Mark an autosaved assessment as handed to Admin when the Desk 2 workflow
-- advances, while preserving all of its contents.
create or replace function public.mark_desk2_assessment_submitted()
returns trigger language plpgsql set search_path = ''
as $$
declare v_report jsonb;
begin
  if old.workflow_stage = 'desk2_review' and new.workflow_stage = 'admin_review' then
    v_report := coalesce(new.desk2_assessment,old.desk2_assessment);
    if v_report is not null and jsonb_typeof(v_report) = 'object' and v_report ? '_draft_saved_at' then
      new.desk2_assessment := (v_report - '_draft_saved_at' - '_draft_saved_by')
        || jsonb_build_object('_submitted_at',clock_timestamp());
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists mark_desk2_assessment_submitted on public.loan_applications;
create trigger mark_desk2_assessment_submitted
  before update of workflow_stage on public.loan_applications
  for each row execute function public.mark_desk2_assessment_submitted();
revoke all on function public.mark_desk2_assessment_submitted() from public,anon,authenticated;

notify pgrst,'reload schema';
commit;
