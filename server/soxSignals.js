/**
 * SOXL / SOXS kantitatif sinyal motoru — SAF fonksiyonlar (ağ/DB yok).
 *
 * Kurallar:
 * - Teknik analiz ASLA SOXL/SOXS üzerinde yapılmaz (3x kaldıraçlı fonlarda
 *   volatilite kayması indikatörleri bozar). Tüm indikatörler SOXX üzerinde
 *   hesaplanır; SOXL/SOXS fiyatı yalnızca emir/stop seviyesi için kullanılır.
 * - Repaint yok: kırılım ve indikatörler yalnızca KAPANMIŞ 5 dakikalık
 *   mumlarla hesaplanır; anlık snapshot fiyatı yalnızca teyit içindir.
 * - Bu modül tarayıcı (canlı), dryRun ve gün tekrarı (replay) tarafından aynen
 *   kullanılır; böylece test edilen mantık canlıda çalışan mantıkla aynıdır.
 */
import {
  getSessionPhase, sessionBounds, MINUTE, zonedTimeToUtc, formatTsi,
} from '../src/utils/soxSession.js';
import { rangeHighLow, relativeVolume, sessionVwap, wilderAtr, wilderRsi } from './soxIndicators.js';

export const BAR_MS = 5 * 60_000;
export const QUOTE_MAX_AGE_MS = 5 * 60_000;
export const BAR_MAX_LAG_MS = 10 * 60_000;
export const COOLDOWN_MINUTES = 30;
export const MAX_STOP_PCT = 3.5;
export const LEVERAGE = 3;

const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const round = (value, digits = 2) => (finite(value) ? Number(value.toFixed(digits)) : null);
const fmt = (value, digits = 2) => (finite(value)
  ? value.toLocaleString('tr-TR', { minimumFractionDigits: digits, maximumFractionDigits: digits }) : '—');

/** Düzenli seansa ait ve `nowMs` itibarıyla KAPANMIŞ 5 dk mumlar. */
function closedRegularBars(bars, sessions, nowMs) {
  return (bars ?? []).filter((bar) => sessions.some((s) => bar.t >= s.openMs && bar.t + BAR_MS <= s.closeMs)
    && bar.t + BAR_MS <= nowMs);
}

function symbolMetrics(symbol, { barsBySymbol, quotes, sessions, today, nowMs }) {
  const regular = closedRegularBars(barsBySymbol?.[symbol], sessions, nowMs);
  const todayBars = regular.filter((bar) => bar.t >= today.openMs);
  const priorBars = regular.filter((bar) => bar.t < today.openMs);
  const lastBar = regular.at(-1) ?? null;
  const quote = quotes?.[symbol];
  const live = Boolean(quotes);
  const quoteFresh = live && finite(quote?.price) && finite(quote?.priceTime)
    && quote.priceTime <= nowMs + 5000 && nowMs - quote.priceTime <= QUOTE_MAX_AGE_MS;
  // Replay/dryRun modunda "anlık fiyat" son kapanmış mumun kapanışıdır.
  const price = live ? (quoteFresh ? quote.price : null) : (todayBars.at(-1)?.c ?? null);
  const prevClose = quote?.prevClose ?? priorBars.at(-1)?.c ?? null;
  const vwap = sessionVwap(todayBars);
  return {
    symbol, regular, todayBars, lastBar, price, vwap, prevClose,
    priceTime: live ? quote?.priceTime ?? null : todayBars.at(-1) ? todayBars.at(-1).t + BAR_MS : null,
    quoteFresh: live ? quoteFresh : Boolean(todayBars.length),
    changePct: finite(price) && finite(prevClose) && prevClose > 0 ? ((price - prevClose) / prevClose) * 100 : null,
  };
}

/** Açılış bandı: 09:30–09:45 ET arasındaki üç kapanmış 5 dk mumun en yüksek/düşüğü. */
export function openingRangeFromBars(soxxBars, tradingDate, nowMs) {
  const openMs = zonedTimeToUtc(tradingDate, MINUTE.OPEN);
  const endMs = zonedTimeToUtc(tradingDate, MINUTE.ORB_END);
  if (nowMs < endMs) return null;
  // 5 dk mumların uç değerleri, aynı aralıktaki 1 dk mumların uç değerlerine
  // matematiksel olarak eşittir; kesinleştirme için ek istek gerekmez.
  const window = (soxxBars ?? []).filter((bar) => bar.t >= openMs && bar.t + BAR_MS <= endMs);
  const range = rangeHighLow(window);
  return range ? { ...range, final: true, bars: window.length } : null;
}

function leaderStrength(metrics, direction) {
  const { price, vwap, changePct } = metrics;
  if (direction === 'bull') return (finite(changePct) && changePct > 0) || (finite(price) && finite(vwap) && price > vwap);
  return (finite(changePct) && changePct < 0) || (finite(price) && finite(vwap) && price < vwap);
}

