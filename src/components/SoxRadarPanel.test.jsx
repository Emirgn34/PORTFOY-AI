import { render, screen, within } from '@testing-library/react';
import { vi } from 'vitest';
import SoxRadarPanel from './SoxRadarPanel.jsx';
import { fetchSoxRadarState } from '../services/soxRadar.js';
import { getSessionPhase } from '../utils/soxSession.js';

vi.mock('../services/soxRadar.js', () => ({ fetchSoxRadarState: vi.fn() }));
vi.mock('./NotificationSettings.jsx', () => ({ default: ({ suggestedTopics }) => <p>Cihaz konuları: {suggestedTopics.join(',')}</p> }));

const today = getSessionPhase(Date.now()).tradingDate;
function payload(overrides = {}) {
  return {
    serverTime: new Date().toISOString(), configured: { alpaca: true, cron: true },
    session: { tradingDate: today, phase: 'PRIME_HUNTING' },
    state: {
      trading_date: today, updated_at: new Date().toISOString(), orb_high: 201, orb_low: 199.8, orb_final: true,
      last_snapshot: {
        soxx: { price: 201.4, vwap: 200.6, rsi: 59.4, rvol: 2.1, atr: 0.48, changePct: 0.7, lastBarAt: new Date().toISOString() },
        qqq: { price: 501, vwap: 500, changePct: 0.3 }, nvda: { price: 181, vwap: 180, changePct: 1.2 }, avgo: { price: 329, vwap: 330, changePct: -0.2 },
        soxl: { price: 30.12 }, soxs: { price: 19.8 },
        orb: { high: 201, low: 199.8, final: true },
        bull: { score: 85, trigger: { type: 'orb-break', label: 'Açılış bandı yukarı kırılımı' }, components: [{ label: 'SOXX + QQQ çift VWAP uyumu', points: 30 }],
          prerequisites: [{ id: 'vwap', label: 'SOXX ve QQQ VWAP üzerinde', ok: true }] },
        bear: { score: 0, trigger: null, components: [], prerequisites: [{ id: 'vwap', label: 'SOXX ve QQQ VWAP altında', ok: false }] },
      },
    },
    signals: [{ id: 's1', trading_date: today, direction: 'bull', ticker: 'SOXL', score: 85, entry_low: 30.06, entry_high: 30.18,
      stop_loss: 29.2, stop_pct: 3.1, tp1: 31.5, tp2: 32.4, reason: 'SOXX 15dk açılış bandını 2,1x hacimle yukarı kırdı | QQQ VWAP üzerinde.', created_at: new Date().toISOString() }],
    macro: { status: 'fresh', upcoming: [{ title: 'CPI m/m', time: new Date(Date.now() + 2 * 86_400_000).toISOString() }] },
    ...overrides,
  };
}
beforeEach(() => vi.clearAllMocks());

test('radar SOXX göstergelerini, ORB bandını, yön uyumunu, puanları ve sinyal geçmişini gösterir', async () => {
  fetchSoxRadarState.mockResolvedValue(payload());
  render(<SoxRadarPanel />);
  expect(await screen.findByText('SOXL / SOXS Gün İçi Radar')).toBeInTheDocument();
  expect(screen.getByText('orb_high 201,00')).toBeInTheDocument();
  expect(screen.getByText('Bandın üzerinde')).toBeInTheDocument();
  expect(screen.getByRole('meter', { name: 'Boğa confluence puanı' })).toHaveAttribute('aria-valuenow', '85');
  const history = screen.getByRole('region', { name: 'Sinyal geçmişi' });
  expect(within(history).getByText('SOXL AL')).toBeInTheDocument();
  expect(within(history).getByText(/yukarı kırdı/)).toBeInTheDocument();
  expect(screen.getByText('CPI m/m')).toBeInTheDocument();
  expect(screen.getByText('Cihaz konuları: sox')).toBeInTheDocument();
});

test('tarayıcı hiç çalışmamışsa (durum satırı yok) çökmez; kurulum uyarısı verir', async () => {
  fetchSoxRadarState.mockResolvedValue(payload({ state: null, signals: [], configured: { alpaca: false, cron: false }, macro: { status: 'unavailable', upcoming: [] } }));
  render(<SoxRadarPanel />);
  expect(await screen.findByText(/Alpaca veri anahtarları sunucuda tanımlı değil/)).toBeInTheDocument();
  expect(screen.getByText(/Henüz sinyal üretilmedi/)).toBeInTheDocument();
  expect(screen.getByText(/Takvim önbelleği henüz oluşmadı/)).toBeInTheDocument();
});

test('API hatası kullanıcıya gösterilir', async () => {
  fetchSoxRadarState.mockRejectedValue(new Error('Radar verisi alınamadı. SQL kurulumu kontrol edilmeli.'));
  render(<SoxRadarPanel />);
  expect(await screen.findByRole('alert')).toHaveTextContent('SQL kurulumu');
});

test('sinyal geçmişi her sinyalin sonucunu ve özeti gösterir; az örnekte uyarır', async () => {
  const base = payload().signals[0];
  const exitAt = new Date().toISOString();
  fetchSoxRadarState.mockResolvedValue(payload({
    signals: [
      { ...base, id: 'a', outcome: null },
      { ...base, id: 'b', outcome: { status: 'tp1', returnPct: 4.5, exitAt } },
      { ...base, id: 'c', outcome: { status: 'stop', returnPct: -3, exitAt } },
      { ...base, id: 'd', outcome: { status: 'eod', returnPct: 0.4, exitAt } },
      { ...base, id: 'e', outcome: { status: 'no_data' } },
    ],
    performance: { tp1: 1, stop: 1, eod: 1, noData: 1, open: 1, resolved: 3, wins: 2, winRatePct: 67, averageNetPct: 0.53, costPct: 0.1 },
  }));
  render(<SoxRadarPanel />);
  const history = await screen.findByRole('region', { name: 'Sinyal geçmişi' });
  for (const label of ['Takipte', 'Hedefe ulaştı', 'Stop oldu', 'Kapanışta çıktı', 'Veri yok']) expect(within(history).getByText(label)).toBeInTheDocument();
  expect(within(history).getByText('%67')).toBeInTheDocument();
  expect(within(history).getByText('1 takipte · 1 veri yok')).toBeInTheDocument();
  expect(within(history).getByText(/güvenilir bir başarı oranı için az/)).toBeInTheDocument();
});
