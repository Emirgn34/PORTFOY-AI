/**
 * SOXL / SOXS radar API'si — api/account.js üzerinden yönlendirilir
 * (Vercel Hobby 12 fonksiyon sınırı nedeniyle ayrı fonksiyon açılmaz).
 *
 *  GET|POST /api/cron/sox-scanner[?dryRun=true[&at=ISO]]
 *      → feature=sox&action=scan · Authorization: Bearer ${SOX_CRON_SECRET}
 *        (SOX_CRON_SECRET yoksa CRON_SECRET; ayrı anahtar Kalkan'ın sırrını
 *        cron-job.org'a taşımadan kurulum yapılabilsin diye vardır)
 *  GET /api/account?feature=sox&action=state
 *      → oturum açmış kullanıcı (Supabase JWT) için radar durumu
 *
 * Piyasa kapalıyken cron isteği DB'ye ve dış API'lere hiç dokunmadan,
 * yalnızca yerel takvim hesabıyla milisaniyeler içinde yanıtlanır.
 */
import { automationDb } from './automationDb.js';
import { validCronSecret } from './cronAuth.js';
import { getSessionPhase } from '../src/utils/soxSession.js';
import { readSoxRadarState, runSoxScan, SoxConfigError } from './soxScanner.js';

export function soxCronSecret(env) {
  return env.SOX_CRON_SECRET || env.CRON_SECRET;
}

function bearer(req) {
  return /^Bearer (.+)$/.exec(String(req.headers?.authorization ?? ''))?.[1] ?? null;
}

export function createSoxHandler({ getDb = automationDb, scan = runSoxScan, readState = readSoxRadarState, env = process.env, clock = () => Date.now() } = {}) {
  return async function soxHandler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    const action = req.query?.action ?? 'state';

    if (action === 'scan') {
      if (!['GET', 'POST'].includes(req.method)) return res.status(405).json({ error: 'Yöntem desteklenmiyor.' });
      // Yetki her şeyden önce: geçersiz çağrı ne DB'ye ne Alpaca'ya ulaşır.
      if (!validCronSecret(bearer(req), soxCronSecret(env))) return res.status(401).json({ error: 'Geçersiz otomasyon kimliği.' });
      const dryRun = String(req.query?.dryRun ?? '') === 'true';
      const now = clock();
      if (!dryRun) {
        const phase = getSessionPhase(now);
        if (!phase.scannerActive) {
          return res.status(200).json({ status: 'market_closed', tradingDate: phase.tradingDate, phase: phase.phase });
        }
      }
      let sb;
      try { sb = getDb(); } catch { return res.status(503).json({ error: 'Sunucu veri bağlantısı kurulmamış.' }); }
      try {
        const at = dryRun && typeof req.query?.at === 'string' ? req.query.at : null;
        return res.status(200).json(await scan({ sb, env, now, dryRun, at }));
      } catch (error) {
        if (error instanceof SoxConfigError) return res.status(503).json({ error: error.message });
        console.error('[sox-scanner]', error?.message);
        return res.status(503).json({ error: 'SOX taraması tamamlanamadı. SQL kurulumu (20261204_sox_radar.sql) ve veri bağlantısını kontrol edin.' });
      }
    }

    if (action === 'state') {
      if (req.method !== 'GET') return res.status(405).json({ error: 'Yöntem desteklenmiyor.' });
      let sb;
      try { sb = getDb(); } catch { return res.status(503).json({ error: 'Sunucu veri bağlantısı kurulmamış.' }); }
      const token = bearer(req);
      if (!token) return res.status(401).json({ error: 'Oturum açmanız gerekiyor.' });
      const auth = await sb.auth.getUser(token);
      if (auth.error || !auth.data?.user) return res.status(401).json({ error: 'Oturum açmanız gerekiyor.' });
      try {
        return res.status(200).json(await readState(sb, { now: clock(), env }));
      } catch (error) {
        console.error('[sox-radar]', error?.message);
        return res.status(503).json({ error: 'Radar verisi alınamadı. SQL kurulumu (20261204_sox_radar.sql) kontrol edilmeli.' });
      }
    }
    return res.status(400).json({ error: 'Geçersiz radar işlemi.' });
  };
}

export default createSoxHandler();
