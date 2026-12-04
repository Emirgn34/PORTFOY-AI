import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import {
  getSessionPhase, PHASES, zonedTimeToUtc, etMinuteToTsi, tradingDayInfo, previousTradingDay,
} from '../src/utils/soxSession.js';
import { relativeVolume, sessionVwap, wilderAtr, wilderRsi } from '../server/soxIndicators.js';
import { buildTradePlan, evaluateMarket, replaySession, MAX_STOP_PCT } from '../server/soxSignals.js';
import { filterHighImpactUsd, loadMacroCalendar, macroRefreshDue } from '../server/soxMacro.js';
import { createSoxHandler } from '../server/soxApi.js';
import { buildSignalRecords, runSoxScan } from '../server/soxScanner.js';
import { bullishScenario, quotesFromBars } from './soxFixtures.js';

const ET = (ymd, h, m) => zonedTimeToUtc(ymd, h * 60 + m);
const SECRET = 's'.repeat(40);
function response() {
  return { statusCode: 200, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; }, json(v) { this.body = v; return this; } };
}

test('seans: DST güvenli — 09:30 ET kışın 17:30, yazın 16:30 TSİ; evreler doğru', () => {
  assert.equal(etMinuteToTsi('2026-12-03', 570), '17:30');
  assert.equal(etMinuteToTsi('2026-07-15', 570), '16:30');
  assert.equal(new Date(ET('2026-07-15', 9, 30)).toISOString(), '2026-07-15T13:30:00.000Z');
  assert.equal(new Date(ET('2026-12-03', 9, 30)).toISOString(), '2026-12-03T14:30:00.000Z');
  // DST geçiş haftası (8 Mart 2026): ABD yaz saatine geçti, Türkiye geçmez.
  assert.equal(etMinuteToTsi('2026-03-09', 570), '16:30');
  assert.equal(etMinuteToTsi('2026-03-06', 570), '17:30');

  const phase = (h, m, ymd = '2026-12-03') => getSessionPhase(ET(ymd, h, m)).phase;
  assert.equal(phase(8, 15), PHASES.PRE_MARKET_BRIEF);
  assert.equal(getSessionPhase(ET('2026-12-03', 9, 20)).briefSlot, '0915');
  assert.equal(phase(8, 45), PHASES.PRE_MARKET);
  assert.equal(phase(9, 30), PHASES.ORB_RECORDING);
  assert.equal(phase(9, 44), PHASES.ORB_RECORDING);
  assert.equal(phase(9, 45), PHASES.PRIME_HUNTING);
  assert.equal(phase(11, 30), PHASES.MIDDAY_CHOP);
  assert.equal(phase(14, 30), PHASES.PRIME_HUNTING);
  assert.equal(phase(15, 45), PHASES.CLOSING_GUARD);
  assert.equal(phase(15, 50), PHASES.EOD_EXIT_ALERT);
  assert.equal(phase(16, 1), PHASES.AFTER_HOURS);
  assert.equal(getSessionPhase(ET('2026-12-03', 12, 0)).rule.minScore, 90);
  assert.equal(getSessionPhase(ET('2026-12-03', 10, 0)).rule.minScore, 75);
  assert.equal(getSessionPhase(ET('2026-12-03', 9, 35)).canSignal, false);
});

test('seans: tatil, hafta sonu ve erken kapanış yerel takvimle (ağsız) çözülür', () => {
  assert.equal(getSessionPhase(ET('2026-12-25', 10, 0)).phase, PHASES.CLOSED);
  assert.equal(getSessionPhase(ET('2026-12-05', 10, 0)).scannerActive, false); // Cumartesi
  assert.equal(tradingDayInfo('2026-11-27').closeMinute, 13 * 60);
  assert.equal(getSessionPhase(ET('2026-11-27', 12, 50)).phase, PHASES.EOD_EXIT_ALERT);
  assert.equal(getSessionPhase(ET('2026-11-27', 12, 0)).phase, PHASES.PRIME_HUNTING);
  assert.equal(previousTradingDay('2026-12-28'), '2026-12-24');
  assert.equal(getSessionPhase(ET('2026-12-03', 8, 0)).scannerActive, false);
  assert.equal(getSessionPhase(ET('2026-12-03', 16, 5)).scannerActive, true);
  assert.equal(getSessionPhase(ET('2026-12-03', 16, 6)).scannerActive, false);
});

