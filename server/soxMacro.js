/**
 * ABD yüksek etkili makro veri takvimi (Forex Factory haftalık JSON).
 *
 * KRİTİK: Kaynak IP engeli uygular. Bu yüzden cron her dakika çalışsa da
 * kaynağa yalnızca önbellek 12 saatten eskiyse gidilir ve iki deneme arasında
 * (başarılı ya da başarısız) en az 12 saat bulunur → günde en fazla 2 istek.
 * Önbellek mevcut `monitor_status` tablosunda tek satırdır; yeni tablo gerekmez.
 */
import { checked } from './automationDb.js';

export const FF_CALENDAR_URL = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';
export const MACRO_CACHE_ID = 'sox-macro-calendar';
export const MACRO_REFRESH_MS = 12 * 60 * 60_000;

/** Yalnızca country=USD ve impact=High kayıtları, zamana göre sıralı. */
export function filterHighImpactUsd(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => item?.country === 'USD' && item?.impact === 'High')
    .map((item) => ({
      title: String(item.title ?? 'ABD verisi').slice(0, 120),
      time: Number.isFinite(Date.parse(item.date)) ? new Date(Date.parse(item.date)).toISOString() : null,
      forecast: item.forecast ? String(item.forecast).slice(0, 20) : null,
      previous: item.previous ? String(item.previous).slice(0, 20) : null,
    }))
    .filter((item) => item.time)
    .sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
}

export function macroRefreshDue(cache, nowMs) {
  const lastAttempt = Date.parse(cache?.lastAttemptAt ?? cache?.fetchedAt ?? '');
  return !Number.isFinite(lastAttempt) || nowMs - lastAttempt >= MACRO_REFRESH_MS;
}

/**
 * Önbellekten okur; gerekiyorsa (12 saat kuralı) tek bir yenileme yapar.
 * Hata durumunda eski önbellekle devam eder — takvim hatası taramayı düşürmez.
 * @returns {Promise<{events:Array, fetchedAt:string|null, status:'fresh'|'stale'|'unavailable', refreshed:boolean, error?:string}>}
 */
export async function loadMacroCalendar(sb, { now = Date.now(), fetchImpl = fetch, signal, allowRefresh = true } = {}) {
  const row = checked(await sb.from('monitor_status').select('data').eq('id', MACRO_CACHE_ID).maybeSingle());
  const cache = row?.data ?? null;
  const summarize = (data, refreshed) => {
    const fetchedAt = data?.fetchedAt ?? null;
    const age = now - Date.parse(fetchedAt ?? '');
    return {
      events: Array.isArray(data?.events) ? data.events : [],
      fetchedAt,
      status: !fetchedAt ? 'unavailable' : age <= MACRO_REFRESH_MS * 2 ? 'fresh' : 'stale',
      refreshed,
      ...(data?.error ? { error: data.error } : {}),
    };
  };
  if (!allowRefresh || !macroRefreshDue(cache, now)) return summarize(cache, false);

  const attemptAt = new Date(now).toISOString();
  try {
    const response = await fetchImpl(FF_CALENDAR_URL, {
      headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (compatible; PortfoyRadar/1.0)' },
      signal,
    });
    if (!response.ok) throw new Error(`Takvim kaynağı HTTP ${response.status} döndü.`);
    const events = filterHighImpactUsd(await response.json());
    const data = { events, fetchedAt: attemptAt, lastAttemptAt: attemptAt, source: 'forexfactory' };
    checked(await sb.from('monitor_status').upsert({ id: MACRO_CACHE_ID, updated_at: attemptAt, data }));
    return summarize(data, true);
  } catch (error) {
    // Başarısız deneme de kaydedilir: 12 saat dolmadan kaynağa yeniden gidilmez.
    const data = { ...(cache ?? {}), lastAttemptAt: attemptAt, error: String(error?.message ?? error).slice(0, 160) };
    try { checked(await sb.from('monitor_status').upsert({ id: MACRO_CACHE_ID, updated_at: attemptAt, data })); } catch { /* bir sonraki tur */ }
    return summarize(data, false);
  }
}

/** Bugünkü (ET) olaylar ve önümüzdeki olaylar — bildirim ve arayüz için. */
export function upcomingMacroEvents(events, nowMs, { limit = 6 } = {}) {
  return (events ?? [])
    .filter((event) => Date.parse(event.time) >= nowMs - 15 * 60_000)
    .slice(0, limit);
}
