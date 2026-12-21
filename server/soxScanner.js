/**
 * SOXL / SOXS gün içi tarayıcısı — cron turu orkestrasyonu.
 *
 * Dakikada bir çağrılır (cron-job.org). Her tur:
 *  1. Seans evresini yerel NYSE takvimiyle (ağsız) belirler.
 *  2. Durum satırı, makro takvim önbelleği ve Alpaca verisini PARALEL çeker
 *     (toplam bütçe 3,5 sn; her ağ isteğinin kendi zaman aşımı vardır).
 *  3. Saf motoru (soxSignals.js) çalıştırır, anlık görüntüyü yazar.
 *  4. Sinyal / hazırlık / kapanış bildirimlerini atomik SQL fonksiyonlarıyla
 *     MEVCUT notification_events tablosuna ekler ve mevcut Web Push
 *     teslimatını (deliverNotifications, topic='sox') tetikler.
 *  5. Önceki sinyallerin sonucunu (TP1 / stop / kapanış) işler (soxOutcomes.js).
 *
 * dryRun: hiçbir sinyal/durum yazmaz, bildirim göndermez; piyasa kapalıysa son
 * seansı mum mum yeniden oynatır ve "o gün ne gönderilirdi" listesini döndürür.
 */
import { checked } from './automationDb.js';
import { deliverNotifications } from './pushNotifications.js';
import { alpacaConfigured, fetchBars, fetchMarketClock, fetchSnapshots, SOX_SYMBOLS } from './soxMarketData.js';
import { loadMacroCalendar, upcomingMacroEvents } from './soxMacro.js';
import { COOLDOWN_MINUTES, evaluateMarket, replaySession } from './soxSignals.js';
import { rangeHighLow } from './soxIndicators.js';
import { summarizeOutcomes, updateSignalOutcomes } from './soxOutcomes.js';
import {
  getSessionPhase, MINUTE, PHASES, previousTradingDay, tradingDayInfo, zonedParts, zonedTimeToUtc, formatTsi, etMinuteToTsi,
} from '../src/utils/soxSession.js';

export const SCAN_BUDGET_MS = 3500;
/** Sonuç takibi sinyal yayınından SONRA, kendi süresiyle çalışır; sinyali geciktirmez. */
const OUTCOME_BUDGET_MS = 2500;
export const SIGNAL_TTL_MS = 20 * 60_000;
export const NOTIFICATION_URL = '/trade?tab=sox';

const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const fmt = (value, digits = 2) => (finite(value)
  ? value.toLocaleString('tr-TR', { minimumFractionDigits: digits, maximumFractionDigits: digits }) : '—');
const signedPct = (value) => (finite(value) ? `${value >= 0 ? '+' : '−'}%${fmt(Math.abs(value))}` : 'işlem yok');

export class SoxConfigError extends Error {}

function hhmmEt(ms) {
  const p = zonedParts(new Date(ms));
  return `${String(p.hour).padStart(2, '0')}${String(p.minute).padStart(2, '0')}`;
}

/** Sinyal bildirimi + kalıcı kayıt gövdesi. */
export function buildSignalRecords(candidate, tradingDate, nowMs) {
  const { plan } = candidate;
  const id = `sox-${tradingDate}-${candidate.direction}-${hhmmEt(candidate.barTime)}`;
  const body = `Giriş ${fmt(plan.entryLow)}–${fmt(plan.entryHigh)} · Stop ${fmt(plan.stop)} (−%${fmt(plan.stopPct)}) · `
    + `TP1 ${fmt(plan.tp1)} · TP2 ${fmt(plan.tp2)}. ${candidate.reason}`;
  return {
    signal: {
      id, trading_date: tradingDate, direction: candidate.direction, ticker: candidate.ticker, score: candidate.score,
      phase: candidate.phase, entry: plan.entry, entry_low: plan.entryLow, entry_high: plan.entryHigh,
      stop_loss: plan.stop, stop_pct: plan.stopPct, tp1: plan.tp1, tp2: plan.tp2, reason: candidate.reason,
      data: { plan, barTime: new Date(candidate.barTime).toISOString() },
    },
    event: {
      id, title: `${candidate.ticker} AL · ${candidate.score}/100`, body: body.slice(0, 250), url: NOTIFICATION_URL,
      expires_at: new Date(nowMs + SIGNAL_TTL_MS).toISOString(),
      data: { direction: candidate.direction, ticker: candidate.ticker, score: candidate.score },
    },
  };
}