test('seans: makro veri ±15 dk sinyal üretimini kilitler', () => {
  const macroEvents = [{ title: 'FOMC Statement', time: new Date(ET('2026-12-09', 14, 0)).toISOString() }];
  const at = (h, m) => getSessionPhase(ET('2026-12-09', h, m), { macroEvents });
  assert.equal(at(13, 44).phase, PHASES.MIDDAY_CHOP);
  assert.equal(at(13, 45).phase, PHASES.MACRO_LOCKOUT);
  assert.equal(at(13, 45).canSignal, false);
  assert.equal(at(14, 15).phase, PHASES.MACRO_LOCKOUT);
  assert.equal(at(14, 16).canSignal, true);
});

test('indikatörler: Wilder RSI StockCharts referansıyla birebir; VWAP, ATR ve RVOL doğru', () => {
  // StockCharts "RSI" eğitim tablosu (Wilder'ın SMA tohumlu yumuşatması = TradingView ta.rsi).
  const closes = [44.3389, 44.0902, 44.1497, 43.6124, 44.3278, 44.8264, 45.0955, 45.4245, 45.8433, 46.0826, 45.8931, 46.0328, 45.6140, 46.2820, 46.2820];
  assert.equal(wilderRsi(closes).toFixed(2), '70.53');
  const next = [46.0028, 46.0328, 46.4116, 46.2222, 45.6439];
  const expected = ['66.32', '66.55', '69.41', '66.36', '57.97'];
  next.forEach((close, index) => assert.equal(wilderRsi([...closes, ...next.slice(0, index + 1)]).toFixed(2), expected[index]));
  assert.equal(wilderRsi(closes.slice(0, 14)), null);
  assert.equal(wilderRsi([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]), 100);

  assert.equal(sessionVwap([{ h: 11, l: 9, c: 10, v: 100 }, { h: 21, l: 19, c: 20, v: 300 }]), 17.5);
  assert.equal(sessionVwap([]), null);
  const bars = Array.from({ length: 20 }, (_, i) => ({ h: 101 + i, l: 99 + i, c: 100 + i }));
  assert.ok(Math.abs(wilderAtr(bars) - 2) < 1e-9);
  const volumes = [...Array(12).fill({ v: 100 }), { v: 250 }];
  assert.equal(relativeVolume(volumes), 2.5);
  assert.equal(relativeVolume(volumes.slice(1)), null);
});

test('işlem planı: stop SOXX geçersizliğinin 3x karşılığı, %3,5 tavanı ve 1,5R / 2,5R hedefler', () => {
  const plan = buildTradePlan('bull', { soxxPrice: 200, vwap: 199.5, atr: 1 }, 30);
  assert.equal(plan.ticker, 'SOXL');
  assert.equal(plan.entryLow, 29.94); assert.equal(plan.entryHigh, 30.06);
  // mesafe = 200 − (199,5 − 0,1) = 0,6 → %0,3 SOXX → %0,9 SOXL
  assert.equal(plan.stopPct, 0.9); assert.equal(plan.stop, 29.73);
  assert.ok(Math.abs(plan.tp1 - 30.405) <= 0.006); assert.ok(Math.abs(plan.tp2 - 30.675) <= 0.006);
  const wide = buildTradePlan('bear', { soxxPrice: 200, vwap: 210, atr: 5 }, 20);
  assert.equal(wide.ticker, 'SOXS');
  assert.equal(wide.stopPct, MAX_STOP_PCT);
  assert.equal(wide.capped, true);
  assert.ok(wide.stop < 20 && wide.tp1 > 20);
});

