/**
 * PortföyAI canlı veri sunucusu (lokal, ücretsiz).
 *
 * Yahoo Finance üzerinden ABD (NASDAQ/NYSE) ve BIST hisseleri için
 * gecikmeli fiyat + haber verisi çeker. API anahtarı gerektirmez.
 *
 * - /api/quotes?symbols=AAPL,THYAO.IS   → anlık fiyat/değişim (5 dk önbellek)
 * - /api/news?symbols=AAPL,ASELS.IS     → sembol bazlı haberler (15 dk önbellek)
 * - /api/fx                             → USD/TRY ve EUR/TRY kurları
 * - /api/status                         → sunucu durumu + izlenen semboller
 *
 * Bir kez istenen her sembol "izlenen" listesine eklenir ve cron her
 * 15 dakikada bir arka planda yeniler; haberler diske birikir (gözden
 * haber kaçmaz). Çalıştırma: `npm run server`
 */
import express from 'express';
import accountHandler from '../api/account.js';
import cors from 'cors';
import cron from 'node-cron';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import YahooFinance from 'yahoo-finance2';
import {
  mapQuote,
  fetchNewsForSymbolRaw,
  addTurkishTitles,
  mapExchangeToMarket,
  SECTOR_TR,
  FX_SYMBOLS,
  computePeriodChanges,
} from './marketData.js';
import { getCompanyFilings, getInstitutionalMoves, INSTITUTIONAL_MANAGERS } from './secData.js';
import { getMacroCalendar } from './macroCalendar.js';
import { getMarketIntelligence } from './marketIntelligence.js';

const yahooFinance = new YahooFinance({ suppressNotices: ['yahooSurvey'] });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');
const TRACKED_FILE = path.join(DATA_DIR, 'tracked-symbols.json');
const NEWS_FILE = path.join(DATA_DIR, 'news-store.json');

const PORT = process.env.PORT || 8787;
const QUOTE_TTL_MS = 5 * 60 * 1000;
const NEWS_TTL_MS = 15 * 60 * 1000;

fs.mkdirSync(DATA_DIR, { recursive: true });

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

/** Bir kez sorgulanan semboller kalıcı izleme listesine girer (cron yeniler). */
const tracked = new Set(readJson(TRACKED_FILE, []));
function trackSymbols(symbols) {
  let changed = false;
  for (const s of symbols) {
    if (s && !tracked.has(s)) {
      tracked.add(s);
      changed = true;
    }
  }
  if (changed) writeJson(TRACKED_FILE, [...tracked]);
}

// ---- Fiyatlar -------------------------------------------------------------

const quoteCache = new Map(); // symbol -> { data, fetchedAt }

async function fetchQuotes(symbols, { force = false } = {}) {
  const now = Date.now();
  const stale = symbols.filter((s) => {
    const hit = quoteCache.get(s);
    return force || !hit || now - hit.fetchedAt > QUOTE_TTL_MS;
  });

  if (stale.length > 0) {
    try {
      const results = await yahooFinance.quote(stale);
      const list = Array.isArray(results) ? results : [results];
      for (const q of list) {
        quoteCache.set(q.symbol, { data: mapQuote(q), fetchedAt: now });
      }
    } catch (err) {
      console.error('[quotes] hata:', err.message);
    }
  }

  return symbols
    .map((s) => quoteCache.get(s))
    .filter(Boolean)
    .map((hit) => ({ ...hit.data, fetchedAt: hit.fetchedAt }));
}

// ---- Haberler ---------------------------------------------------------------

// newsStore: { [symbol]: Article[] } — diske yazılır, eskiler birikir.
const newsStore = readJson(NEWS_FILE, {});
const newsFetchedAt = new Map(); // symbol -> ts

async function fetchNewsForSymbol(symbol, { force = false } = {}) {
  const now = Date.now();
  const last = newsFetchedAt.get(symbol) ?? 0;
  if (!force && now - last < NEWS_TTL_MS) return newsStore[symbol] ?? [];

  try {
    const fresh = await fetchNewsForSymbolRaw(yahooFinance, symbol);
    const existing = newsStore[symbol] ?? [];
    const known = new Set(existing.map((a) => a.id));
    // Yalnızca yeni makaleler çevrilir; eskiler silinmez (en fazla 200 kayıt)
    const freshNew = await addTurkishTitles(
      fresh.filter((a) => !known.has(a.id)),
      symbol
    );
    newsStore[symbol] = [...freshNew, ...existing].slice(0, 200);
    newsFetchedAt.set(symbol, now);
    writeJson(NEWS_FILE, newsStore);
  } catch (err) {
    console.error(`[news] ${symbol} hata:`, err.message);
  }
  return newsStore[symbol] ?? [];
}