/** Açılış öncesi hazırlık bildirimi (08:15 / 09:15 ET). */
export function buildBriefEvent({ tradingDate, slot, quotes, macroEvents, nowMs }) {
  const premarketStart = zonedTimeToUtc(tradingDate, 4 * 60);
  const change = (symbol) => {
    const quote = quotes?.[symbol];
    if (!finite(quote?.price) || !finite(quote?.prevClose) || !(quote.priceTime >= premarketStart)) return null;
    return ((quote.price - quote.prevClose) / quote.prevClose) * 100;
  };
  const moves = ['SOXX', 'QQQ', 'NVDA'].map((symbol) => [symbol, change(symbol)]);
  const known = moves.map(([, value]) => value).filter(finite);
  const average = known.length ? known.reduce((sum, value) => sum + value, 0) / known.length : null;
  const bias = !finite(average) ? 'pre-market işlemi yetersiz' : average > 0.3 ? 'boğa eğilimi (SOXL tarafı)'
    : average < -0.3 ? 'ayı eğilimi (SOXS tarafı)' : 'yön kararsız';
  const dayStart = zonedTimeToUtc(tradingDate, 0);
  const dayEnd = zonedTimeToUtc(tradingDate, 24 * 60 - 1);
  const today = (macroEvents ?? []).filter((event) => {
    const at = Date.parse(event.time);
    return at >= dayStart && at <= dayEnd;
  });
  const macroText = today.length
    ? `Bugün ABD verisi: ${today.slice(0, 3).map((event) => {
      const at = Date.parse(event.time);
      return `${event.title} ${formatTsi(at)} TSİ (kilit ${formatTsi(at - 15 * 60_000)}–${formatTsi(at + 15 * 60_000)})`;
    }).join('; ')}.`
    : 'Bugün yüksek etkili ABD verisi yok.';
  const body = `Pre-market: ${moves.map(([symbol, value]) => `${symbol} ${signedPct(value)}`).join(' · ')} → ${bias}. `
    + `${macroText} Açılış ${etMinuteToTsi(tradingDate, MINUTE.OPEN)} TSİ; ilk 15 dk işlem yok.`;
  return {
    id: `sox-brief-${tradingDate}-${slot}`,
    title: `SOXL/SOXS seans hazırlığı · ${formatTsi(nowMs)} TSİ`,
    body: body.slice(0, 250), url: NOTIFICATION_URL,
    expires_at: new Date(zonedTimeToUtc(tradingDate, MINUTE.ORB_END)).toISOString(),
    data: { kind: 'brief', slot, moves: Object.fromEntries(moves) },
  };
}

export function buildEodEvent(tradingDate) {
  const { closeMinute } = tradingDayInfo(tradingDate);
  return {
    id: `sox-eod-${tradingDate}`,
    title: 'ABD seansı 10 dakika içinde kapanıyor',
    body: `Açık SOXL/SOXS pozisyonun varsa nakde geç; 3x kaldıraçlı fonları geceye taşıma. Kapanış ${etMinuteToTsi(tradingDate, closeMinute)} TSİ.`,
    url: NOTIFICATION_URL,
    expires_at: new Date(zonedTimeToUtc(tradingDate, closeMinute)).toISOString(),
    data: { kind: 'eod' },
  };
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), Math.max(0, ms)); }),
  ]);
}