/**
 * Tek yön için ön koşul, tetikleyici ve 0–100 confluence puanı.
 */
export function evaluateDirection(direction, ctx) {
  const bull = direction === 'bull';
  const { soxx, qqq, nvda, avgo, rsi, atr, rvol, orb, lockout, lastBar, prevBar, orbEndMs } = ctx;
  const vwapAligned = [soxx.price, soxx.vwap, qqq.price, qqq.vwap].every(finite)
    && (bull ? soxx.price > soxx.vwap && qqq.price > qqq.vwap : soxx.price < soxx.vwap && qqq.price < qqq.vwap);
  const rsiOk = finite(rsi) && (bull ? rsi >= 50 && rsi <= 70 : rsi >= 30 && rsi <= 50);
  const prerequisites = [
    { id: 'vwap', label: bull ? 'SOXX ve QQQ VWAP üzerinde' : 'SOXX ve QQQ VWAP altında', ok: vwapAligned },
    { id: 'rsi', label: bull ? 'SOXX RSI(14) 50–70 aralığında' : 'SOXX RSI(14) 30–50 aralığında', ok: rsiOk },
    { id: 'macro', label: 'Makro veri kilidi aktif değil', ok: !lockout },
  ];

  let trigger = null;
  const level = bull ? orb?.high : orb?.low;
  if (finite(level) && lastBar && lastBar.t >= orbEndMs && finite(soxx.price)) {
    const beyond = (value) => (bull ? value > level : value < level);
    const tolerance = Math.max(soxx.price * 0.001, finite(atr) ? atr * 0.25 : 0);
    if (beyond(lastBar.c) && prevBar && !beyond(prevBar.c) && beyond(soxx.price)) {
      trigger = { type: 'orb-break', label: bull ? 'Açılış bandı yukarı kırılımı' : 'Açılış bandı aşağı kırılımı' };
    } else if (beyond(lastBar.c) && beyond(soxx.price) && (bull ? lastBar.c > lastBar.o : lastBar.c < lastBar.o)) {
      const levels = [['VWAP', soxx.vwap], [bull ? 'açılış bandı üstü' : 'açılış bandı altı', level]]
        .filter(([, value]) => finite(value) && (bull ? value < lastBar.c : value > lastBar.c));
      const touched = levels.find(([, value]) => (bull
        ? lastBar.l <= value + tolerance && lastBar.c > value
        : lastBar.h >= value - tolerance && lastBar.c < value));
      if (touched) {
        trigger = bull
          ? { type: 'pullback', level: touched[0], label: `${touched[0]} desteğinden geri çekilme tepkisi` }
          : { type: 'rejection', level: touched[0], label: `${touched[0]} direncinden satış (rejection)` };
      }
    }
  }

  const components = [];
  const allPrerequisites = prerequisites.every((item) => item.ok);
  if (allPrerequisites) {
    components.push({ label: 'SOXX + QQQ çift VWAP uyumu', points: 30 });
    if (trigger) components.push({ label: trigger.label, points: 25 });
    if (finite(rvol) && rvol >= 1.6) components.push({ label: `Hacim onayı (RVOL ${fmt(rvol, 1)}x)`, points: 20 });
    else if (finite(rvol) && rvol >= 1.3) components.push({ label: `Hacim onayı (RVOL ${fmt(rvol, 1)}x)`, points: 12 });
    const nvdaStrong = leaderStrength(nvda, direction);
    const avgoStrong = leaderStrength(avgo, direction);
    if (nvdaStrong && avgoStrong) components.push({ label: bull ? 'NVDA + AVGO liderlik onayı' : 'NVDA + AVGO satış baskısı', points: 15 });
    else if (nvdaStrong) components.push({ label: bull ? 'NVDA güçlü' : 'NVDA zayıf', points: 8 });
    if (bull ? rsi >= 53 && rsi <= 65 : rsi >= 35 && rsi <= 47) components.push({ label: `İdeal momentum (RSI ${fmt(rsi, 1)})`, points: 10 });
  }
  const score = Math.min(100, components.reduce((sum, item) => sum + item.points, 0));
  return {
    direction, ticker: bull ? 'SOXL' : 'SOXS', prerequisites, trigger, components, score,
    leaders: { nvda: leaderStrength(nvda, direction), avgo: leaderStrength(avgo, direction) },
  };
}

/**
 * İşlem planı. Stop, SOXX üzerindeki teknik geçersizlik mesafesinin 3x
 * karşılığıdır: VWAP'ın 0,1 ATR ötesi, 0,5–1,2 ATR aralığına sıkıştırılır;
 * kaldıraçlı fon için azami zarar kes %3,5 tavanını asla geçmez.
 */
