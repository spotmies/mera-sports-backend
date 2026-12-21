-- Order of ads inside one slot (admin can move an ad up or down).
-- Lower number = shown first; ads with the same number keep the old order
-- (newest first), so nothing changes until the admin reorders a slot.
-- Adds one column; no existing row changes. Safe to run twice.

alter table public.advertisements
    add column if not exists sort_order integer not null default 0;

notify pgrst, 'reload schema';
