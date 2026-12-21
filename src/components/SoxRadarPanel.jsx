import { useEffect, useState } from 'react';
import { AlertTriangle, ArrowDownRight, ArrowUpRight, CalendarClock, CircleCheck, CircleX, Gauge, Loader2, Radar, RefreshCw } from 'lucide-react';
import { fetchSoxRadarState } from '../services/soxRadar.js';
import { formatTsi, getSessionPhase, PHASE_LABELS, sessionTimeline } from '../utils/soxSession.js';
import NotificationSettings from './NotificationSettings.jsx';

const PHONE_TOPICS = ['sox'];
const POLL_MS = 30_000;
const panel = 'rounded-xl border border-navy-700 bg-navy-900 p-4 sm:p-5';
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const num = (value, digits = 2) => (finite(Number(value)) && value !== null
  ? Number(value).toLocaleString('tr-TR', { minimumFractionDigits: digits, maximumFractionDigits: digits }) : '—');
const pct = (value) => (finite(value) ? `${value >= 0 ? '+' : '−'}%${num(Math.abs(value))}` : '—');
const PHASE_TONE = {
  PRIME_HUNTING: 'bg-gain/10 text-gain', MIDDAY_CHOP: 'bg-amber-400/10 text-amber-400',
  MACRO_LOCKOUT: 'bg-loss/10 text-loss', ORB_RECORDING: 'bg-accent/10 text-accent', EOD_EXIT_ALERT: 'bg-loss/10 text-loss',
};

const OUTCOMES = {
  tp1: ['Hedefe ulaştı', 'bg-gain/10 text-gain'], stop: ['Stop oldu', 'bg-loss/10 text-loss'],
  eod: ['Kapanışta çıktı', 'bg-accent/10 text-accent'], no_data: ['Veri yok', 'bg-navy-800 text-slate-400'],
};
const MIN_SAMPLE = 30;

function Outcome({ value }) {
  const [label, tone] = OUTCOMES[value?.status] ?? ['Takipte', 'bg-amber-400/10 text-amber-400'];
  return <><span className={`inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ${tone}`}>{label}</span>
    {finite(value?.returnPct) && <p className={`mt-1 text-xs tabular-nums ${value.returnPct > 0 ? 'text-gain' : 'text-loss'}`}>{pct(value.returnPct)}{value.exitAt ? <span className="text-slate-500"> · {formatTsi(value.exitAt)}</span> : null}</p>}</>;
}

function Performance({ data }) {
  if (!data) return null;
  return <div className="mb-4 space-y-3 rounded-lg border border-navy-700 bg-navy-850 p-3">
    {data.resolved > 0 ? <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      <Metric label="Sonuçlanan sinyal" value={data.resolved} hint={[data.open && `${data.open} takipte`, data.noData && `${data.noData} veri yok`].filter(Boolean).join(' · ') || undefined} />
      <Metric label="Kazanan" value={`%${data.winRatePct}`} hint={`${data.wins} / ${data.resolved}`} />
      <Metric label="Ortalama sonuç" value={pct(data.averageNetPct)} tone={data.averageNetPct > 0 ? 'text-gain' : 'text-loss'} hint={`sinyal başına, %${num(data.costPct, 1)} maliyet düşülmüş`} />
      <Metric label="Hedef / Stop / Kapanış" value={`${data.tp1} / ${data.stop} / ${data.eod}`} />
    </dl> : <p className="text-sm text-slate-400">Henüz sonuçlanan sinyal yok.</p>}
    {data.resolved > 0 && data.resolved < MIN_SAMPLE && <p className="text-xs text-amber-400">{data.resolved} sinyal, güvenilir bir başarı oranı için az.</p>}
    <p className="text-[11px] leading-relaxed text-slate-500">Sonuç hesabı: sinyal fiyatından alınır; TP1, stop ya da kapanışa 10 dk kala çıkılır, hangisi önce gelirse. Aynı dakikada ikisi de görülürse stop sayılır. Gerçek alım satım değil, model takibidir.</p>
  </div>;
}

