/**
 * SOX sinyallerinin SONUÇ TAKİBİ: her "AL" kaydı sonradan ne oldu?
 *
 * Kural (ekranda da aynen yazar): giriş = sinyal anındaki fiyat; çıkış = TP1,
 * stop ya da kapanışa 10 dk kala (EOD uyarısı) — hangisi ÖNCE gelirse.
 *
 * - 1 dakikalık mumlar kullanılır ve yalnızca sinyalden SONRA başlayan mumlar
 *   sayılır; 5 dk mum, sinyal öncesindeki fiyatı da sonuca karıştırırdı.
 * - Aynı mumda hem stop hem TP1 görülürse sıra bilinemez; STOP sayılır.
 * - Hesap her seferinde baştan yapılır (durum tutulmaz): cron birkaç tur ya da
 *   gün kaçırsa bile sonuç aynı çıkar. Yalnızca KESİNLEŞEN sonuç yazılır.
 * - Sonuç sox_signals.data->outcome içinde saklanır; migration gerekmez.
 */
import { checked } from './automationDb.js';
import { fetchBars } from './soxMarketData.js';
import { sessionBounds } from '../src/utils/soxSession.js';

const MIN = 60_000;
export const EXIT_BEFORE_CLOSE_MS = 10 * MIN;
/** Çıkış fiyatı bundan eski bir muma dayanıyorsa sonuç uydurulmaz. */
const EXIT_BAR_MAX_LAG_MS = 15 * MIN;
/** Gidiş-dönüş maliyet varsayımı (makas + kayma), yüzde puan. */
export const ROUND_TRIP_COST_PCT = 0.1;

const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const round = (value, digits = 2) => Number(value.toFixed(digits));

export function trackingWindow(signal) {
  const startMs = Math.ceil(Date.parse(signal.created_at) / MIN) * MIN;
  const exitMs = sessionBounds(signal.trading_date).closeMs - EXIT_BEFORE_CLOSE_MS;
  return { startMs, exitMs };
}

/**
 * @param {{created_at:string,trading_date:string,entry:number|string,stop_loss:number|string,tp1:number|string}} signal
 * @param {Array<{t:number,o:number,h:number,l:number,c:number}>} bars sinyal fonunun 1 dk mumları (eskiden yeniye)
 * @returns {{status:'tp1'|'stop'|'eod'|'no_data',exitPrice?:number,exitAt?:string,returnPct?:number}|null}
 *   null = henüz sonuçlanmadı
 */
export function resolveOutcome(signal, bars, nowMs) {
  const [entry, stop, tp1] = [signal.entry, signal.stop_loss, signal.tp1].map(Number);
  const { startMs, exitMs } = trackingWindow(signal);
  if (![entry, stop, tp1, startMs, exitMs].every(finite) || entry <= 0) return { status: 'no_data' };
  const done = (status, exitPrice, atMs) => ({
    status, exitPrice: round(exitPrice), exitAt: new Date(atMs).toISOString(), returnPct: round((exitPrice / entry - 1) * 100),
  });
  const usable = (bars ?? []).filter((bar) => bar.t >= startMs && bar.t + MIN <= Math.min(exitMs, nowMs));
  for (const bar of usable) {
    // Fiyat stopun altına boşlukla açıldıysa gerçekçi çıkış açılış fiyatıdır.
    if (bar.l <= stop) return done('stop', Math.min(stop, bar.o), bar.t + MIN);
    if (bar.h >= tp1) return done('tp1', tp1, bar.t + MIN);
  }
  if (nowMs < exitMs + MIN) return null;
  const last = usable.at(-1);
  if (!last || exitMs - (last.t + MIN) > EXIT_BAR_MAX_LAG_MS) return { status: 'no_data' };
  return done('eod', last.c, last.t + MIN);
}

/**
 * Sonuçlanmamış sinyalleri tamamlar. Bir turda en çok iki işlem günü işlenir
 * (bugün + bir eski gün); açık sinyal yoksa Alpaca'ya hiç istek gitmez.
 */
export async function updateSignalOutcomes(sb, { now, env, fetchImpl, signal }) {
  const pending = checked(await sb.from('sox_signals').select('id,ticker,trading_date,created_at,entry,stop_loss,tp1,data')
    .is('data->outcome', null).order('created_at', { ascending: false }).limit(20)) ?? [];
  const byDate = new Map();
  for (const row of pending) {
    const { startMs } = trackingWindow(row);
    if (now < startMs + MIN) continue; // sinyalden sonra kapanmış mum henüz yok
    byDate.set(row.trading_date, [...(byDate.get(row.trading_date) ?? []), row]);
  }
  const resolved = [];
  for (const rows of [...byDate.values()].slice(0, 2)) {
    const windows = rows.map(trackingWindow);
    const bars = await fetchBars({
      symbols: [...new Set(rows.map((row) => row.ticker))], timeframe: '1Min',
      start: Math.min(...windows.map((w) => w.startMs)), end: Math.min(now, windows[0].exitMs), env, fetchImpl, signal,
    });
    for (const row of rows) {
      const outcome = resolveOutcome(row, bars[row.ticker], now);
      if (!outcome) continue;
      checked(await sb.from('sox_signals').update({ data: { ...(row.data ?? {}), outcome } }).eq('id', row.id));
      resolved.push({ id: row.id, status: outcome.status });
    }
  }
  return resolved;
}

/** Sonuçlanan sinyallerin özeti; ortalama, maliyet varsayımı düşülmüş getiridir. */
export function summarizeOutcomes(rows) {
  const counts = { tp1: 0, stop: 0, eod: 0, noData: 0, open: 0 };
  const net = [];
  for (const row of rows ?? []) {
    const returnPct = row.return_pct == null ? null : Number(row.return_pct);
    if (['tp1', 'stop', 'eod'].includes(row.status) && finite(returnPct)) {
      counts[row.status] += 1;
      net.push(returnPct - ROUND_TRIP_COST_PCT);
    } else if (row.status) counts.noData += 1;
    else counts.open += 1;
  }
  const wins = net.filter((value) => value > 0).length;
  return {
    ...counts, resolved: net.length, wins, costPct: ROUND_TRIP_COST_PCT,
    winRatePct: net.length ? round((wins / net.length) * 100, 0) : null,
    averageNetPct: net.length ? round(net.reduce((sum, value) => sum + value, 0) / net.length) : null,
  };
}
