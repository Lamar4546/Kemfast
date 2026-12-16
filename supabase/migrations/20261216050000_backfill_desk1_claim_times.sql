-- Correct legacy Desk 1 claim timestamps from the claim activity trail.
-- This only updates the timestamp column for currently assigned Desk 1 rows.
begin;

with latest_claims as (
  select distinct on (application_id, actor_id)
    application_id, actor_id, created_at
  from public.application_activity
  where action like 'Claimed application as %'
  order by application_id, actor_id, created_at desc
)
update public.loan_applications as application
set desk1_claimed_at = claim.created_at
from latest_claims as claim
where application.id = claim.application_id
  and application.assigned_to = claim.actor_id
  and coalesce(application.current_desk, application.assigned_desk, 'desk1') = 'desk1'
  and application.assigned_to is not null
  and application.deleted_at is null;

commit;