function Metric({ label, value, tone = 'text-ink', hint }) {
  return <div><dt className="text-xs text-slate-400">{label}</dt><dd className={`mt-1 text-sm font-semibold tabular-nums ${tone}`}>{value}</dd>{hint && <p className="mt-0.5 text-[11px] text-slate-500">{hint}</p>}</div>;
}

function OrbBand({ orb, price }) {
  if (!orb) return <p className="text-xs text-slate-400">Açılış bandı 09:30–09:45 ET (ilk 15 dk) sonunda kesinleşir.</p>;
  const span = orb.high - orb.low;
  const pad = Math.max(span * 0.6, 0.01);
  const min = orb.low - pad;
  const max = orb.high + pad;
  const pos = (value) => `${Math.min(100, Math.max(0, ((value - min) / (max - min)) * 100))}%`;
  const location = !finite(price) ? 'Fiyat bekleniyor' : price > orb.high ? 'Bandın üzerinde' : price < orb.low ? 'Bandın altında' : 'Bant içinde';
  return <div>
    <div className="flex items-center justify-between text-xs text-slate-400"><span>15 dk açılış bandı{orb.final ? '' : ' (kayıtta)'}</span><span className="font-medium text-ink">{location}</span></div>
    <div className="relative mt-3 h-2.5 rounded-full bg-navy-800" aria-hidden="true">
      <div className="absolute inset-y-0 rounded-full bg-accent/25" style={{ left: pos(orb.low), right: `calc(100% - ${pos(orb.high)})` }} />
      {finite(price) && <div className="absolute -top-1 h-4.5 w-1 -translate-x-1/2 rounded-full bg-ink" style={{ left: pos(price) }} />}
    </div>
    <div className="mt-2 flex justify-between text-xs tabular-nums text-slate-400"><span>orb_low {num(orb.low)}</span><span>orb_high {num(orb.high)}</span></div>
  </div>;
}

