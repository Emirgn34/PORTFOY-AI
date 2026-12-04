/**
 * Sıfır bağımlılıklı gün içi indikatörler (ta-lib vb. yerel derleme gerektiren
 * kütüphaneler serverless ortamda kırıldığı için bilinçli olarak elle yazıldı).
 *
 * Tüm fonksiyonlar saf ve deterministiktir; eksik veriyle `null` döner, asla
 * NaN/Infinity döndürmez. Mum biçimi: { t:number(ms), o, h, l, c, v }.
 *
 * TradingView uyumu: RSI ve ATR, TradingView'in `ta.rma` tanımıyla hesaplanır
 * (ilk değer basit ortalama ile tohumlanır, sonra α = 1/period Wilder
 * yumuşatması). Tohum etkisi ~150 mumdan sonra ihmal edilebilir; tarayıcı bu
 * yüzden önceki iki seansın mumlarını da ısınma için çeker.
 */

const finite = (value) => typeof value === 'number' && Number.isFinite(value);

/**
 * Seans içi VWAP: Σ(TipikFiyat × Hacim) / Σ(Hacim), seans açılışında sıfırlanır.
 * Çağıran yalnızca o günün 09:30 ET sonrası mumlarını vermelidir.
 * @param {Array<{h:number,l:number,c:number,v:number}>} sessionBars
 * @returns {number|null}
 */
export function sessionVwap(sessionBars) {
  let pv = 0;
  let volume = 0;
  for (const bar of sessionBars ?? []) {
    if (!finite(bar?.h) || !finite(bar?.l) || !finite(bar?.c) || !finite(bar?.v) || bar.v <= 0) continue;
    pv += ((bar.h + bar.l + bar.c) / 3) * bar.v;
    volume += bar.v;
  }
  return volume > 0 ? pv / volume : null;
}

/** TradingView `ta.rma`: SMA tohumlu Wilder hareketli ortalaması (son değer). */
export function wilderRma(values, period) {
  if (!Array.isArray(values) || values.length < period || period < 1) return null;
  let average = 0;
  for (let i = 0; i < period; i++) average += values[i];
  average /= period;
  for (let i = period; i < values.length; i++) average = (average * (period - 1) + values[i]) / period;
  return finite(average) ? average : null;
}

/**
 * Wilder RSI(period) — son kapanış için.
 * @param {number[]} closes
 * @returns {number|null}
 */
export function wilderRsi(closes, period = 14) {
  const clean = (closes ?? []).filter(finite);
  if (clean.length < period + 1) return null;
  const gains = [];
  const losses = [];
  for (let i = 1; i < clean.length; i++) {
    const change = clean[i] - clean[i - 1];
    gains.push(Math.max(change, 0));
    losses.push(Math.max(-change, 0));
  }
  const up = wilderRma(gains, period);
  const down = wilderRma(losses, period);
  if (up === null || down === null) return null;
  // TradingView ta.rsi ile aynı uç durum sırası.
  if (down === 0) return 100;
  if (up === 0) return 0;
  return 100 - 100 / (1 + up / down);
}

/**
 * ATR(period), Wilder yumuşatmalı. İlk mumun gerçek aralığı h-l'dir (TradingView).
 * @param {Array<{h:number,l:number,c:number}>} bars
 * @returns {number|null}
 */
export function wilderAtr(bars, period = 14) {
  const ranges = [];
  let previousClose = null;
  for (const bar of bars ?? []) {
    if (!finite(bar?.h) || !finite(bar?.l) || !finite(bar?.c)) continue;
    ranges.push(previousClose === null ? bar.h - bar.l
      : Math.max(bar.h - bar.l, Math.abs(bar.h - previousClose), Math.abs(bar.l - previousClose)));
    previousClose = bar.c;
  }
  return wilderRma(ranges, period);
}

/**
 * Bağıl hacim: son kapanmış mumun hacmi / önceki `lookback` mumun ortalama hacmi.
 * @param {Array<{v:number}>} bars kapanmış mumlar, eskiden yeniye
 * @returns {number|null}
 */
export function relativeVolume(bars, lookback = 12) {
  const clean = (bars ?? []).filter((bar) => finite(bar?.v) && bar.v >= 0);
  if (clean.length < lookback + 1) return null;
  const last = clean.at(-1).v;
  const previous = clean.slice(-(lookback + 1), -1);
  const average = previous.reduce((sum, bar) => sum + bar.v, 0) / lookback;
  return average > 0 ? last / average : null;
}

/** Bir mum dizisinin aralıktaki en yüksek/en düşük değeri (açılış bandı için). */
export function rangeHighLow(bars) {
  let high = -Infinity;
  let low = Infinity;
  for (const bar of bars ?? []) {
    if (finite(bar?.h)) high = Math.max(high, bar.h);
    if (finite(bar?.l)) low = Math.min(low, bar.l);
  }
  return finite(high) && finite(low) && high >= low ? { high, low } : null;
}
