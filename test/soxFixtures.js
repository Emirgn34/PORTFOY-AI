/** SOX radar testleri için deterministik sentetik 5 dk mum üretici. */
import { sessionBounds, previousTradingDay } from '../src/utils/soxSession.js';

const BAR = 5 * 60_000;

/** Bir seans için 78 mum; `path(i)` fiyatı, `volume(i)` hacmi verir. */
function sessionBars(ymd, path, volume, count = 78) {
  const { openMs } = sessionBounds(ymd);
  const bars = [];
  for (let i = 0; i < count; i++) {
    const o = path(i - 1);
    const c = path(i);
    bars.push({ t: openMs + i * BAR, o, h: Math.max(o, c) + 0.05, l: Math.min(o, c) - 0.05, c, v: volume(i) });
  }
  return bars;
}

/**
 * Bugün için boğa senaryosu: açılış bandı (09:30–09:45) 199,9–201,1 arası,
 * ardından yatay seyir ve 10:00–10:05 mumunda yüksek hacimli kırılım.
 */
export function bullishScenario(tradingDate, { breakoutVolume = 9000 } = {}) {
  const prior1 = previousTradingDay(tradingDate);
  const prior2 = previousTradingDay(prior1);
  const wave = (base, amp) => (i) => base + amp * Math.sin(i / 3) + i * 0.002;
  const flat = () => 4000;
  const today = [200.2, 200.8, 199.9, 200.6, 199.8, 200.3, 201.1];
  const soxx = [
    ...sessionBars(prior2, wave(198, 0.8), flat),
    ...sessionBars(prior1, wave(200, 0.8), flat),
    ...sessionBars(tradingDate, (i) => (i < 0 ? 200 : today[Math.min(i, today.length - 1)]),
      (i) => (i === 6 ? breakoutVolume : 4000), today.length),
  ];
  const trend = (start, step, n = 7) => (i) => start + Math.max(i, -1) * step + (i >= n ? 0 : 0);
  const make = (start, step) => [
    ...sessionBars(prior2, wave(start * 0.99, start * 0.002), flat),
    ...sessionBars(prior1, wave(start * 0.995, start * 0.002), flat),
    ...sessionBars(tradingDate, trend(start, start * 0.0008), flat, today.length),
  ];
  return {
    priorDates: [prior2, prior1],
    barsBySymbol: {
      SOXX: soxx, QQQ: make(500, 1), NVDA: make(180, 1), AVGO: make(330, 1),
      SOXL: make(30, 1), SOXS: make(20, -1),
    },
  };
}

/** Canlı snapshot benzeri fiyatlar: her sembolün son mum kapanışı, verilen anda taze. */
export function quotesFromBars(barsBySymbol, nowMs, overrides = {}) {
  return Object.fromEntries(Object.entries(barsBySymbol).map(([symbol, bars]) => [symbol, {
    price: bars.at(-1).c, priceTime: nowMs - 5000, prevClose: bars.at(-79)?.c ?? bars[0].c, ...(overrides[symbol] ?? {}),
  }]));
}