// ---- HTTP API ---------------------------------------------------------------

const app = express();
// Yerel sunucuya yalnızca Vite geliştirme origin'i erişir; service_role ile
// çalışan accountHandler da bu sunucuya bağlı olduğundan CORS geniş bırakılmaz.
app.use(cors({ origin: process.env.DEV_CLIENT_ORIGIN || 'http://localhost:5173' }));
const regularJson = express.json({limit:'64kb'}), tradeJson = express.json({limit:'4mb'});
app.use((req,res,next) => (req.path === '/api/trade/ingest' || (req.path === '/api/account' && req.query.feature === 'trade' && req.query.action === 'ingest') ? tradeJson : regularJson)(req,res,next));
app.all('/api/account', accountHandler);
for (const [path, feature, action] of [
  ['/api/trade','trade','state'], ['/api/trade/preferences','trade','preferences'], ['/api/trade/ingest','trade','ingest'],
  ['/api/hedge-radar','hedge','state'], ['/api/hedge-radar/refresh','hedge','refresh'],
  ['/api/notifications/subscribe','automation','push'], ['/api/notifications/trigger','hedge','trigger'],
]) app.all(path, (req,res) => accountHandler({method:req.method,headers:req.headers,body:req.body,query:{feature,action}},res));
// SOX tarayıcısı dryRun/at sorgu parametrelerini korur (Vercel rewrite davranışıyla aynı).
app.all('/api/cron/sox-scanner', (req,res) => accountHandler({method:req.method,headers:req.headers,body:req.body,query:{...req.query,feature:'sox',action:'scan'}},res));

function parseSymbols(req) {
  return String(req.query.symbols ?? '')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
}

app.get('/api/quotes', async (req, res) => {
  const symbols = parseSymbols(req);
  if (symbols.length === 0) return res.status(400).json({ error: 'symbols parametresi gerekli' });
  trackSymbols(symbols);
  res.json({ quotes: await fetchQuotes(symbols) });
});

app.get('/api/history', async (req, res) => {
  const symbols = parseSymbols(req);
  if (symbols.length === 0) return res.status(400).json({ error: 'symbols parametresi gerekli' });
  const range = String(req.query.range ?? '1mo');
  try {
    const changes = await computePeriodChanges(yahooFinance, symbols, range);
    res.json({ changes, range });
  } catch (err) {
    console.error('[history]', err.message);
    res.status(502).json({ error: 'Geçmiş veri alınamadı' });
  }
});

app.get('/api/fx', async (_req, res) => {
  const quotes = await fetchQuotes(FX_SYMBOLS);
  const rates = {};
  for (const q of quotes) {
    if (q.symbol === 'USDTRY=X') rates.USD = q.price;
    if (q.symbol === 'EURTRY=X') rates.EUR = q.price;
  }
  res.json({ rates, fetchedAt: quotes[0]?.fetchedAt ?? null });
});

app.get('/api/news', async (req, res) => {
  // An empty user portfolio must still get a real, broad normal-news feed.
  const requested = parseSymbols(req);
  const symbols = (requested.length ? requested : [...tracked].length ? [...tracked] : ['AAPL', 'MSFT', 'THYAO.IS']).slice(0, 25);
  trackSymbols(symbols);
  const perSymbol = await Promise.all(symbols.map((s) => fetchNewsForSymbol(s)));
  // Sembol bazlı listeler tek akışta birleştirilir, link bazında teklenir
  const seen = new Set();
  const articles = perSymbol
    .flat()
    .filter((a) => (seen.has(a.id) ? false : (seen.add(a.id), true)))
    .sort((a, b) => new Date(b.publishedAt ?? 0) - new Date(a.publishedAt ?? 0));
  res.json({ articles });
});

// ---- Sembol arama + profil (form otomatik doldurma) -------------------------

/**
 * Hisse kodu/isim araması: "MP" yazınca MPWR gibi eşleşmeleri döndürür.
 * Hem ABD hem BIST sembollerini kapsar.
 */
app.get('/api/search', async (req, res) => {
  const q = String(req.query.q ?? '').trim();
  if (q.length < 1) return res.json({ results: [] });

  try {
    const result = await yahooFinance.search(q, { quotesCount: 10, newsCount: 0 });
    const results = (result.quotes ?? [])
      .filter((item) => item.symbol && (item.quoteType === 'EQUITY' || item.quoteType === 'ETF'))
      .map((item) => ({
        symbol: item.symbol,
        ticker: item.symbol.replace(/\.IS$/, ''),
        name: item.shortname ?? item.longname ?? item.symbol,
        market: mapExchangeToMarket(item.symbol, item.exchDisp),
        quoteType: item.quoteType,
      }))
      // BIST ve ABD pazarları öncelikli, diğer borsalar sona
      .sort((a, b) => {
        const rank = (m) => (['BIST', 'NASDAQ', 'NYSE'].includes(m) ? 0 : 1);
        return rank(a.market) - rank(b.market);
      });
    res.json({ results });
  } catch (err) {
    console.error('[search] hata:', err.message);
    res.json({ results: [] });
  }
});

