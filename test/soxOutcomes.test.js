import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { resolveOutcome, summarizeOutcomes, updateSignalOutcomes } from '../server/soxOutcomes.js';
import { readSoxRadarState } from '../server/soxScanner.js';
import { zonedTimeToUtc } from '../src/utils/soxSession.js';

const MIN = 60_000;
const DAY = '2026-12-03';
const ET = (h, m, day = DAY) => zonedTimeToUtc(day, h * 60 + m);
const signal = (overrides = {}) => ({ id: 's', ticker: 'SOXL', trading_date: DAY, created_at: new Date(ET(10, 5) + 20_000).toISOString(),
  entry: '100', stop_loss: '97', tp1: '104.5', data: { plan: { entry: 100 } }, ...overrides });
const bar = (t, o, h, l, c) => ({ t, o, h, l, c, v: 100 });
const flat = (fromMs, toMs, price = 100) => { const out = []; for (let t = fromMs; t < toMs; t += MIN) out.push(bar(t, price, price + 0.1, price - 0.1, price)); return out; };

test('sonuç: TP1, stop, boşluklu stop ve aynı mumda ikisi', () => {
  const now = ET(10, 30);
  const at = ET(10, 10);
  assert.deepEqual(resolveOutcome(signal(), [bar(at, 100, 105, 99, 104)], now), { status: 'tp1', exitPrice: 104.5, exitAt: new Date(at + MIN).toISOString(), returnPct: 4.5 });
  assert.equal(resolveOutcome(signal(), [bar(at, 100, 101, 96, 98)], now).returnPct, -3);
  assert.equal(resolveOutcome(signal(), [bar(at, 95, 96, 94, 95)], now).returnPct, -5);
  assert.equal(resolveOutcome(signal(), [bar(at, 100, 105, 96, 100)], now).status, 'stop');
  // Önce gelen kazanır.
  assert.equal(resolveOutcome(signal(), [bar(at, 100, 105, 99, 104), bar(at + MIN, 104, 104, 90, 91)], now).status, 'tp1');
});

test('sonuç: sinyalden önce başlayan ve henüz kapanmamış mumlar sayılmaz', () => {
  assert.equal(resolveOutcome(signal(), [bar(ET(10, 5), 100, 110, 90, 100)], ET(10, 30)), null);
  assert.equal(resolveOutcome(signal(), [bar(ET(10, 10), 100, 110, 99, 100)], ET(10, 10) + 30_000), null);
});

test('sonuç: kapanışa 10 dk kala çıkış; erken kapanış günü; veri boşluğunda sonuç uydurulmaz', () => {
  const bars = flat(ET(10, 6), ET(15, 50), 101);
  assert.equal(resolveOutcome(signal(), bars, ET(15, 49)), null);
  const eod = resolveOutcome(signal(), [...bars, bar(ET(15, 52), 101, 200, 101, 200)], ET(16, 2));
  assert.deepEqual([eod.status, eod.returnPct, eod.exitAt], ['eod', 1, new Date(ET(15, 50)).toISOString()]);
  const early = '2026-12-24';
  const earlySignal = signal({ trading_date: early, created_at: new Date(ET(10, 5, early)).toISOString() });
  assert.equal(resolveOutcome(earlySignal, flat(ET(10, 6, early), ET(13, 0, early)), ET(13, 1, early)).exitAt, new Date(ET(12, 50, early)).toISOString());
  assert.deepEqual(resolveOutcome(signal(), flat(ET(10, 6), ET(12, 0)), ET(16, 2)), { status: 'no_data' });
  assert.deepEqual(resolveOutcome(signal(), [], ET(16, 2)), { status: 'no_data' });
});

test('özet: maliyet düşülür, takipteki ve verisiz sinyaller orana girmez', () => {
  const summary = summarizeOutcomes([{ status: 'tp1', return_pct: '4.5' }, { status: 'stop', return_pct: '-3' }, { status: 'eod', return_pct: '0.05' }, { status: 'no_data', return_pct: null }, { status: null, return_pct: null }]);
  assert.deepEqual([summary.resolved, summary.wins, summary.winRatePct, summary.averageNetPct, summary.noData, summary.open], [3, 1, 33, 0.42, 1, 1]);
  assert.equal(summarizeOutcomes([]).winRatePct, null);
});

