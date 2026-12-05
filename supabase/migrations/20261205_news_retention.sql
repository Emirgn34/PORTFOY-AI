-- Keep a rolling 30-day news window (candidate analysis needs 21 days).
-- Weekly cleanup: Sunday 01:00 UTC,
-- 04:00 Europe/Istanbul. Applying this file does NOT clear the initial backlog.
-- Run supabase/news-retention-initial-cleanup.sql separately once for that.
begin;
create extension if not exists pg_cron;

create index if not exists news_retention_date_idx
  on public.news ((coalesce(published_at, created_at)));

-- Older RSS stories must not refill the archive immediately after cleanup.
create or replace function public.skip_expired_news_insert()
returns trigger language plpgsql set search_path = '' as $$
begin
  if coalesce(new.published_at, new.created_at, now()) < now() - interval '30 days' then
    return null;
  end if;
  return new;
end;
$$;
revoke all on function public.skip_expired_news_insert() from public, anon, authenticated;

drop trigger if exists skip_expired_news_insert on public.news;
create trigger skip_expired_news_insert
  before insert on public.news for each row
  execute function public.skip_expired_news_insert();

-- A stable name updates the existing job when setup is run again.
select cron.schedule('portfoyai-news-retention', '0 1 * * 0', $job$
  delete from public.news
    where coalesce(published_at, created_at) < now() - interval '30 days';
  delete from cron.job_run_details
    where jobid = (select jobid from cron.job where jobname = 'portfoyai-news-retention')
      and end_time < now() - interval '30 days';
$job$);
commit;

select jobname, schedule, active from cron.job
where jobname = 'portfoyai-news-retention';
