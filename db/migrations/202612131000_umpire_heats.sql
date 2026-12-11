-- Umpire scoring for heats. Heats themselves stay inside leagues.rules.heats;
-- this table only says which umpire times which heat, and keeps the typed
-- times until they are submitted. No existing table changes. Safe to run twice.
create table if not exists public.heat_umpires (
    event_id     bigint not null,
    category_key text not null,      -- leagues.category_id: "<id>" or "<id>_HR2"
    heat_id      text not null,
    umpire_id    uuid not null references public.umpires(id) on delete cascade,
    court        text,
    draft        jsonb,
    submitted_at timestamptz,
    updated_at   timestamptz not null default now(),
    primary key (event_id, category_key, heat_id)
);
create index if not exists idx_heat_umpires_umpire on public.heat_umpires (umpire_id);

notify pgrst, 'reload schema';
