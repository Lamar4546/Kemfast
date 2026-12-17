-- Update only rejection-email delivery fields through a server-only RPC.
-- This avoids granting staff UPDATE access to the status-history audit table.
begin;

create or replace function public.update_rejection_email_delivery_server(
  p_application_id uuid,
  p_history_id bigint,
  p_status text,
  p_error text default null
)
returns boolean language plpgsql security definer set search_path = ''
as $$
declare
  v_updated integer;
begin
  if p_status not in ('sending','sent','failed') then
    raise exception 'Choose a valid rejection email delivery status.' using errcode = '22023';
  end if;

  if p_status = 'sending' then
    update public.application_status_history h
    set rejection_email_status = 'sending', rejection_email_error = null
    from public.loan_applications a
    where h.id = p_history_id
      and h.application_id = p_application_id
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
      and h.application_id = p_application_id
      and h.application_id = a.id
      and h.new_status = 'rejected'
      and h.rejection_email_status = 'sending'
      and a.status = 'rejected'
      and a.deleted_at is null;
  end if;

  get diagnostics v_updated = row_count;
  return v_updated > 0;
end;
$$;

revoke all on function public.update_rejection_email_delivery_server(uuid,bigint,text,text) from public,anon,authenticated;
grant execute on function public.update_rejection_email_delivery_server(uuid,bigint,text,text) to service_role;
notify pgrst,'reload schema';
commit;
