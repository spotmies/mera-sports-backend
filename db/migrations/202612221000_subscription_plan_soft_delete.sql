-- Lets the super admin delete a subscription plan without touching anyone who
-- already bought it: the plan row stays (hidden), so every admin_subscriptions
-- row keeps its plan link, name, price, dates and status.
-- Adds one column; no existing row changes. Safe to run twice.
-- migrate:skip-if: select exists (select 1 from information_schema.columns where table_schema='public' and table_name='subscription_plans' and column_name='deleted_at') as ok

alter table public.subscription_plans add column if not exists deleted_at timestamptz;

notify pgrst, 'reload schema';