function ScoreBar({ title, ticker, data, threshold, tone }) {
  const score = data?.score ?? 0;
  const passing = threshold && score >= threshold && data?.trigger;
  return <div className="space-y-2">
    <div className="flex items-baseline justify-between gap-2"><p className="text-sm font-medium text-ink">{title} <span className="text-xs text-slate-400">({ticker})</span></p><p className={`text-lg font-semibold tabular-nums ${passing ? tone.text : 'text-ink'}`}>{score}<span className="text-xs font-normal text-slate-400">/100</span></p></div>
    <div className="relative h-2.5 rounded-full bg-navy-800" role="meter" aria-label={`${title} confluence puanı`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={score}>
      <div className={`absolute inset-y-0 left-0 rounded-full ${tone.bar}`} style={{ width: `${score}%` }} />
      {threshold && <div className="absolute -top-1 h-4.5 w-0.5 bg-slate-400" style={{ left: `${threshold}%` }} title={`Eşik ${threshold}`} />}
    </div>
    <ul className="space-y-1 text-xs">
      {(data?.prerequisites ?? []).map((item) => <li key={item.id} className={`flex items-center gap-1.5 ${item.ok ? 'text-slate-300' : 'text-slate-500'}`}>{item.ok ? <CircleCheck size={13} className="text-gain" /> : <CircleX size={13} className="text-slate-500" />}{item.label}</li>)}
      <li className={`flex items-center gap-1.5 ${data?.trigger ? 'text-slate-300' : 'text-slate-500'}`}>{data?.trigger ? <CircleCheck size={13} className="text-gain" /> : <CircleX size={13} className="text-slate-500" />}{data?.trigger?.label ?? 'Tetikleyici bekleniyor (kırılım / geri çekilme)'}</li>
    </ul>
    {(data?.components ?? []).length > 0 && <p className="text-[11px] leading-relaxed text-slate-500">{data.components.map((item) => `${item.label} +${item.points}`).join(' · ')}</p>}
  </div>;
}

function Alignment({ label, data }) {
  const above = finite(data?.price) && finite(data?.vwap) ? data.price > data.vwap : null;
  return <li className="flex items-center justify-between gap-3 border-t border-navy-700 py-2.5 first:border-t-0 first:pt-0">
    <div><p className="text-sm font-medium text-ink">{label}</p><p className="text-xs tabular-nums text-slate-400">{num(data?.price)} · VWAP {num(data?.vwap)}</p></div>
    <div className="text-right"><span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${above === null ? 'bg-navy-800 text-slate-400' : above ? 'bg-gain/10 text-gain' : 'bg-loss/10 text-loss'}`}>{above === null ? 'Veri yok' : above ? <><ArrowUpRight size={13} />VWAP üstü</> : <><ArrowDownRight size={13} />VWAP altı</>}</span><p className={`mt-1 text-xs tabular-nums ${finite(data?.changePct) && data.changePct < 0 ? 'text-loss' : 'text-gain'}`}>{pct(data?.changePct)}</p></div>
  </li>;
}

export default function SoxRadarPanel() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [reload, setReload] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let active = true;
    let timer;
    let controller;
    async function load() {
      if (!active || document.visibilityState === 'hidden') return;
      clearTimeout(timer);
      controller = new AbortController();
      setLoading(true);
      try {
        const next = await fetchSoxRadarState({ signal: controller.signal });
        if (active) { setData(next); setError(''); }
      } catch (e) {
        if (active && !controller.signal.aborted) setError(e.message || 'Radar verisi alınamadı.');
      } finally {
        if (active) { setLoading(false); timer = setTimeout(load, POLL_MS); }
      }
    }
    function visibility() { if (document.visibilityState === 'visible') load(); else { clearTimeout(timer); controller?.abort(); } }
    load();
    const clock = setInterval(() => setNow(Date.now()), 1000);
    document.addEventListener('visibilitychange', visibility);
    return () => { active = false; clearTimeout(timer); clearInterval(clock); controller?.abort(); document.removeEventListener('visibilitychange', visibility); };
  }, [reload]);

  const macroEvents = data?.macro?.upcoming ?? [];
  const live = getSessionPhase(now, { macroEvents });
  const state = data?.state;
  // Seans dışında son seansın görüntüsü tarihiyle birlikte gösterilir.
  const snapshot = state?.last_snapshot?.soxx ? state.last_snapshot : null;
  const snapshotIsToday = state?.trading_date === live.tradingDate;
  const updatedAt = Date.parse(state?.updated_at ?? '');
  const scannerStale = live.scannerActive && live.minuteOfDay >= 9 * 60 + 30 && (!Number.isFinite(updatedAt) || now - updatedAt > 3 * 60_000);
  const threshold = live.rule?.minScore ?? null;
  const timeline = sessionTimeline(live.tradingDate);
  const signals = data?.signals ?? [];

  return <div className="space-y-5">
    <section className={`${panel} space-y-4`} aria-label="SOXL / SOXS radar özeti">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-accent"><Radar size={15} /> SOXX referanslı · 3x kaldıraç</p>
          <h3 className="text-xl font-semibold tracking-tight text-ink">SOXL / SOXS Gün İçi Radar</h3>
          <p className="mt-1 max-w-2xl text-sm text-slate-400">İndikatörler yalnızca SOXX üzerinde, kapanmış 5 dk mumlarla hesaplanır; SOXL/SOXS fiyatı yalnız giriş ve stop seviyeleri içindir.</p>
        </div>
        <div className="rounded-xl border border-navy-700 bg-navy-850 px-4 py-3 text-right">
          <span className={`inline-flex rounded-full px-2.5 py-1 text-xs font-semibold ${PHASE_TONE[live.phase] ?? 'bg-navy-800 text-slate-300'}`}>{live.label}</span>
          <p className="mt-2 text-2xl font-semibold tabular-nums text-ink">{formatTsi(now, { withSeconds: true })}<span className="ml-1 text-xs font-normal text-slate-400">TSİ</span></p>
          {threshold && <p className="text-xs text-slate-400">Sinyal eşiği ≥ {threshold}{live.rule?.minRvol ? ` · RVOL ≥ ${num(live.rule.minRvol, 1)}x` : ''}</p>}
        </div>
      </div>
      {live.lockoutEvent && <p role="status" className="flex items-start gap-2 rounded-lg border border-loss/30 bg-loss/5 p-3 text-sm text-loss"><AlertTriangle size={16} className="mt-0.5 shrink-0" />Makro kilit: {live.lockoutEvent.title} ({formatTsi(live.lockoutEvent.time)} TSİ) ±15 dk boyunca sinyal üretilmez.</p>}
      {data && !data.configured?.alpaca && <p className="rounded-lg border border-amber-400/30 bg-amber-400/5 p-3 text-sm text-amber-400">Alpaca veri anahtarları sunucuda tanımlı değil (APCA_API_KEY_ID / APCA_API_SECRET_KEY). Kurulum: TRADE_SETUP.md → SOXL/SOXS Radar.</p>}
      {scannerStale && data?.configured?.alpaca && <p className="rounded-lg border border-amber-400/30 bg-amber-400/5 p-3 text-sm text-amber-400">Seans açık ama tarayıcı son 3 dakikada çalışmadı. cron-job.org görevini ve CRON_SECRET başlığını kontrol et.</p>}
      {snapshot?.scanError && <p className="rounded-lg border border-loss/30 bg-loss/5 p-3 text-sm text-loss">Son taramada veri alınamadı ({formatTsi(snapshot.scanError.at)} TSİ): {snapshot.scanError.message}</p>}
      {error && <p role="alert" className="rounded-lg border border-loss/30 bg-loss/5 p-3 text-sm text-loss">{error}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
        <span>Son tarama: {Number.isFinite(updatedAt) ? `${formatTsi(updatedAt, { withDate: true, withSeconds: true })} TSİ` : 'henüz yok'} · Veri: Alpaca IEX (ücretsiz)</span>
        <button type="button" onClick={() => setReload((value) => value + 1)} disabled={loading} className="flex items-center gap-2 rounded-lg border border-navy-700 px-3 py-1.5 text-xs text-slate-300 hover:border-accent/50 disabled:opacity-50"><RefreshCw size={13} className={loading ? 'animate-spin' : ''} />Yenile</button>
      </div>
    </section>

    {!data && !error && <p role="status" className="flex items-center justify-center gap-2 py-8 text-sm text-slate-400"><Loader2 size={18} className="animate-spin" /> Radar yükleniyor…</p>}

    {snapshot && !snapshotIsToday && <p className="text-xs text-slate-500">Son seans görüntüsü: {state.trading_date} · bugünkü tarama başlayınca güncellenir.</p>}
    {data && (snapshot ? <div className="grid gap-4 lg:grid-cols-3">
      <section className={`${panel} space-y-4`} aria-label="SOXX referans göstergeleri">
        <div className="flex items-baseline justify-between"><h4 className="font-semibold text-ink">SOXX</h4><p className="text-2xl font-semibold tabular-nums text-ink">{num(snapshot.soxx?.price)}</p></div>
        <dl className="grid grid-cols-3 gap-3">
          <Metric label="VWAP" value={num(snapshot.soxx?.vwap)} tone={finite(snapshot.soxx?.price) && finite(snapshot.soxx?.vwap) ? (snapshot.soxx.price >= snapshot.soxx.vwap ? 'text-gain' : 'text-loss') : 'text-ink'} />
          <Metric label="RSI(14)" value={num(snapshot.soxx?.rsi, 1)} />
          <Metric label="RVOL" value={finite(snapshot.soxx?.rvol) ? `${num(snapshot.soxx.rvol)}x` : '—'} />
          <Metric label="ATR(14)" value={num(snapshot.soxx?.atr, 3)} />
          <Metric label="Günlük" value={pct(snapshot.soxx?.changePct)} tone={snapshot.soxx?.changePct < 0 ? 'text-loss' : 'text-gain'} />
          <Metric label="Son 5 dk mum" value={snapshot.soxx?.lastBarAt ? formatTsi(Date.parse(snapshot.soxx.lastBarAt) + 5 * 60_000) : '—'} hint="kapanış (TSİ)" />
        </dl>
        <OrbBand orb={snapshot.orb} price={snapshot.soxx?.price} />
      </section>
      <section className={panel} aria-label="Yön uyumu">
        <h4 className="mb-3 font-semibold text-ink">Yön uyumu</h4>
        <ul><Alignment label="QQQ" data={snapshot.qqq} /><Alignment label="NVDA" data={snapshot.nvda} /><Alignment label="AVGO" data={snapshot.avgo} /></ul>
        <p className="mt-3 border-t border-navy-700 pt-3 text-xs tabular-nums text-slate-400">SOXL {num(snapshot.soxl?.price)} · SOXS {num(snapshot.soxs?.price)}</p>
      </section>
      <section className={`${panel} space-y-5`} aria-label="Confluence puanları">
        <h4 className="flex items-center gap-2 font-semibold text-ink"><Gauge size={16} /> Confluence</h4>
        <ScoreBar title="Boğa" ticker="SOXL" data={snapshot.bull} threshold={threshold} tone={{ bar: 'bg-gain', text: 'text-gain' }} />
        <ScoreBar title="Ayı" ticker="SOXS" data={snapshot.bear} threshold={threshold} tone={{ bar: 'bg-loss', text: 'text-loss' }} />
      </section>
    </div> : <section className="rounded-xl border border-dashed border-navy-700 p-8 text-center"><Radar size={26} className="mx-auto mb-3 text-slate-500" /><h4 className="font-semibold text-ink">{live.isTradingDay ? 'Bugünün taraması henüz başlamadı' : 'Bugün ABD borsası kapalı'}</h4><p className="mx-auto mt-2 max-w-xl text-sm text-slate-400">Canlı göstergeler seans açılışından ({timeline.find((row) => row.phase === 'ORB_RECORDING')?.start ?? '—'} TSİ) itibaren dakikada bir güncellenir.</p></section>)}

    {data && <div className="grid gap-4 lg:grid-cols-2">
      <section className={panel} aria-label="Seans akışı">
        <h4 className="mb-3 font-semibold text-ink">Seans akışı (TSİ)</h4>
        {timeline.length ? <ol className="space-y-1.5 text-sm">{timeline.map((row) => {
          const current = live.minuteOfDay >= row.startMinute && live.minuteOfDay < row.endMinute;
          return <li key={`${row.phase}-${row.startMinute}`} className={`flex justify-between gap-3 rounded-lg px-2.5 py-1.5 ${current ? 'bg-accent/10 font-medium text-accent' : 'text-slate-300'}`}><span>{PHASE_LABELS[row.phase]}</span><span className="tabular-nums">{row.start}–{row.end}</span></li>;
        })}</ol> : <p className="text-sm text-slate-400">Bugün işlem günü değil.</p>}
        {live.earlyClose && <p className="mt-2 text-xs text-amber-400">Bugün erken kapanış günü.</p>}
      </section>
      <section className={panel} aria-label="Yaklaşan ABD verileri">
        <h4 className="mb-3 flex items-center gap-2 font-semibold text-ink"><CalendarClock size={16} /> Yaklaşan kritik ABD verileri</h4>
        {macroEvents.length ? <ul className="space-y-2">{macroEvents.map((event) => {
          const at = Date.parse(event.time);
          return <li key={`${event.title}-${event.time}`} className="flex items-start justify-between gap-3 border-t border-navy-700 pt-2 text-sm first:border-t-0 first:pt-0"><div><p className="font-medium text-ink">{event.title}</p><p className="text-xs text-slate-400">Kilit {formatTsi(at - 15 * 60_000)}–{formatTsi(at + 15 * 60_000)} TSİ{event.forecast ? ` · Beklenti ${event.forecast}` : ''}</p></div><span className="shrink-0 text-xs tabular-nums text-amber-400">{formatTsi(at, { withDate: true })}</span></li>;
        })}</ul> : <p className="text-sm text-slate-400">{data.macro?.status === 'unavailable' ? 'Takvim önbelleği henüz oluşmadı (ilk tarama turunda günde en fazla 2 kez yenilenir).' : 'Bu hafta kalan yüksek etkili ABD verisi yok.'}</p>}
      </section>
    </div>}

    {data && <section className={panel} aria-label="Sinyal geçmişi">
      <h4 className="mb-3 font-semibold text-ink">Sinyal geçmişi</h4>
      {signals.length > 0 && <Performance data={data.performance} />}
      {signals.length ? <div className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0"><table className="w-full min-w-[840px] text-left text-sm">
        <thead className="text-xs text-slate-400"><tr><th className="whitespace-nowrap pb-2 pr-3 font-medium">Saat (TSİ)</th><th className="whitespace-nowrap pb-2 pr-3 font-medium">Fon</th><th className="whitespace-nowrap pb-2 pr-3 font-medium">Sonuç</th><th className="whitespace-nowrap pb-2 pr-3 font-medium">Skor</th><th className="whitespace-nowrap pb-2 pr-3 font-medium">Giriş bandı</th><th className="whitespace-nowrap pb-2 pr-3 font-medium">Stop</th><th className="whitespace-nowrap pb-2 pr-3 font-medium">TP1 / TP2</th><th className="whitespace-nowrap pb-2 pr-3 font-medium">Gerekçe</th></tr></thead>
        <tbody>{signals.map((row) => <tr key={row.id} className="border-t border-navy-700 align-top">
          <td className="whitespace-nowrap py-2.5 pr-3 tabular-nums text-slate-300">{formatTsi(row.created_at, { withDate: row.trading_date !== live.tradingDate })}</td>
          <td className="whitespace-nowrap py-2.5 pr-3"><span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${row.direction === 'bull' ? 'bg-gain/10 text-gain' : 'bg-loss/10 text-loss'}`}>{row.ticker} AL</span></td>
          <td className="whitespace-nowrap py-2.5 pr-3"><Outcome value={row.outcome} /></td>
          <td className="whitespace-nowrap py-2.5 pr-3 tabular-nums text-ink">{row.score}</td>
          <td className="whitespace-nowrap py-2.5 pr-3 tabular-nums text-ink">{num(row.entry_low)}–{num(row.entry_high)}</td>
          <td className="whitespace-nowrap py-2.5 pr-3 tabular-nums text-loss">{num(row.stop_loss)} <span className="text-xs text-slate-500">(−%{num(row.stop_pct)})</span></td>
          <td className="whitespace-nowrap py-2.5 pr-3 tabular-nums text-gain">{num(row.tp1)} / {num(row.tp2)}</td>
          <td className="min-w-[260px] py-2.5 text-xs leading-relaxed text-slate-400">{row.reason}</td>
        </tr>)}</tbody>
      </table></div> : <p className="text-sm text-slate-400">Henüz sinyal üretilmedi. Eşik: ana pencerelerde ≥ 75, öğle saatinde ≥ 90 ve RVOL ≥ 1,8x.</p>}
    </section>}

    <section className={`${panel} space-y-3`} aria-label="SOX radar bildirimleri">
      <p className="text-xs leading-relaxed text-slate-400">Sinyal, seans hazırlığı ({timeline[0]?.start ?? '—'} / {timeline[1]?.start ?? '—'} TSİ) ve kapanış uyarısı mevcut telefon bildirimi altyapısıyla gelir; bu cihazda “SOXL/SOXS gün içi sinyalleri” konusunu kaydet.</p>
      <NotificationSettings suggestedTopics={PHONE_TOPICS} />
    </section>
    <p className="text-xs leading-relaxed text-slate-500">Bu radar otomatik emir göndermez ve yatırım tavsiyesi değildir. 3x kaldıraçlı fonlar gün içinde sert hareket eder; stop seviyesinde kayma yaşanabilir. Veri IEX akışındandır (konsolide hacmin bir kısmı); VWAP ve RVOL bu hacimle hesaplanır.</p>
  </div>;
}