export function buildTradePlan(direction, { soxxPrice, vwap, atr }, etfPrice) {
  if (![soxxPrice, vwap, atr, etfPrice].every(finite) || soxxPrice <= 0 || etfPrice <= 0 || atr <= 0) return null;
  const bull = direction === 'bull';
  const raw = bull ? soxxPrice - (vwap - 0.1 * atr) : (vwap + 0.1 * atr) - soxxPrice;
  const distance = Math.min(Math.max(raw, 0.5 * atr), 1.2 * atr);
  const technicalStopPct = (LEVERAGE * distance / soxxPrice) * 100;
  const stopPct = Math.min(technicalStopPct, MAX_STOP_PCT);
  const stop = etfPrice * (1 - stopPct / 100);
  const risk = etfPrice - stop;
  return {
    ticker: bull ? 'SOXL' : 'SOXS',
    entry: round(etfPrice), entryLow: round(etfPrice * 0.998), entryHigh: round(etfPrice * 1.002),
    stop: round(stop), stopPct: round(stopPct), technicalStopPct: round(technicalStopPct), capped: technicalStopPct > MAX_STOP_PCT,
    tp1: round(etfPrice + 1.5 * risk), tp2: round(etfPrice + 2.5 * risk),
    soxxInvalidation: round(bull ? soxxPrice - distance : soxxPrice + distance),
  };
}

export function buildReason(evaluation, metrics) {
  const bull = evaluation.direction === 'bull';
  const rvolText = finite(metrics.rvol) ? `${fmt(metrics.rvol, 1)}x hacimle` : 'hacim verisiyle';
  const trigger = evaluation.trigger;
  const head = trigger?.type === 'orb-break'
    ? `SOXX 15dk açılış bandını ${rvolText} ${bull ? 'yukarı' : 'aşağı'} kırdı`
    : trigger?.type === 'pullback' ? `SOXX ${trigger.level} desteğinden yeşil mumla döndü (${rvolText.replace('hacimle', 'hacim')})`
      : trigger?.type === 'rejection' ? `SOXX ${trigger.level} direncinden satış yedi (${rvolText.replace('hacimle', 'hacim')})`
        : 'SOXX koşulları';
  const leaders = [evaluation.leaders.nvda && 'NVDA', evaluation.leaders.avgo && 'AVGO'].filter(Boolean);
  const confirm = `QQQ VWAP ${bull ? 'üzerinde' : 'altında'}${leaders.length ? ` · ${leaders.join(' ve ')} ${bull ? 'güçlü' : 'zayıf'}` : ''}`;
  return `${head} | ${confirm} · RSI ${fmt(metrics.rsi, 1)}.`;
}

/**
 * Bir an için tam piyasa değerlendirmesi: metrikler, iki yönün puanı ve
 * (varsa) eşiği geçen tek sinyal adayı.
 * @param {{barsBySymbol:Record<string,Array>, quotes:Record<string,any>|null, nowMs:number,
 *   tradingDate:string, priorDates:string[], orb?:{high:number,low:number,final?:boolean}|null,
 *   macroEvents?:Array}} input
 */
