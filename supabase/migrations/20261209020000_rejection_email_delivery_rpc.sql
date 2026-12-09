-- Let an authenticated rejection reviewer update only the email-delivery state.
-- This avoids granting staff general UPDATE access to the audit history table.
create or replace function public.update_rejection_email_delivery(
  p_history_id bigint,
  p_status text,
  p_error text default null
)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  v_role text := public.kemlan_staff_role();
  v_updated integer;
begin
  if v_role is null or v_role not in ('admin','desk1') then
    raise exception 'Administrator or Desk 1 access is required to update rejection email delivery.' using errcode = '42501';
  end if;
  if p_status not in ('sending','sent','failed') then
    raise exception 'Choose a valid rejection email delivery status.' using errcode = '22023';
  end if;

  if p_status = 'sending' then
    update public.application_status_history h
    set rejection_email_status = 'sending', rejection_email_error = null
    from public.loan_applications a
    where h.id = p_history_id
      and h.application_id = a.id
      and h.new_status = 'rejected'
      and h.rejection_email_status in ('pending','failed')
      and a.status = 'rejected'
      and a.deleted_at is null;
  else
    update public.application_status_history h
    set rejection_email_status = p_status,
        rejection_email_sent_at = case when p_status = 'sent' then now() else h.rejection_email_sent_at end,
        rejection_email_error = case when p_status = 'failed' then left(nullif(trim(coalesce(p_error,'')),''),500) else null end
    from public.loan_applications a
    where h.id = p_history_id
      and h.application_id = a.id
      and h.new_status = 'rejected'
      and h.rejection_email_status = 'sending'
      and a.status = 'rejected'
      and a.deleted_at is null;
  end if;
  get diagnostics v_updated = row_count;
  if v_updated = 0 then
    raise exception 'No eligible rejected application email is awaiting this update.' using errcode = '22023';
  end if;
end;
$$;

revoke all on function public.update_rejection_email_delivery(bigint,text,text) from public, anon;
grant execute on function public.update_rejection_email_delivery(bigint,text,text) to authenticated;
notify pgrst, 'reload schema';
