-- Store the Desk 1 client-relations verification report alongside its application.
-- Additive only: existing application rows and applicant data are preserved.
begin;

alter table public.loan_applications
  add column if not exists desk1_verification_report jsonb;

create or replace function public.save_desk1_verification_draft(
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
  if v_role is null or v_role not in ('admin','desk1') then
    raise exception 'Only Desk 1 or Admin can save this verification report.' using errcode = '42501';
  end if;
  if p_report is null or jsonb_typeof(p_report) <> 'object' then
    raise exception 'Verification report must be an object.' using errcode = '22023';
  end if;
  if pg_column_size(p_report) > 32000 then
    raise exception 'Verification report is too large.' using errcode = '22023';
  end if;

  select workflow_stage,current_desk,assigned_to
    into v_stage,v_current_desk,v_owner
    from public.loan_applications
    where id = p_application_id and deleted_at is null
    for update;
  if not found then raise exception 'Application not found or archived.' using errcode = 'P0002'; end if;
  if coalesce(v_stage,'desk1_intake') <> 'desk1_intake' or v_current_desk <> 'desk1' then
    raise exception 'This application is not assigned to Desk 1 intake.' using errcode = '22023';
  end if;
  if v_role = 'desk1' and v_owner is not null and v_owner is distinct from auth.uid() then
    raise exception 'This application belongs to another Desk 1 employee.' using errcode = '42501';
  end if;

  v_report := p_report - '_draft_saved_at' - '_draft_saved_by' - '_submitted_at';
  update public.loan_applications
    set desk1_verification_report = coalesce(desk1_verification_report,'{}'::jsonb)
      || v_report
      || jsonb_build_object('_draft_saved_at',clock_timestamp(),'_draft_saved_by',auth.uid())
    where id = p_application_id;
end;
$$;

revoke all on function public.save_desk1_verification_draft(uuid,jsonb) from public,anon;
grant execute on function public.save_desk1_verification_draft(uuid,jsonb) to authenticated;

-- Preserve the report content and stamp it when Desk 1 hands the application over.
create or replace function public.mark_desk1_verification_submitted()
returns trigger language plpgsql set search_path = ''
as $$
declare v_report jsonb;
begin
  if coalesce(old.workflow_stage,'desk1_intake') = 'desk1_intake' and new.workflow_stage = 'desk2_review' then
    v_report := coalesce(new.desk1_verification_report,old.desk1_verification_report);
    if v_report is not null and jsonb_typeof(v_report) = 'object' and v_report ? '_draft_saved_at' then
      new.desk1_verification_report := (v_report - '_draft_saved_at' - '_draft_saved_by')
        || jsonb_build_object('_submitted_at',clock_timestamp());
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists mark_desk1_verification_submitted on public.loan_applications;
create trigger mark_desk1_verification_submitted
  before update of workflow_stage on public.loan_applications
  for each row execute function public.mark_desk1_verification_submitted();
revoke all on function public.mark_desk1_verification_submitted() from public,anon,authenticated;

notify pgrst,'reload schema';
commit;