/** dryRun için değerlendirme anı: istenen an, açık seans ya da son seansın 15:40 ET'si. */
export function resolveEvaluationTime({ now, dryRun, at }) {
  if (!dryRun) return { evalMs: now, replay: false };
  const requested = Date.parse(at ?? '');
  if (Number.isFinite(requested) && requested <= now && now - requested <= 30 * 86_400_000) {
    return { evalMs: requested, replay: now - requested > 2 * 60_000 };
  }
  const phase = getSessionPhase(now);
  if (phase.isTradingDay && phase.minuteOfDay >= MINUTE.OPEN && phase.minuteOfDay < phase.closeMinute) return { evalMs: now, replay: false };
  let day = phase.isTradingDay && phase.minuteOfDay >= phase.closeMinute ? phase.tradingDate : previousTradingDay(phase.tradingDate);
  if (!tradingDayInfo(day).isTradingDay) day = previousTradingDay(day);
  return { evalMs: zonedTimeToUtc(day, tradingDayInfo(day).closeMinute - 20), replay: true };
}

/**
 * @param {{sb:any, env?:Record<string,string|undefined>, now?:number, dryRun?:boolean, at?:string|null,
 *   fetchImpl?:typeof fetch, deliver?:typeof deliverNotifications, budgetMs?:number}} options
 */
