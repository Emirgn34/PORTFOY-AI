import { supabase } from './supabaseClient.js';

/** SOXL/SOXS radar durumunu oturum anahtarıyla okur (yalnız okuma; tarama cron'da çalışır). */
export async function fetchSoxRadarState({ signal } = {}) {
  const session = supabase ? (await supabase.auth.getSession()).data.session : null;
  if (!session) throw new Error('Radar için hesabınıza giriş yapın.');
  const timeout = AbortSignal.timeout(12000);
  const combined = signal && AbortSignal.any ? AbortSignal.any([signal, timeout]) : signal ?? timeout;
  const response = await fetch('/api/account?feature=sox&action=state', {
    headers: { Authorization: `Bearer ${session.access_token}` },
    cache: 'no-store',
    signal: combined,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || 'Radar verisi alınamadı.');
  return body;
}
