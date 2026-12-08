-- Optional consent and delivery audit for automatic missing-document WhatsApp follow-up.
alter table public.loan_applications
  add column if not exists whatsapp_document_updates_consent boolean not null default false,
  add column if not exists whatsapp_document_updates_consented_at timestamptz,
  add column if not exists whatsapp_document_followup_status text not null default 'not_sent',
  add column if not exists whatsapp_document_followup_sent_at timestamptz,
  add column if not exists whatsapp_document_followup_message_id text,
  add column if not exists whatsapp_document_followup_error text;

alter table public.loan_applications drop constraint if exists loan_applications_whatsapp_document_followup_status_check;
alter table public.loan_applications add constraint loan_applications_whatsapp_document_followup_status_check
  check (whatsapp_document_followup_status in ('not_sent','sending','sent','failed'));

create or replace function public.set_whatsapp_document_consent_timestamp()
returns trigger language plpgsql set search_path = ''
as $$
begin
  if tg_op = 'INSERT' and new.whatsapp_document_updates_consent then
    new.whatsapp_document_updates_consented_at := now();
  elsif tg_op = 'UPDATE' and old.whatsapp_document_updates_consent is distinct from new.whatsapp_document_updates_consent then
    new.whatsapp_document_updates_consented_at := case when new.whatsapp_document_updates_consent then now() else null end;
  end if;
  return new;
end;
$$;

drop trigger if exists loan_applications_whatsapp_consent_timestamp on public.loan_applications;
create trigger loan_applications_whatsapp_consent_timestamp
before insert or update of whatsapp_document_updates_consent on public.loan_applications
for each row execute function public.set_whatsapp_document_consent_timestamp();

grant insert (whatsapp_document_updates_consent) on public.loan_applications to anon, authenticated;
notify pgrst, 'reload schema';
