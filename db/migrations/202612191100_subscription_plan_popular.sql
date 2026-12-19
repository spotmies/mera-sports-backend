-- Lets the super admin mark one or more plans "Most popular" so the pricing
-- cards highlight them. Adds one column; no existing row changes. Safe to run twice.
-- migrate:skip-if: select exists (select 1 from information_schema.columns where table_schema='public' and table_name='subscription_plans' and column_name='is_popular') as ok

alter table public.subscription_plans add column if not exists is_popular boolean not null default false;

notify pgrst, 'reload schema';
