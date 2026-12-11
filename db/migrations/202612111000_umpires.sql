-- Umpires: accounts the admins create, and the events each umpire works.
-- Umpires live in their own table, not in public.users, so no player, family,
-- institute or admin query can ever pick one up. Adds two new tables; no
-- existing table or row changes. Safe to run twice.

create table if not exists public.umpires (
    id             uuid primary key default gen_random_uuid(),
    name           text not null,
    mobile         text not null,              -- 10 digits, as utils/phone.js stores it
    email          text,                       -- optional, lower case
    password       text,                       -- bcrypt hash; null = OTP sign-in only
    active         boolean not null default true,
    created_by     uuid,                       -- the admin who created the account
    created_at     timestamptz not null default now(),
    updated_at     timestamptz not null default now(),
    last_login     timestamptz,
    previous_login timestamptz
);
create unique index if not exists umpires_mobile_key on public.umpires (mobile);
create unique index if not exists umpires_email_key on public.umpires (lower(email)) where email is not null;

-- The umpires an event may use ("event panel"). Matches are assigned only to
-- umpires on the panel.
create table if not exists public.event_umpires (
    event_id   bigint not null references public.events(id) on delete cascade,
    umpire_id  uuid not null references public.umpires(id) on delete cascade,
    added_by   uuid,
    added_at   timestamptz not null default now(),
    primary key (event_id, umpire_id)
);
create index if not exists idx_event_umpires_umpire on public.event_umpires (umpire_id);

notify pgrst, 'reload schema';