function world(rows, bars) {
  const updates = [];
  const requests = [];
  const sb = { from: () => ({
    select() { return this; }, is() { return this; }, order() { return this; }, limit: async () => ({ data: rows, error: null }),
    update: (row) => ({ eq: async (_column, id) => { updates.push({ id, row }); return { error: null }; } }),
  }) };
  const fetchImpl = async (url) => { requests.push(new URL(url)); return { ok: true, json: async () => ({ bars: { SOXL: bars.map((item) => ({ ...item, t: new Date(item.t).toISOString() })) } }) }; };
  return { sb, fetchImpl, updates, requests, env: { APCA_API_KEY_ID: 'k', APCA_API_SECRET_KEY: 's' } };
}

test('takip: sonucu mevcut data alanını koruyarak yazar; açık sinyal yoksa ya da çok yeniyse istek atmaz', async () => {
  const w = world([signal()], [bar(ET(10, 10), 100, 105, 99, 104)]);
  assert.deepEqual(await updateSignalOutcomes(w.sb, { ...w, now: ET(10, 30) }), [{ id: 's', status: 'tp1' }]);
  assert.equal(w.updates[0].row.data.plan.entry, 100);
  assert.equal(w.updates[0].row.data.outcome.status, 'tp1');
  assert.equal(w.requests[0].searchParams.get('timeframe'), '1Min');

  for (const rows of [[], [signal()]]) {
    const idle = world(rows, []);
    assert.deepEqual(await updateSignalOutcomes(idle.sb, { ...idle, now: ET(10, 5) + 25_000 }), []);
    assert.equal(idle.requests.length, 0);
  }
  const open = world([signal()], flat(ET(10, 6), ET(10, 30)));
  assert.deepEqual(await updateSignalOutcomes(open.sb, { ...open, now: ET(10, 30) }), []);
  assert.equal(open.updates.length, 0);
});

test('takip: cron kaçırılan eski günün sinyali sonradan tamamlanır', async () => {
  const w = world([signal()], flat(ET(10, 6), ET(15, 50), 99));
  const later = ET(10, 0, '2026-12-21');
  assert.deepEqual(await updateSignalOutcomes(w.sb, { ...w, now: later }), [{ id: 's', status: 'eod' }]);
  assert.equal(w.requests[0].searchParams.get('end'), new Date(ET(15, 50)).toISOString());
});

test('SQL: data->outcome boş/dolu ayrımı gerçek tabloda çalışır, güncelleme yetkisi service_role ile var', async () => {
  const db = new PGlite();
  try {
    await db.exec('create role anon; create role authenticated; create role service_role bypassrls; create schema auth; create table auth.users(id uuid primary key);');
    await db.exec(await readFile(new URL('../supabase/automation-schema.sql', import.meta.url), 'utf8'));
    await db.exec(await readFile(new URL('../supabase/migrations/20261204_sox_radar.sql', import.meta.url), 'utf8'));
    await db.exec(`insert into sox_signals(id,trading_date,direction,ticker,score,phase,entry,entry_low,entry_high,stop_loss,stop_pct,tp1,tp2,reason,data)
      select x,'2026-12-03','bull','SOXL',80,'p',1,1,1,1,1,1,1,'r','{"plan":{}}' from unnest(array['a','b']) x; set role service_role;
      update sox_signals set data='{"plan":{},"outcome":{"status":"tp1","returnPct":4.5}}' where id='a';`);
    assert.deepEqual((await db.query("select id from sox_signals where data->'outcome' is null")).rows, [{ id: 'b' }]);
    assert.deepEqual((await db.query("select data->'outcome'->>'status' s, data->'outcome'->>'returnPct' r from sox_signals where id='a'")).rows, [{ s: 'tp1', r: '4.5' }]);
  } finally { await db.close(); }
});

test('durum API verisi: performans özeti döner', async () => {
  const rows = { sox_session_state: [], sox_signals: [{ status: 'tp1', return_pct: '4.5' }] };
  const sb = { from: (name) => ({ select() { return this; }, order() { return this; }, eq() { return this; }, limit: async () => ({ data: rows[name] ?? [], error: null }), maybeSingle: async () => ({ data: null, error: null }) }) };
  const state = await readSoxRadarState(sb, { now: ET(10, 30), env: {} });
  assert.equal(state.performance.resolved, 1);
  assert.equal(state.performance.averageNetPct, 4.4);
});
