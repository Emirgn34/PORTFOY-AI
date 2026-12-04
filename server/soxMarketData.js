/**
 * Alpaca Market Data API v2 — Basic (ücretsiz) plan istemcisi.
 *
 * - Tüm isteklere `feed=iex` eklenir: ücretsiz planda gerçek zamanlı veri
 *   yalnızca IEX akışındadır (SIP son 15 dakikada kısıtlıdır).
 * - Semboller tek tek değil, TEK toplu istekte çekilir (kota + gecikme).
 * - Anahtarlar yalnızca sunucuda, header ile gönderilir; URL'ye asla yazılmaz.
 *
 * Not: IEX, konsolide hacmin küçük bir kısmıdır. VWAP ve RVOL bu yüzden IEX
 * hacmiyle ağırlıklandırılır — oransal karşılaştırmalar (RVOL) için yeterli,
 * ama mutlak hacim değerleri borsa toplamı değildir.
 */

export const ALPACA_DATA_URL = 'https://data.alpaca.markets/v2';
export const ALPACA_CLOCK_URL = 'https://paper-api.alpaca.markets/v2/clock';
export const SOX_SYMBOLS = ['SOXX', 'QQQ', 'NVDA', 'AVGO', 'SOXL', 'SOXS'];

export function alpacaConfigured(env = process.env) {
  return Boolean(env.APCA_API_KEY_ID && env.APCA_API_SECRET_KEY);
}

const finite = (value) => typeof value === 'number' && Number.isFinite(value);

async function alpacaGet(url, { env, fetchImpl, signal }) {
  const response = await fetchImpl(url, {
    headers: {
      'APCA-API-KEY-ID': env.APCA_API_KEY_ID,
      'APCA-API-SECRET-KEY': env.APCA_API_SECRET_KEY,
      Accept: 'application/json',
    },
    signal,
  });
  if (!response.ok) {
    const error = new Error(`Alpaca isteği başarısız (HTTP ${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

function normalizeBar(raw) {
  const t = Date.parse(raw?.t);
  const bar = { t, o: Number(raw?.o), h: Number(raw?.h), l: Number(raw?.l), c: Number(raw?.c), v: Number(raw?.v) };
  return [bar.t, bar.o, bar.h, bar.l, bar.c, bar.v].every(finite) ? bar : null;
}

/**
 * Çok sembollü mum isteği. Sayfalama `next_page_token` ile en çok 4 sayfa izlenir.
 * @returns {Promise<Record<string, Array<{t:number,o:number,h:number,l:number,c:number,v:number}>>>}
 */
export async function fetchBars({ symbols, timeframe, start, end, env = process.env, fetchImpl = fetch, signal }) {
  const result = Object.fromEntries(symbols.map((symbol) => [symbol, []]));
  let pageToken = null;
  for (let page = 0; page < 4; page++) {
    const params = new URLSearchParams({
      symbols: symbols.join(','), timeframe, start: new Date(start).toISOString(),
      limit: '10000', feed: 'iex', adjustment: 'raw', sort: 'asc',
    });
    if (end) params.set('end', new Date(end).toISOString());
    if (pageToken) params.set('page_token', pageToken);
    const body = await alpacaGet(`${ALPACA_DATA_URL}/stocks/bars?${params}`, { env, fetchImpl, signal });
    for (const [symbol, bars] of Object.entries(body?.bars ?? {})) {
      if (!result[symbol]) continue;
      for (const raw of bars ?? []) {
        const bar = normalizeBar(raw);
        if (bar) result[symbol].push(bar);
      }
    }
    pageToken = body?.next_page_token;
    if (!pageToken) break;
  }
  for (const list of Object.values(result)) list.sort((a, b) => a.t - b.t);
  return result;
}

/**
 * Anlık görüntü: son işlem fiyatı + zamanı ve önceki günlük kapanış.
 * @returns {Promise<Record<string, {price:number|null, priceTime:number|null, prevClose:number|null}>>}
 */
export async function fetchSnapshots({ symbols, env = process.env, fetchImpl = fetch, signal }) {
  const params = new URLSearchParams({ symbols: symbols.join(','), feed: 'iex' });
  const body = await alpacaGet(`${ALPACA_DATA_URL}/stocks/snapshots?${params}`, { env, fetchImpl, signal });
  // Uç nokta sembol anahtarlı nesne döner; bazı sürümler `snapshots` altına sarar.
  const source = body?.snapshots ?? body ?? {};
  const result = {};
  for (const symbol of symbols) {
    const snapshot = source[symbol];
    const price = Number(snapshot?.latestTrade?.p);
    const priceTime = Date.parse(snapshot?.latestTrade?.t);
    const prevClose = Number(snapshot?.prevDailyBar?.c);
    result[symbol] = {
      price: finite(price) && price > 0 ? price : null,
      priceTime: finite(priceTime) ? priceTime : null,
      prevClose: finite(prevClose) && prevClose > 0 ? prevClose : null,
    };
  }
  return result;
}

/** Alpaca piyasa saati (resmi tatil/olağanüstü kapanış teyidi). */
export async function fetchMarketClock({ env = process.env, fetchImpl = fetch, signal }) {
  const body = await alpacaGet(ALPACA_CLOCK_URL, { env, fetchImpl, signal });
  return { isOpen: body?.is_open === true, nextOpen: body?.next_open ?? null, nextClose: body?.next_close ?? null };
}