/**
 * Seçilen sembol için form doldurma profili: güncel fiyat, para birimi,
 * şirket adı, pazar ve (varsa) Türkçeleştirilmiş sektör.
 */
app.get('/api/profile', async (req, res) => {
  const symbol = String(req.query.symbol ?? '').trim().toUpperCase();
  if (!symbol) return res.status(400).json({ error: 'symbol parametresi gerekli' });
  trackSymbols([symbol]);

  try {
    const q = await yahooFinance.quote(symbol);
    let sector = '';
    try {
      const summary = await yahooFinance.quoteSummary(symbol, { modules: ['assetProfile'] });
      const rawSector = summary.assetProfile?.sector;
      sector = SECTOR_TR[rawSector] ?? rawSector ?? '';
    } catch {
      // sektör bilgisi opsiyonel; bulunamazsa boş bırak
    }

    res.json({
      profile: {
        symbol: q.symbol,
        ticker: q.symbol.replace(/\.IS$/, ''),
        company: q.longName ?? q.shortName ?? q.symbol,
        market: mapExchangeToMarket(q.symbol, q.fullExchangeName),
        currency: q.currency ?? (q.symbol.endsWith('.IS') ? 'TRY' : 'USD'),
        currentPrice: q.regularMarketPrice ?? null,
        dailyChangePercent:
          typeof q.regularMarketChangePercent === 'number'
            ? Number(q.regularMarketChangePercent.toFixed(2))
            : null,
        sector,
      },
    });
  } catch (err) {
    console.error('[profile] hata:', err.message);
    res.status(404).json({ error: 'Sembol bulunamadı' });
  }
});

// ---- Araştırma merkezi ----------------------------------------------------

app.get('/api/sec-filings', async (req, res) => {
  const symbol = String(req.query.symbol ?? '').trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9.\-]{0,14}$/.test(symbol)) {
    return res.status(400).json({ error: 'Geçerli bir ABD hisse kodu gerekli.' });
  }
  try {
    const forms = String(req.query.forms ?? '10-K,10-Q,8-K').split(',').map((value) => value.trim());
    res.json(await getCompanyFilings(symbol, { forms, limit: req.query.limit }));
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

app.get('/api/institutional', async (req, res) => {
  const manager = String(req.query.manager ?? '');
  if (!manager) return res.json({ managers: INSTITUTIONAL_MANAGERS });
  try {
    res.json(await getInstitutionalMoves(manager, { limit: req.query.limit }));
  } catch (error) {
    res.status(502).json({ error: error.message, managers: INSTITUTIONAL_MANAGERS });
  }
});

app.get('/api/macro-calendar', async (req, res) => {
  try {
    res.json(await getMacroCalendar({ days: req.query.days }));
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

app.get('/api/market-intelligence', async (req, res) => {
  const symbols = parseSymbols(req).slice(0, 20);
  if (symbols.length === 0) return res.status(400).json({ error: 'symbols parametresi gerekli' });
  try {
    res.json(
      await getMarketIntelligence(yahooFinance, symbols, {
        includeOptions: String(req.query.options ?? 'true') !== 'false',
      })
    );
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

app.get('/api/status', (_req, res) => {
  res.json({
    ok: true,
    trackedSymbols: [...tracked],
    cachedQuotes: quoteCache.size,
    newsSymbols: Object.keys(newsStore).length,
    uptimeSeconds: Math.round(process.uptime()),
  });
});

// ---- Arka plan yenileme (7/24) ----------------------------------------------

async function refreshAll() {
  const symbols = [...tracked];
  if (symbols.length === 0) return;
  console.log(`[cron] ${symbols.length} sembol yenileniyor...`);
  await fetchQuotes([...symbols, ...FX_SYMBOLS], { force: true });
  for (const s of symbols) {
    await fetchNewsForSymbol(s, { force: true });
  }
  console.log('[cron] tamamlandı.');
}

// Her 15 dakikada bir izlenen sembollerin fiyat + haberlerini tazele
cron.schedule('*/15 * * * *', refreshAll);

app.listen(PORT, () => {
  console.log(`PortföyAI veri sunucusu: http://localhost:${PORT}`);
  console.log(`İzlenen sembol sayısı: ${tracked.size}`);
  refreshAll();
});
