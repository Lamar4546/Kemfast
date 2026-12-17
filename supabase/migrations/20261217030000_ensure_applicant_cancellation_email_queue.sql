-- Ensure the applicant email queue accepts applicant-requested cancellations.
-- Idempotent: preserves all existing email events and queue records.
begin;

create table if not exists public.application_email_events (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null references public.loan_applications(id) on delete cascade,
  event_type text not null,
  incomplete_cycle_id uuid,
  email_status text not null default 'pending' check (email_status in ('pending','sending','sent','failed','skipped')),
  recipient_email text,
  provider_message_id text,
  last_error text,
  attempt_count integer not null default 0,
  created_at timestamptz not null default now(),
  sent_at timestamptz
);

alter table public.application_email_events
  drop constraint if exists application_email_events_event_type_check;
alter table public.application_email_events
  add constraint application_email_events_event_type_check
  check (event_type in ('processing_started','fraud_cancelled','incomplete_reminder_1','incomplete_reminder_2','incomplete_reminder_3','incomplete_cancelled','applicant_cancelled'));

create unique index if not exists application_email_events_status_once_idx
  on public.application_email_events(application_id,event_type) where incomplete_cycle_id is null;
create unique index if not exists application_email_events_incomplete_cycle_idx
  on public.application_email_events(application_id,event_type,incomplete_cycle_id) where incomplete_cycle_id is not null;
create index if not exists application_email_events_pending_idx
  on public.application_email_events(email_status,created_at) where email_status in ('pending','failed');

alter table public.application_email_events enable row level security;
revoke all on public.application_email_events from public,anon,authenticated;
grant select,insert,update on public.application_email_events to service_role;

commit;
