-- ONE-TIME MAINTENANCE: permanently removes news older than 30 days.
-- Other tables are not modified. Run after 20261205_news_retention.sql.
-- Retain recent news, then reclaim the large archive and indexes immediately.
-- One transaction + table lock prevents concurrent inserts from being lost.
-- Failure rolls back the entire operation; TRUNCATE has no CASCADE.
-- The news table is briefly locked; lock contention fails after five seconds.
begin;
set local lock_timeout = '5s';
lock table public.news in access exclusive mode;

create temporary table portfoyai_recent_news on commit drop as
  select * from public.news
  where coalesce(published_at, created_at) >= now() - interval '30 days';

truncate table public.news;
insert into public.news select * from pg_temp.portfoyai_recent_news;
commit;

select count(*) as kalan_haber,
  pg_size_pretty(pg_total_relation_size('public.news')) as haber_tablosu_boyutu,
  pg_size_pretty(pg_database_size(current_database())) as veritabani_boyutu
from public.news;