export async function runSoxScan({
  sb, env = process.env, now = Date.now(), dryRun = false, at = null,
  fetchImpl = fetch, deliver = deliverNotifications, budgetMs = SCAN_BUDGET_MS,
}) {
  const started = Date.now();
  const deadline = started + budgetMs;
  const networkSignal = () => AbortSignal.timeout(Math.max(400, Math.min(2500, deadline - Date.now() - 700)));
  if (!alpacaConfigured(env)) throw new SoxConfigError('Alpaca anahtarları (APCA_API_KEY_ID / APCA_API_SECRET_KEY) tanımlı değil.');

  const { evalMs, replay } = resolveEvaluationTime({ now, dryRun, at });
  const basePhase = getSessionPhase(evalMs);
  const tradingDate = basePhase.tradingDate;
  const write = !dryRun;
  const result = { status: 'ok', mode: dryRun ? (replay ? 'dry-run-replay' : 'dry-run-live') : 'live', tradingDate, published: [] };

  if (!dryRun && !basePhase.scannerActive) return { ...result, status: 'market_closed', elapsedMs: Date.now() - started };

  const readState = async () => checked(await sb.from('sox_session_state').select('*').eq('trading_date', tradingDate).maybeSingle());
  const readMacro = () => loadMacroCalendar(sb, { now, fetchImpl, signal: networkSignal() })
    .catch(() => ({ events: [], fetchedAt: null, status: 'unavailable', refreshed: false }));

  // ── Açılış öncesi: yalnızca hazırlık bildirimi ────────────────────────────
  if (basePhase.minuteOfDay < MINUTE.OPEN && !replay) {
    const slotKey = basePhase.briefSlot ? `brief-${basePhase.briefSlot}` : null;
    const [state, macro, quotes] = await Promise.all([
      readState(), readMacro(),
      slotKey ? fetchSnapshots({ symbols: ['SOXX', 'QQQ', 'NVDA', 'AVGO'], env, fetchImpl, signal: networkSignal() }).catch(() => null) : null,
    ]);
    const phase = getSessionPhase(evalMs, { macroEvents: macro.events });
    if (!slotKey) return { ...result, status: 'pre_market', phase: phase.phase, macro: macro.status, elapsedMs: Date.now() - started };
    const event = buildBriefEvent({ tradingDate, slot: basePhase.briefSlot, quotes, macroEvents: macro.events, nowMs: evalMs });
    if (dryRun) return { ...result, status: 'pre_market', phase: phase.phase, wouldPublish: [event], elapsedMs: Date.now() - started };
    if (!(state?.premarket_sent ?? []).includes(slotKey)
      && checked(await sb.rpc('sox_publish_alert', { p_trading_date: tradingDate, p_kind: slotKey, p_event: event }))) {
      result.published.push(event.id);
    }
    if (result.published.length) result.delivery = await withTimeout(deliver(sb, { topics: ['sox'] }).catch((error) => ({ error: error.message })), Math.max(500, deadline - Date.now()));
    return { ...result, status: 'pre_market', phase: phase.phase, elapsedMs: Date.now() - started };
  }

  // ── Düzenli seans ─────────────────────────────────────────────────────────
  const prior1 = previousTradingDay(tradingDate);
  const priorDates = [previousTradingDay(prior1), prior1];
  const live = !replay;
  const recording = live && basePhase.minuteOfDay < MINUTE.ORB_END;
  const regularOpen = live && basePhase.minuteOfDay < basePhase.closeMinute;
  const openMs = zonedTimeToUtc(tradingDate, MINUTE.OPEN);

  const [state, macro, bars5, quotes, clock, bars1] = await Promise.all([
    live ? readState() : null,
    readMacro(),
    fetchBars({ symbols: SOX_SYMBOLS, timeframe: '5Min', start: zonedTimeToUtc(priorDates[0], MINUTE.OPEN), end: evalMs, env, fetchImpl, signal: networkSignal() })
      .catch((error) => ({ error })),
    live ? fetchSnapshots({ symbols: SOX_SYMBOLS, env, fetchImpl, signal: networkSignal() }).catch((error) => ({ error })) : null,
    live && regularOpen && !dryRun ? fetchMarketClock({ env, fetchImpl, signal: networkSignal() }).catch(() => null) : null,
    recording ? fetchBars({ symbols: ['SOXX'], timeframe: '1Min', start: openMs, end: evalMs, env, fetchImpl, signal: networkSignal() }).catch(() => null) : null,
  ]);

  if (clock && !clock.isOpen) {
    // Yerel takvimde olmayan tatil / olağanüstü kapanış: sinyal üretme.
    return { ...result, status: 'market_closed', reason: 'alpaca-clock', elapsedMs: Date.now() - started };
  }
  if (bars5?.error || quotes?.error) {
    const message = (bars5?.error ?? quotes?.error)?.message ?? 'Piyasa verisi alınamadı.';
    if (write) {
      checked(await sb.from('sox_session_state').upsert({
        trading_date: tradingDate, updated_at: new Date(now).toISOString(),
        last_snapshot: { ...(state?.last_snapshot ?? {}), scanError: { at: new Date(now).toISOString(), message } },
      }, { onConflict: 'trading_date' }));
    }
    return { ...result, status: 'data_unavailable', error: message, elapsedMs: Date.now() - started };
  }

  let orb = null;
  if (state?.orb_final && finite(Number(state.orb_high)) && finite(Number(state.orb_low))) {
    orb = { high: Number(state.orb_high), low: Number(state.orb_low), final: true };
  } else if (bars1?.SOXX?.length) {
    const provisional = rangeHighLow(bars1.SOXX.filter((bar) => bar.t >= openMs && bar.t < zonedTimeToUtc(tradingDate, MINUTE.ORB_END)));
    if (provisional) orb = { ...provisional, final: false };
  }

  const snapshot = evaluateMarket({ barsBySymbol: bars5, quotes: live ? quotes : null, nowMs: evalMs, tradingDate, priorDates, orb, macroEvents: macro.events });
  const phase = getSessionPhase(evalMs, { macroEvents: macro.events });
  result.phase = phase.phase;

  const events = [];
  if (snapshot.candidate) events.push({ kind: 'signal', ...buildSignalRecords(snapshot.candidate, tradingDate, now) });
  if (live && phase.basePhase === PHASES.EOD_EXIT_ALERT && !state?.eod_sent) events.push({ kind: 'eod', event: buildEodEvent(tradingDate) });

  if (!write) {
    const replayResult = replaySession({ barsBySymbol: bars5, tradingDate, priorDates, macroEvents: macro.events, untilMs: evalMs });
    return {
      ...result, evaluatedAt: snapshot.at, snapshot,
      wouldPublish: events.map((item) => item.event),
      replay: replayResult,
      macro: { status: macro.status, upcoming: upcomingMacroEvents(macro.events, evalMs) },
      elapsedMs: Date.now() - started,
    };
  }

  const { candidate, ...storedSnapshot } = snapshot;
  const orbChanged = !state?.orb_final && snapshot.orb;
  const writes = [
    sb.from('sox_session_state').upsert({
      trading_date: tradingDate, updated_at: new Date(now).toISOString(),
      last_snapshot: { ...storedSnapshot, candidate: candidate ? { ticker: candidate.ticker, score: candidate.score } : null },
      ...(orbChanged ? { orb_high: snapshot.orb.high, orb_low: snapshot.orb.low, orb_final: snapshot.orb.final } : {}),
    }, { onConflict: 'trading_date' }).then(checked),
  ];
  for (const item of events) {
    writes.push((item.kind === 'signal'
      ? sb.rpc('sox_publish_signal', { p_signal: item.signal, p_event: item.event, p_cooldown_minutes: COOLDOWN_MINUTES })
      : sb.rpc('sox_publish_alert', { p_trading_date: tradingDate, p_kind: 'eod', p_event: item.event }))
      .then(checked).then((published) => { if (published) result.published.push(item.event.id); }));
  }
  await Promise.all(writes);

  if (result.published.length) {
    // Teslimat kalan bütçeyle sınırlanır; bitmeyen teslimat push_deliveries
    // kira süresi dolunca bir sonraki teslim turunda yeniden denenir.
    result.delivery = await withTimeout(deliver(sb, { topics: ['sox'] }).catch((error) => ({ error: error.message })), Math.max(500, deadline - Date.now()));
  }
  // Sonuç takibi yan iştir: hatası taramayı başarısız saydırmaz, sonraki tur tekrar dener.
  const outcomes = await updateSignalOutcomes(sb, { now, env, fetchImpl, signal: AbortSignal.timeout(OUTCOME_BUDGET_MS) })
    .catch((error) => { console.error('[sox-outcomes]', error?.message); return { error: error?.message }; });
  return { ...result, outcomes, candidate: candidate ? { ticker: candidate.ticker, score: candidate.score } : null, elapsedMs: Date.now() - started };
}

