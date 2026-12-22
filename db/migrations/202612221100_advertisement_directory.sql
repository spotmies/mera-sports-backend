-- Local sports directory (client deck, slide 13): two more fields on a directory profile.
--   area          the locality shown on the profile and used by the "Filter by area" list
--   description   one short line about the business
-- (the service is the existing "sport" column). Adds columns only; safe to run twice.

alter table public.advertisements
    add column if not exists area text,
    add column if not exists description text;

notify pgrst, 'reload schema';