test('motor: boğa kırılımı kapanmış mumla SOXL sinyali üretir; anlık teyit, bayat fiyat, açık mum ve makro kilit engeller', () => {
  const tradingDate = '2026-12-03';
  const scenario = bullishScenario(tradingDate);
  const nowMs = ET(tradingDate, 10, 5) + 20_000;
  const result = evaluateMarket({ ...scenario, quotes: quotesFromBars(scenario.barsBySymbol, nowMs), nowMs, tradingDate });
  assert.equal(result.orb.final, true);
  assert.equal(result.candidate?.ticker, 'SOXL');
  assert.ok(result.candidate.score >= 75);
  assert.equal(result.candidate.plan.ticker, 'SOXL');
  assert.ok(result.candidate.plan.stopPct <= MAX_STOP_PCT);
  assert.match(result.candidate.reason, /açılış bandını .*x hacimle yukarı kırdı/);
  assert.equal(result.bear.score, 0);

  // Anlık fiyat bandın altına geri düştüyse kırılım teyit edilmez.
  const failed = evaluateMarket({ ...scenario, quotes: quotesFromBars(scenario.barsBySymbol, nowMs, { SOXX: { price: 200.5 } }), nowMs, tradingDate });
  assert.equal(failed.candidate, null);
  // Bayat fiyat (6 dk) sinyali engeller.
  const stale = evaluateMarket({ ...scenario, quotes: quotesFromBars(scenario.barsBySymbol, nowMs, { SOXX: { priceTime: nowMs - 6 * 60_000 } }), nowMs, tradingDate });
  assert.equal(stale.candidate, null);
  assert.ok(stale.warnings.some((text) => text.includes('SOXX anlık fiyatı')));
  // Henüz kapanmamış mum değerlendirmeye girmez (repaint yok).
  const early = evaluateMarket({ ...scenario, quotes: quotesFromBars(scenario.barsBySymbol, nowMs), nowMs: ET(tradingDate, 10, 4), tradingDate });
  assert.equal(early.candidate, null);
  // Makro kilit ön koşulu düşürür.
  const locked = evaluateMarket({ ...scenario, quotes: quotesFromBars(scenario.barsBySymbol, nowMs), nowMs, tradingDate,
    macroEvents: [{ title: 'CPI m/m', time: new Date(nowMs + 5 * 60_000).toISOString() }] });
  assert.equal(locked.phase, PHASES.MACRO_LOCKOUT);
  assert.equal(locked.candidate, null);
  assert.equal(locked.bull.score, 0);
});

test('motor: aynalanmış (ayı) senaryo simetrik SOXS sinyali üretir', () => {
  const tradingDate = '2026-12-03';
  const scenario = bullishScenario(tradingDate);
  const mirror = (bars, k) => bars.map((bar) => ({ ...bar, o: k - bar.o, h: k - bar.l, l: k - bar.h, c: k - bar.c }));
  const bars = scenario.barsBySymbol;
  const barsBySymbol = { ...bars, SOXX: mirror(bars.SOXX, 400), QQQ: mirror(bars.QQQ, 1000), NVDA: mirror(bars.NVDA, 360), AVGO: mirror(bars.AVGO, 660) };
  const nowMs = ET(tradingDate, 10, 5) + 20_000;
  const result = evaluateMarket({ ...scenario, barsBySymbol, quotes: quotesFromBars(barsBySymbol, nowMs), nowMs, tradingDate });
  assert.equal(result.bull.score, 0);
  assert.equal(result.candidate?.ticker, 'SOXS');
  assert.equal(result.candidate.direction, 'bear');
  assert.match(result.candidate.reason, /aşağı kırdı/);
  assert.ok(result.candidate.plan.stop < result.candidate.plan.entry);
});

test('replay: gün mum mum oynatılır, aynı yönde 30 dk içinde ikinci sinyal çıkmaz', () => {
  const tradingDate = '2026-12-03';
  const scenario = bullishScenario(tradingDate);
  const replay = replaySession({ ...scenario, tradingDate });
  assert.equal(replay.signals.length, 1);
  assert.equal(replay.signals[0].ticker, 'SOXL');
  assert.equal(replay.signals[0].atTsi, '18:05');
});