/** Arayüz için durum: son anlık görüntü, günün sinyalleri, makro takvim. */
export async function readSoxRadarState(sb, { now = Date.now(), env = process.env } = {}) {
  const phase = getSessionPhase(now);
  const [stateRows, signals, outcomeRows, macro] = await Promise.all([
    sb.from('sox_session_state').select('trading_date,orb_high,orb_low,orb_final,premarket_sent,eod_sent,last_signal_ticker,last_signal_at,last_snapshot,updated_at')
      .order('trading_date', { ascending: false }).limit(1).then(checked),
    sb.from('sox_signals').select('id,trading_date,direction,ticker,score,phase,entry,entry_low,entry_high,stop_loss,stop_pct,tp1,tp2,reason,created_at,outcome:data->outcome')
      .order('created_at', { ascending: false }).limit(30).then(checked),
    // Özet için yalnız iki küçük alan çekilir (Supabase trafik kotası).
    sb.from('sox_signals').select('status:data->outcome->>status,return_pct:data->outcome->>returnPct')
      .order('created_at', { ascending: false }).limit(500).then(checked),
    loadMacroCalendar(sb, { now, allowRefresh: false }).catch(() => ({ events: [], status: 'unavailable', fetchedAt: null })),
  ]);
  const macroEvents = macro.events ?? [];
  const livePhase = getSessionPhase(now, { macroEvents });
  return {
    serverTime: new Date(now).toISOString(),
    configured: { alpaca: alpacaConfigured(env), cron: Boolean((env.SOX_CRON_SECRET || env.CRON_SECRET)?.length >= 32) },
    session: {
      tradingDate: phase.tradingDate, isTradingDay: phase.isTradingDay, phase: livePhase.phase, label: livePhase.label,
      threshold: livePhase.rule, lockout: livePhase.lockoutEvent, earlyClose: phase.earlyClose,
    },
    state: stateRows?.[0] ?? null,
    signals: signals ?? [],
    performance: summarizeOutcomes(outcomeRows),
    macro: { status: macro.status, fetchedAt: macro.fetchedAt, upcoming: upcomingMacroEvents(macroEvents, now, { limit: 8 }) },
  };
}
