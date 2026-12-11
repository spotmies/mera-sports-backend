-- Umpire scoring, knockout (step 2).
-- matches: five new optional columns. Every existing row keeps NULL in all of
-- them, so existing matches behave exactly as before. No existing column changes.
--   umpire_id           the umpire who scores this match (event panel member)
--   court               optional court / table name the admin types
--   umpire_draft        the umpire's score while the match is being played
--                       (never the result: the result stays in score/winner)
--   umpire_draft_at     when that draft was last saved
--   umpire_submitted_at when the umpire pressed Submit final
-- A trigger clears the umpire marks when a finished match is reset.
-- match_score_log: who entered, submitted or corrected a result, and why.
-- Safe to run twice.

alter table public.matches add column if not exists umpire_id uuid references public.umpires(id) on delete set null;
alter table public.matches add column if not exists court text;
alter table public.matches add column if not exists umpire_draft jsonb;
alter table public.matches add column if not exists umpire_draft_at timestamptz;
alter table public.matches add column if not exists umpire_submitted_at timestamptz;
create index if not exists idx_matches_umpire on public.matches (umpire_id) where umpire_id is not null;

-- No foreign key to matches on purpose: the history stays when a draw is redone.
create table if not exists public.match_score_log (
    id          uuid primary key default gen_random_uuid(),
    match_id    uuid not null,
    event_id    text not null,
    action      text not null,      -- assign | unassign | umpire_submit | umpire_outcome | admin_correct
    by_role     text not null,      -- admin | superadmin | umpire
    by_id       uuid,
    by_name     text,
    before      jsonb,
    after       jsonb,
    reason      text,
    created_at  timestamptz not null default now()
);
create index if not exists idx_match_score_log_match on public.match_score_log (match_id, created_at);

-- A result that is reset (Delete Scores, undo, a redone round) is no longer the
-- umpire's: drop the "submitted" and draft marks, whichever screen reset it.
create or replace function public.clear_umpire_marks() returns trigger
language plpgsql as $$
begin
    if old.status = 'COMPLETED' and new.status is distinct from 'COMPLETED' then
        new.umpire_submitted_at := null;
        new.umpire_draft := null;
        new.umpire_draft_at := null;
    end if;
    return new;
end
$$;
drop trigger if exists matches_clear_umpire_marks on public.matches;
create trigger matches_clear_umpire_marks before update on public.matches
    for each row execute function public.clear_umpire_marks();

notify pgrst, 'reload schema';