test('makro: yalnız USD + High kayıtlar; 12 saat dolmadan kaynağa gidilmez', async () => {
  const raw = [
    { title: 'CPI m/m', country: 'USD', date: '2026-12-10T08:30:00-05:00', impact: 'High' },
    { title: 'Retail Sales', country: 'USD', date: '2026-12-10T08:30:00-05:00', impact: 'Medium' },
    { title: 'ECB', country: 'EUR', date: '2026-12-10T08:15:00-05:00', impact: 'High' },
  ];
  assert.deepEqual(filterHighImpactUsd(raw).map((event) => event.title), ['CPI m/m']);
  assert.equal(filterHighImpactUsd(raw)[0].time, '2026-12-10T13:30:00.000Z');
  const now = Date.parse('2026-12-04T15:00:00Z');
  assert.equal(macroRefreshDue({ lastAttemptAt: '2026-12-04T04:00:00Z' }, now), false);
  assert.equal(macroRefreshDue({ lastAttemptAt: '2026-12-04T02:59:00Z' }, now), true);

  let fetches = 0;
  let stored = { data: { events: [], fetchedAt: '2026-12-04T10:00:00Z', lastAttemptAt: '2026-12-04T10:00:00Z' } };
  const sb = { from: () => ({ select() { return this; }, eq() { return this; }, maybeSingle: async () => ({ data: stored }), upsert: async (row) => { stored = { data: row.data }; return { data: null }; } }) };
  const fetchImpl = async () => { fetches++; return { ok: true, json: async () => raw }; };
  await loadMacroCalendar(sb, { now, fetchImpl });
  assert.equal(fetches, 0);
  const later = await loadMacroCalendar(sb, { now: now + 12 * 3600_000, fetchImpl });
  assert.equal(fetches, 1); assert.equal(later.refreshed, true); assert.equal(later.events.length, 1);
  // Başarısız deneme de 12 saatlik beklemeyi başlatır.
  const failing = async () => { fetches++; throw new Error('blocked'); };
  await loadMacroCalendar(sb, { now: now + 25 * 3600_000, fetchImpl: failing });
  await loadMacroCalendar(sb, { now: now + 26 * 3600_000, fetchImpl: failing });
  assert.equal(fetches, 2);
});

test('cron API: yanlış secret 401 ve DB yok; piyasa kapalıysa ağ/DB olmadan market_closed; dryRun iletilir', async () => {
  let dbCalls = 0;
  const scans = [];
  const handler = (now) => createSoxHandler({
    env: { CRON_SECRET: SECRET }, clock: () => now,
    getDb: () => { dbCalls++; return {}; },
    scan: async (options) => { scans.push(options); return { status: 'ok' }; },
  });
  const call = async (now, headers, query = {}) => { const res = response(); await handler(now)({ method: 'GET', headers, query: { feature: 'sox', action: 'scan', ...query } }, res); return res; };

  assert.equal((await call(ET('2026-12-03', 10, 0), { authorization: 'Bearer wrong' })).statusCode, 401);
  assert.equal((await call(ET('2026-12-03', 10, 0), {})).statusCode, 401);
  assert.equal(dbCalls, 0);

  const started = performance.now();
  const closed = await call(ET('2026-12-05', 10, 0), { authorization: `Bearer ${SECRET}` });
  assert.ok(performance.now() - started < 50);
  assert.deepEqual(closed.body.status, 'market_closed');
  assert.equal(dbCalls, 0); assert.equal(scans.length, 0);

  await call(ET('2026-12-05', 10, 0), { authorization: `Bearer ${SECRET}` }, { dryRun: 'true', at: '2026-12-03T15:05:20Z' });
  assert.equal(scans.length, 1); assert.equal(scans[0].dryRun, true); assert.equal(scans[0].at, '2026-12-03T15:05:20Z');
  await call(ET('2026-12-03', 10, 0), { authorization: `Bearer ${SECRET}` });
  assert.equal(scans.length, 2); assert.equal(scans[1].dryRun, false);
});

test('cron API: ayrı SOX_CRON_SECRET varsa o geçerlidir, Kalkan sırrı kabul edilmez', async () => {
  const kalkan = 'k'.repeat(40);
  const handler = createSoxHandler({ env: { CRON_SECRET: kalkan, SOX_CRON_SECRET: SECRET }, clock: () => ET('2026-12-05', 10, 0), getDb: () => ({}) });
  const call = async (secret) => { const res = response(); await handler({ method: 'GET', headers: { authorization: `Bearer ${secret}` }, query: { action: 'scan' } }, res); return res.statusCode; };
  assert.equal(await call(SECRET), 200);
  assert.equal(await call(kalkan), 401);
});

test('durum API: oturum gerekir', async () => {
  const handler = createSoxHandler({ env: {}, getDb: () => ({ auth: { getUser: async () => ({ data: { user: null } }) } }), readState: async () => ({ ok: true }) });
  const res = response();
  await handler({ method: 'GET', headers: {}, query: { feature: 'sox', action: 'state' } }, res);
  assert.equal(res.statusCode, 401);
});

