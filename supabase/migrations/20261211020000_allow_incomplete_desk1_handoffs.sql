-- The original document migration installed a trigger that rejected a Desk 1
-- to Desk 2 handoff whenever any required file was missing. Keep the trigger
-- hook for compatibility, but make it a pass-through. Incomplete status and
-- the missing-document checklist continue to show what is outstanding.
begin;

create or replace function public.guard_desk2_document_handoff()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  return new;
end;
$$;

notify pgrst,'reload schema';
commit;
