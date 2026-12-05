import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const migration = (await readFile(new URL('../supabase/migrations/20261205_news_retention.sql', import.meta.url), 'utf8'))
  .replace(/^create extension if not exists pg_cron;$/m, '');
const cleanup = await readFile(new URL('../supabase/news-retention-initial-cleanup.sql', import.meta.url), 'utf8');

async function database() {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated;
    create table public.news(id text primary key, symbol text not null, title text not null,
      title_tr text, published_at timestamptz, created_at timestamptz not null default now());
    create table public.portfolios(id text primary key, data jsonb);
    insert into public.portfolios values ('owner', '{"stocks":["AAPL"]}');
    create schema cron;
    create table cron.job(jobid bigserial primary key,jobname text unique,schedule text,command text,active boolean default true);
    create table cron.job_run_details(jobid bigint,end_time timestamptz);
    create function cron.schedule(job_name text, job_schedule text, job_command text)
      returns bigint language sql as $$
        insert into cron.job(jobname,schedule,command) values(job_name,job_schedule,job_command)
        on conflict(jobname) do update set schedule=excluded.schedule,command=excluded.command
        returning jobid;
      $$;
  `);
  return db;
}

test('weekly SQL setup is idempotent, blocks expired inserts and removes only expired news', async () => {
  const db = await database();
  try {
    await db.exec("insert into news(id,symbol,title,published_at) values('backlog','AAPL','Old',now()-interval '31 days')");
    await db.exec(migration);
    await db.exec(migration);
    assert.equal((await db.query('select count(*)::int as n from news')).rows[0].n, 1); // Setup is not initial cleanup.
    const jobs = (await db.query('select * from cron.job')).rows;
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].schedule, '0 1 * * 0');
    assert.equal(jobs[0].active, true);
    await db.exec(`begin;
      insert into news(id,symbol,title,published_at,created_at) values
        ('boundary','AAPL','At boundary',now()-interval '30 days',now()),
        ('analysis-window','AAPL','21-day catalyst',now()-interval '21 days',now()),
        ('fresh','AAPL','Fresh',now()-interval '1 day',now()),
        ('late-old-feed','AAPL','Old RSS',now()-interval '31 days',now()),
        ('undated-recent','AAPL','Undated',null,now()),
        ('undated-old','AAPL','Old undated',null,now()-interval '31 days');
    `);
    await db.exec(jobs[0].command);
    assert.deepEqual((await db.query('select id from news order by id')).rows.map((row) => row.id), ['analysis-window', 'boundary', 'fresh', 'undated-recent']);
    assert.equal((await db.query('select data from portfolios')).rows[0].data.stocks[0], 'AAPL');
    await db.exec('commit;');
  } finally { await db.close(); }
});

test('initial SQL cleanup retains recent complete rows, removes expired undated news and preserves other tables', async () => {
  const db = await database();
  try {
    await db.exec(`insert into news(id,symbol,title,title_tr,published_at,created_at) values
      ('old','AAPL','Old','Eski',now()-interval '31 days',now()),
      ('fresh','MSFT','Fresh','Yeni',now()-interval '1 day',now()-interval '2 days'),
      ('analysis-window','MSFT','21-day catalyst','Analiz haberi',now()-interval '21 days',now()-interval '21 days'),
      ('undated-recent','MSFT','Undated',null,null,now()-interval '1 day'),
      ('undated-old','MSFT','Old undated',null,null,now()-interval '31 days');`);
    const before = (await db.query("select * from news where id in ('fresh','analysis-window','undated-recent') order by id")).rows;
    await db.exec(migration);
    await db.exec(cleanup);
    assert.deepEqual((await db.query('select * from news order by id')).rows, before);
    assert.equal((await db.query('select count(*)::int as n from portfolios')).rows[0].n, 1);
    await db.exec(cleanup); // Safe to rerun; does not erase recent rows.
    assert.deepEqual((await db.query('select * from news order by id')).rows, before);
  } finally { await db.close(); }
});

test('failure restoring recent news rolls back the initial truncation and all archive changes', async () => {
  const db = await database();
  try {
    await db.exec(`insert into news(id,symbol,title,published_at) values
      ('old','AAPL','Old',now()-interval '31 days'),
      ('keep','MSFT','Blocked',now());
      alter table news add constraint simulate_restore_failure check(title <> 'Blocked') not valid;`);
    await assert.rejects(db.exec(cleanup), /simulate_restore_failure/);
    await db.exec('rollback;');
    assert.deepEqual((await db.query('select id from news order by id')).rows.map((row) => row.id), ['keep', 'old']);
  } finally { await db.close(); }
});