/** Alpaca + Supabase taklidi: tarayıcının tek turda yaptığı tüm çağrıları kaydeder. */
function fakeWorld(tradingDate, nowMs) {
  const scenario = bullishScenario(tradingDate);
  const quotes = quotesFromBars(scenario.barsBySymbol, nowMs);
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push(String(url));
    assert.ok(!String(url).includes('SECRET'));
    assert.equal(options.headers['APCA-API-KEY-ID'], 'key');
    const parsed = new URL(url);
    if (parsed.hostname === 'nfs.faireconomy.media') return { ok: true, json: async () => [] };
    if (parsed.pathname.endsWith('/clock')) return { ok: true, json: async () => ({ is_open: true }) };
    assert.equal(parsed.searchParams.get('feed'), 'iex');
    if (parsed.pathname.endsWith('/stocks/snapshots')) {
      return { ok: true, json: async () => Object.fromEntries(Object.entries(quotes).map(([symbol, q]) => [symbol, {
        latestTrade: { p: q.price, t: new Date(q.priceTime).toISOString() }, prevDailyBar: { c: q.prevClose } }])) };
    }
    const end = Date.parse(parsed.searchParams.get('end'));
    const symbols = parsed.searchParams.get('symbols').split(',');
    return { ok: true, json: async () => ({ bars: Object.fromEntries(symbols.map((symbol) => [symbol,
      (scenario.barsBySymbol[symbol] ?? []).filter((bar) => bar.t <= end).map((bar) => ({ ...bar, t: new Date(bar.t).toISOString() }))])) }) };
  };
  const rpcCalls = [];
  const upserts = [];
  let cooldownUntil = 0;
  const table = (name) => ({
    select() { return this; }, eq() { return this; }, order() { return this; }, limit() { return this; },
    maybeSingle: async () => ({ data: name === 'monitor_status' ? { data: { events: [], fetchedAt: new Date(nowMs).toISOString(), lastAttemptAt: new Date(nowMs).toISOString() } } : null }),
    upsert: (row) => { upserts.push({ name, row }); return Promise.resolve({ data: null, error: null }); },
  });
  const sb = {
    from: table,
    rpc: (name, args) => { rpcCalls.push({ name, args }); const ok = Date.now() >= cooldownUntil; if (ok) cooldownUntil = Date.now() + 30 * 60_000; return Promise.resolve({ data: ok, error: null }); },
  };
  return { sb, fetchImpl, requests, rpcCalls, upserts };
}

test('tarayıcı: tek turda toplu (batch) IEX istekleri, sinyal mevcut bildirim zincirine bağlanır, dryRun hiçbir şey yazmaz', async () => {
  const tradingDate = '2026-12-03';
  const nowMs = ET(tradingDate, 10, 5) + 20_000;
  const world = fakeWorld(tradingDate, nowMs);
  const delivered = [];
  const env = { APCA_API_KEY_ID: 'key', APCA_API_SECRET_KEY: 'secret' };
  const result = await runSoxScan({ sb: world.sb, env, now: nowMs, fetchImpl: world.fetchImpl, deliver: async (_sb, options) => { delivered.push(options); return { sent: 1 }; } });
  assert.equal(result.status, 'ok');
  assert.equal(result.candidate?.ticker, 'SOXL');
  const barRequests = world.requests.filter((url) => url.includes('/stocks/bars'));
  assert.equal(barRequests.length, 1, 'ORB sonrası tek toplu 5 dk mum isteği');
  assert.match(decodeURIComponent(barRequests[0]), /symbols=SOXX,QQQ,NVDA,AVGO,SOXL,SOXS/);
  assert.equal(world.requests.filter((url) => url.includes('/stocks/snapshots')).length, 1);
  const publish = world.rpcCalls.find((call) => call.name === 'sox_publish_signal');
  assert.ok(publish);
  assert.equal(publish.args.p_event.url, '/trade?tab=sox');
  assert.match(publish.args.p_event.title, /^SOXL AL · \d+\/100$/);
  assert.equal(publish.args.p_cooldown_minutes, 30);
  assert.deepEqual(delivered, [{ topics: ['sox'] }]);
  const state = world.upserts.find((item) => item.name === 'sox_session_state');
  assert.equal(state.row.orb_final, true);

  const dry = fakeWorld(tradingDate, nowMs);
  const dryResult = await runSoxScan({ sb: dry.sb, env, now: nowMs, dryRun: true, fetchImpl: dry.fetchImpl, deliver: async () => assert.fail('dryRun bildirim göndermemeli') });
  assert.equal(dry.rpcCalls.length, 0);
  assert.equal(dry.upserts.length, 0);
  assert.equal(dryResult.wouldPublish[0].title.startsWith('SOXL AL'), true);
  assert.equal(dryResult.replay.signals.length, 1);
});

