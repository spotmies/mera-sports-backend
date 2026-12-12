-- Schedule posts live in event_news next to News & Updates.
--   event_news.section  'news' (every existing row) = News & Updates, 'schedule' = the Schedule section
alter table public.event_news
    add column if not exists section text not null default 'news';