export function evaluateMarket({ barsBySymbol, quotes = null, nowMs, tradingDate, priorDates = [], orb = null, macroEvents = [] }) {
  const sessions = [...priorDates, tradingDate].map(sessionBounds);
  const today = sessions.at(-1);
  const shared = { barsBySymbol, quotes, sessions, today, nowMs };
  const [soxx, qqq, nvda, avgo, soxl, soxs] = ['SOXX', 'QQQ', 'NVDA', 'AVGO', 'SOXL', 'SOXS']
    .map((symbol) => symbolMetrics(symbol, shared));
  const phase = getSessionPhase(nowMs, { macroEvents });
  const orbEndMs = zonedTimeToUtc(tradingDate, MINUTE.ORB_END);

  let openingRange = orb?.final ? orb : null;
  if (!openingRange) openingRange = openingRangeFromBars(barsBySymbol?.SOXX, tradingDate, nowMs) ?? (orb ? { ...orb, final: false } : null);

  const closes = soxx.regular.map((bar) => bar.c);
  const rsi = wilderRsi(closes, 14);
  const atr = wilderAtr(soxx.regular, 14);
  const rvol = relativeVolume(soxx.regular, 12);
  const lastBar = soxx.todayBars.at(-1) ?? null;
  const prevBar = soxx.regular.at(-2) ?? null;

  const barFresh = Boolean(lastBar) && nowMs - (lastBar.t + BAR_MS) <= BAR_MAX_LAG_MS;
  const indicatorsReady = finite(rsi) && finite(atr);
  const warnings = [];
  if (!lastBar) warnings.push('Bugüne ait kapanmış SOXX 5 dk mumu yok.');
  else if (!barFresh) warnings.push('SOXX son 5 dk mumu gecikmeli (IEX akışında boşluk olabilir).');
  for (const metrics of [soxx, qqq]) if (!metrics.quoteFresh) warnings.push(`${metrics.symbol} anlık fiyatı güncel değil.`);
  if (!indicatorsReady) warnings.push('İndikatör ısınması için yeterli mum yok.');
  if (!openingRange) warnings.push('Açılış bandı henüz oluşmadı.');
  // Eksik/bayat veriyle sinyal üretilmez; puanlar yine bilgi amaçlı gösterilir.
  const dataReady = barFresh && soxx.quoteFresh && qqq.quoteFresh && indicatorsReady && Boolean(openingRange?.final);

  const ctx = { soxx, qqq, nvda, avgo, rsi, atr, rvol, orb: openingRange, lockout: phase.lockoutEvent, lastBar, prevBar, orbEndMs };
  const bull = evaluateDirection('bull', ctx);
  const bear = evaluateDirection('bear', ctx);

  let candidate = null;
  if (phase.canSignal && dataReady) {
    const rule = phase.rule;
    for (const evaluation of [bull, bear]) {
      const etf = evaluation.direction === 'bull' ? soxl : soxs;
      if (!evaluation.trigger || evaluation.score < rule.minScore) continue;
      if (rule.minRvol && !(finite(rvol) && rvol >= rule.minRvol)) continue;
      if (!finite(etf.price)) { warnings.push(`${etf.symbol} anlık fiyatı alınamadı; sinyal planı kurulamadı.`); continue; }
      const plan = buildTradePlan(evaluation.direction, { soxxPrice: soxx.price, vwap: soxx.vwap, atr }, etf.price);
      if (!plan) continue;
      candidate = {
        direction: evaluation.direction, ticker: evaluation.ticker, score: evaluation.score, phase: phase.basePhase,
        barTime: lastBar.t, plan, reason: buildReason(evaluation, { rvol, rsi }),
      };
      break;
    }
  }

  const view = (m) => ({ price: round(m.price), vwap: round(m.vwap), changePct: round(m.changePct), priceTime: m.priceTime ? new Date(m.priceTime).toISOString() : null });
  return {
    at: new Date(nowMs).toISOString(),
    tradingDate,
    phase: phase.phase, basePhase: phase.basePhase, phaseLabel: phase.label,
    threshold: phase.rule,
    lockout: phase.lockoutEvent ? { title: phase.lockoutEvent.title, time: phase.lockoutEvent.time } : null,
    soxx: { ...view(soxx), rsi: round(rsi, 1), atr: round(atr, 3), rvol: round(rvol, 2), lastBarAt: lastBar ? new Date(lastBar.t).toISOString() : null },
    qqq: view(qqq), nvda: view(nvda), avgo: view(avgo),
    soxl: view(soxl), soxs: view(soxs),
    orb: openingRange ? { high: round(openingRange.high), low: round(openingRange.low), final: Boolean(openingRange.final) } : null,
    bull: { score: bull.score, components: bull.components, prerequisites: bull.prerequisites, trigger: bull.trigger },
    bear: { score: bear.score, components: bear.components, prerequisites: bear.prerequisites, trigger: bear.trigger },
    warnings,
    candidate,
  };
}

/**
 * Bir seansı mum mum yeniden oynatır (lookahead yok): her 5 dk kapanışında
 * motor o ana kadarki verilerle çalıştırılır, eşik ve 30 dk bekleme uygulanır.
 * dryRun testinde "bu tarayıcı o gün ne gönderirdi?" sorusunu yanıtlar.
 */
export function replaySession({ barsBySymbol, tradingDate, priorDates, macroEvents = [], untilMs = Infinity, cooldownMinutes = COOLDOWN_MINUTES }) {
  const today = sessionBounds(tradingDate);
  const orbEndMs = zonedTimeToUtc(tradingDate, MINUTE.ORB_END);
  const lastFire = { bull: -Infinity, bear: -Infinity };
  const signals = [];
  const closes = (barsBySymbol?.SOXX ?? [])
    .map((bar) => bar.t + BAR_MS)
    .filter((closeMs) => closeMs > orbEndMs && closeMs <= today.closeMs && closeMs <= untilMs);
  for (const closeMs of closes) {
    const nowMs = closeMs + 1000;
    const snapshot = evaluateMarket({ barsBySymbol, quotes: null, nowMs, tradingDate, priorDates, macroEvents });
    const candidate = snapshot.candidate;
    if (!candidate || nowMs - lastFire[candidate.direction] < cooldownMinutes * 60_000) continue;
    lastFire[candidate.direction] = nowMs;
    signals.push({ ...candidate, at: snapshot.at, atTsi: formatTsi(nowMs) });
  }
  return { tradingDate, evaluatedBars: closes.length, signals };
}