test('bildirim gövdesi: plan önce gelir, 250 karakteri aşmaz, TSİ dostu', () => {
  const records = buildSignalRecords({
    direction: 'bear', ticker: 'SOXS', score: 82, phase: 'PRIME_HUNTING', barTime: ET('2026-12-03', 14, 40),
    plan: { entry: 20, entryLow: 19.96, entryHigh: 20.04, stop: 19.4, stopPct: 3, tp1: 20.9, tp2: 21.5 },
    reason: 'SOXX VWAP direncinden satış yedi (1,7x hacim) | QQQ VWAP altında.',
  }, '2026-12-03', Date.now());
  assert.equal(records.event.id, 'sox-2026-12-03-bear-1440');
  assert.match(records.event.body, /^Giriş 19,96–20,04 · Stop 19,40/);
  assert.ok(records.event.body.length <= 250);
});

test('SQL: bekleme süresi atomik; seans bildirimleri günde bir kez; sox konusu bildirime açılır', async () => {
  const db = new PGlite();
  try {
    await db.exec('create role anon; create role authenticated; create role service_role; create schema auth; create table auth.users(id uuid primary key);');
    await db.exec(await readFile(new URL('../supabase/automation-schema.sql', import.meta.url), 'utf8'));
    const migration = await readFile(new URL('../supabase/migrations/20261204_sox_radar.sql', import.meta.url), 'utf8');
    await db.exec(migration); await db.exec(migration); // idempotent
    const signal = (id, direction = 'bull') => JSON.stringify({ id, trading_date: '2026-12-03', direction, ticker: direction === 'bull' ? 'SOXL' : 'SOXS', score: 85,
      phase: 'PRIME_HUNTING', entry: 30, entry_low: 29.94, entry_high: 30.06, stop_loss: 29, stop_pct: 3.3, tp1: 31.5, tp2: 32.5, reason: 'test' });
    const event = (id) => JSON.stringify({ id, title: 'SOXL AL · 85/100', body: 'Giriş', url: '/trade?tab=sox', expires_at: new Date(Date.now() + 1200_000).toISOString() });
    const publish = async (id, direction) => (await db.query('select sox_publish_signal($1::jsonb,$2::jsonb,30) as ok', [signal(id, direction), event(id)])).rows[0].ok;
    assert.equal(await publish('a', 'bull'), true);
    assert.equal(await publish('b', 'bull'), false); // 30 dk bekleme
    assert.equal(await publish('c', 'bear'), true); // ters yön bağımsız
    await db.exec("update sox_session_state set last_bull_at=now()-interval '31 minutes'");
    assert.equal(await publish('d', 'bull'), true);
    const events = (await db.query("select id,topic from notification_events order by id")).rows;
    assert.deepEqual(events.map((row) => row.id), ['a', 'c', 'd']);
    assert.ok(events.every((row) => row.topic === 'sox'));
    const state = (await db.query('select last_signal_ticker from sox_session_state')).rows[0];
    assert.equal(state.last_signal_ticker, 'SOXL');

    const alert = async (kind, id) => (await db.query('select sox_publish_alert($1::date,$2,$3::jsonb) as ok', ['2026-12-03', kind, event(id)])).rows[0].ok;
    assert.equal(await alert('eod', 'eod-1'), true);
    assert.equal(await alert('eod', 'eod-2'), false);
    assert.equal(await alert('brief-0815', 'brief-1'), true);
    assert.equal(await alert('brief-0815', 'brief-2'), false);
    assert.equal(await alert('brief-0915', 'brief-3'), true);
    await assert.rejects(alert('spam', 'x'), /Geçersiz/);
    await db.exec('set role authenticated');
    await assert.rejects(publish('e', 'bull'), /permission denied/);
  } finally { await db.close(); }
});
