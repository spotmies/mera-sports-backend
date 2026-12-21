-- Website branding (client deck, slides 3-6): more fields on each ad.
--   brand_name        the sponsor's name, shown as "Sponsored by <brand>"
--   sport             sport (or short role, e.g. "Equipment partner") shown under a logo
--   cta_text          text of the link/button, e.g. "Read the racquet guide"
--   mobile_image_url  optional smaller picture for phones (falls back to image_url)
--   starts_on/ends_on optional dates; outside them the ad is not shown to players
-- Adds columns only; no existing row changes. Safe to run twice.

alter table public.advertisements
    add column if not exists brand_name text,
    add column if not exists sport text,
    add column if not exists cta_text text,
    add column if not exists mobile_image_url text,
    add column if not exists starts_on date,
    add column if not exists ends_on date;

notify pgrst, 'reload schema';
