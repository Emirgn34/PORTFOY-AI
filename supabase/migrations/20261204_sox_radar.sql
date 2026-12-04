-- SOXL / SOXS gün içi radarı.
-- Üretici: server/soxScanner.js (cron-job.org → /api/cron/sox-scanner, dakikada bir).
-- Bildirimler MEVCUT altyapıya bağlanır: notification_events (topic='sox')
-- → server/pushNotifications.js deliverNotifications → Web Push (public/sw.js).
-- Tekrar çalıştırılabilir (idempotent).
begin;

alter table public.notification_events drop constraint if exists notification_events_topic_check;
alter table public.notification_events add constraint notification_events_topic_check
  check(topic in ('catalyst','source-portfolios','hedge-radar','trade','pattern','sox'));

-- Günlük seans durumu: açılış bandı, tek seferlik bildirim bayrakları ve
-- yön başına 30 dk bekleme (cooldown) zaman damgaları.
create table if not exists public.sox_session_state (
  trading_date date primary key,
  orb_high numeric,
  orb_low numeric,
  orb_final boolean not null default false,
  premarket_sent text[] not null default '{}',
  eod_sent boolean not null default false,
  last_signal_ticker text check (last_signal_ticker in ('SOXL','SOXS')),
  last_signal_at timestamptz,
  last_bull_at timestamptz,
  last_bear_at timestamptz,
  last_snapshot jsonb,
  updated_at timestamptz not null default now()
);

-- Üretilen sinyallerin kalıcı geçmişi (arayüzdeki gün içi tablo).
create table if not exists public.sox_signals (
  id text primary key,
  trading_date date not null,
  direction text not null check (direction in ('bull','bear')),
  ticker text not null check (ticker in ('SOXL','SOXS')),
  score integer not null check (score between 0 and 100),
  phase text not null,
  entry numeric not null,
  entry_low numeric not null,
  entry_high numeric not null,
  stop_loss numeric not null,
  stop_pct numeric not null,
  tp1 numeric not null,
  tp2 numeric not null,
  reason text not null,
  data jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists sox_signals_recent on public.sox_signals(trading_date desc, created_at desc);

/*
 * Sinyali TEK işlemde yayımlar: bekleme süresi kontrolü + sinyal kaydı +
 * bildirim olayı. Satır kilidi sayesinde aynı dakikada çakışan iki cron
 * çağrısı aynı yönde ikinci bildirimi üretemez. Bekleme dolmamışsa false.
 */
create or replace function public.sox_publish_signal(p_signal jsonb, p_event jsonb, p_cooldown_minutes integer default 30)
returns boolean language plpgsql security definer set search_path=public as $$
declare
  v_date date := (p_signal->>'trading_date')::date;
  v_direction text := p_signal->>'direction';
  v_last timestamptz;
begin
  if v_direction not in ('bull','bear') then raise exception 'Geçersiz sinyal yönü.'; end if;
  insert into sox_session_state(trading_date) values(v_date) on conflict do nothing;
  select case when v_direction='bull' then last_bull_at else last_bear_at end into v_last
    from sox_session_state where trading_date=v_date for update;
  if v_last is not null and v_last > now() - make_interval(mins => p_cooldown_minutes) then return false; end if;
  if exists(select 1 from sox_signals where id=p_signal->>'id') then return false; end if;

  insert into sox_signals(id,trading_date,direction,ticker,score,phase,entry,entry_low,entry_high,stop_loss,stop_pct,tp1,tp2,reason,data)
  values(p_signal->>'id', v_date, v_direction, p_signal->>'ticker', (p_signal->>'score')::integer, p_signal->>'phase',
    (p_signal->>'entry')::numeric, (p_signal->>'entry_low')::numeric, (p_signal->>'entry_high')::numeric,
    (p_signal->>'stop_loss')::numeric, (p_signal->>'stop_pct')::numeric, (p_signal->>'tp1')::numeric,
    (p_signal->>'tp2')::numeric, p_signal->>'reason', coalesce(p_signal->'data','{}'::jsonb));

  insert into notification_events(id,topic,title,body,url,data,published_at,detected_at,expires_at)
  values(p_event->>'id','sox',p_event->>'title',p_event->>'body',p_event->>'url',coalesce(p_event->'data','{}'::jsonb),
    now(),now(),(p_event->>'expires_at')::timestamptz)
  on conflict (id) do nothing;

  update sox_session_state set
    last_signal_ticker=p_signal->>'ticker', last_signal_at=now(),
    last_bull_at=case when v_direction='bull' then now() else last_bull_at end,
    last_bear_at=case when v_direction='bear' then now() else last_bear_at end,
    updated_at=now()
  where trading_date=v_date;

  delete from notification_events where topic='sox' and expires_at < now()-interval '7 days';
  return true;
end $$;

/*
 * Tek seferlik seans bildirimleri: 'brief-0815', 'brief-0915', 'eod'.
 * Aynı gün için ikinci kez çağrılırsa false döner ve olay üretmez.
 */
create or replace function public.sox_publish_alert(p_trading_date date, p_kind text, p_event jsonb)
returns boolean language plpgsql security definer set search_path=public as $$
declare v_state sox_session_state;
begin
  if p_kind not in ('brief-0815','brief-0915','eod') then raise exception 'Geçersiz bildirim türü.'; end if;
  insert into sox_session_state(trading_date) values(p_trading_date) on conflict do nothing;
  select * into v_state from sox_session_state where trading_date=p_trading_date for update;
  if p_kind='eod' and v_state.eod_sent then return false; end if;
  if p_kind<>'eod' and p_kind = any(v_state.premarket_sent) then return false; end if;

  insert into notification_events(id,topic,title,body,url,data,published_at,detected_at,expires_at)
  values(p_event->>'id','sox',p_event->>'title',p_event->>'body',p_event->>'url',coalesce(p_event->'data','{}'::jsonb),
    now(),now(),(p_event->>'expires_at')::timestamptz)
  on conflict (id) do nothing;

  update sox_session_state set
    eod_sent = eod_sent or p_kind='eod',
    premarket_sent = case when p_kind<>'eod' then array_append(premarket_sent,p_kind) else premarket_sent end,
    updated_at=now()
  where trading_date=p_trading_date;
  return true;
end $$;

alter table public.sox_session_state enable row level security;
alter table public.sox_signals enable row level security;
revoke all on public.sox_session_state, public.sox_signals from anon, authenticated;
grant all on public.sox_session_state, public.sox_signals to service_role;
revoke all on function public.sox_publish_signal(jsonb,jsonb,integer), public.sox_publish_alert(date,text,jsonb) from public;
grant execute on function public.sox_publish_signal(jsonb,jsonb,integer), public.sox_publish_alert(date,text,jsonb) to service_role;

commit;
