/**
 * SOXL / SOXS gün içi radarının SEANS DURUM MAKİNESİ.
 *
 * Tüm algoritmik kontroller America/New_York (ET) duvar saatine göre yapılır;
 * Türkiye yıl boyu UTC+3 iken ABD yılda iki kez EST/EDT değiştirir — sabit
 * "16:30 TSİ" yazmak sistemi yılda iki kez bozardı. Kullanıcıya gösterilen
 * saatler ise her zaman Europe/Istanbul (TSİ) formatına çevrilir.
 *
 * Bu modül hem sunucu (cron tarayıcı) hem arayüz tarafından kullanılır; bu
 * yüzden Node'a özgü hiçbir şey içermez ve saf fonksiyonlardan oluşur.
 */

export const ET_ZONE = 'America/New_York';
export const TSI_ZONE = 'Europe/Istanbul';

/** Dakika cinsinden ET duvar saati sabitleri (gece yarısından itibaren). */
export const MINUTE = {
  SCAN_START: 8 * 60 + 10, // cron bu saatten önce hiçbir şeye dokunmaz
  BRIEF_1: 8 * 60 + 15,
  BRIEF_2: 9 * 60 + 15,
  OPEN: 9 * 60 + 30,
  ORB_END: 9 * 60 + 45,
  PRIME_1_END: 11 * 60 + 30,
  REGULAR_CLOSE: 16 * 60,
  EARLY_CLOSE: 13 * 60,
};
/** Hazırlık bildirimi penceresi: cron bir dakikayı kaçırsa da bildirim gider. */
export const BRIEF_WINDOW_MINUTES = 15;
export const MACRO_LOCKOUT_MINUTES = 15;

export const PHASES = {
  CLOSED: 'CLOSED',
  PRE_MARKET: 'PRE_MARKET',
  PRE_MARKET_BRIEF: 'PRE_MARKET_BRIEF',
  ORB_RECORDING: 'ORB_RECORDING',
  PRIME_HUNTING: 'PRIME_HUNTING',
  MIDDAY_CHOP: 'MIDDAY_CHOP',
  MACRO_LOCKOUT: 'MACRO_LOCKOUT',
  CLOSING_GUARD: 'CLOSING_GUARD',
  EOD_EXIT_ALERT: 'EOD_EXIT_ALERT',
  AFTER_HOURS: 'AFTER_HOURS',
};

export const PHASE_LABELS = {
  CLOSED: 'Piyasa kapalı',
  PRE_MARKET: 'Açılış öncesi',
  PRE_MARKET_BRIEF: 'Açılış öncesi hazırlık',
  ORB_RECORDING: 'Açılış bandı kaydı · işlem yok',
  PRIME_HUNTING: 'Ana av penceresi',
  MIDDAY_CHOP: 'Öğle durgunluğu · sıkı eşik',
  MACRO_LOCKOUT: 'Makro veri kilidi',
  CLOSING_GUARD: 'Kapanışa yakın · yeni sinyal yok',
  EOD_EXIT_ALERT: 'Kapanış uyarısı · nakde geç',
  AFTER_HOURS: 'Seans kapandı',
};

/** Sinyal eşikleri. Öğle saatinde whipsaw'a karşı eşik ve hacim şartı sıkılaşır. */
export const SIGNAL_RULES = {
  PRIME_HUNTING: { minScore: 75, minRvol: null },
  MIDDAY_CHOP: { minScore: 90, minRvol: 1.8 },
};

/*
 * NYSE tam gün tatilleri ve 13:00 ET erken kapanışlar (2026–2027).
 * Liste biterse yerel kontrol günü normal iş günü sayar; seans saatlerinde
 * Alpaca /v2/clock çağrısı is_open=false dönerse sinyal yine üretilmez.
 * Yeni yıl listeleri NYSE'nin yayımladığı takvimden eklenmelidir.
 */
export const NYSE_HOLIDAYS = new Set([
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25',
  '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31',
  '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
]);
export const NYSE_EARLY_CLOSES = new Set(['2026-11-27', '2026-12-24', '2027-11-26']);

const formatterCache = new Map();
function formatter(timeZone) {
  let value = formatterCache.get(timeZone);
  if (!value) {
    value = new Intl.DateTimeFormat('en-US', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    formatterCache.set(timeZone, value);
  }
  return value;
}

/** Bir anın verilen saat dilimindeki duvar saati parçaları. */
export function zonedParts(date, timeZone = ET_ZONE) {
  const values = {};
  for (const part of formatter(timeZone).formatToParts(date)) {
    if (part.type !== 'literal') values[part.type] = Number(part.value);
  }
  const ymd = `${values.year}-${String(values.month).padStart(2, '0')}-${String(values.day).padStart(2, '0')}`;
  return { ...values, ymd, minuteOfDay: values.hour * 60 + values.minute };
}

function offsetMs(ms, timeZone) {
  const p = zonedParts(new Date(ms), timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/** ET duvar saatini (YYYY-MM-DD + dakika) gerçek UTC anına çevirir; DST güvenli. */
export function zonedTimeToUtc(ymd, minuteOfDay, timeZone = ET_ZONE) {
  const [y, m, d] = ymd.split('-').map(Number);
  const wall = Date.UTC(y, m - 1, d, Math.floor(minuteOfDay / 60), minuteOfDay % 60, 0);
  let result = wall;
  // İkinci tur, DST geçiş gününde ilk tahminin yanlış ofsetini düzeltir.
  for (let i = 0; i < 2; i++) result = wall - offsetMs(result, timeZone);
  return result;
}

function shiftYmd(ymd, days) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}
function weekday(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Yerel NYSE takvimi: ağ çağrısı yapmadan iş günü ve kapanış saati. */
export function tradingDayInfo(ymd) {
  const day = weekday(ymd);
  const isTradingDay = day !== 0 && day !== 6 && !NYSE_HOLIDAYS.has(ymd);
  return {
    ymd, isTradingDay,
    earlyClose: NYSE_EARLY_CLOSES.has(ymd),
    closeMinute: NYSE_EARLY_CLOSES.has(ymd) ? MINUTE.EARLY_CLOSE : MINUTE.REGULAR_CLOSE,
  };
}

export function previousTradingDay(ymd) {
  let cursor = shiftYmd(ymd, -1);
  for (let i = 0; i < 15 && !tradingDayInfo(cursor).isTradingDay; i++) cursor = shiftYmd(cursor, -1);
  return cursor;
}

/** Bir işlem gününün düzenli seans sınırları (UTC ms). */
export function sessionBounds(ymd) {
  const info = tradingDayInfo(ymd);
  return { ymd, openMs: zonedTimeToUtc(ymd, MINUTE.OPEN), closeMs: zonedTimeToUtc(ymd, info.closeMinute), closeMinute: info.closeMinute };
}

/** Gün içindeki pencere sınırları (ET dakika). Erken kapanışta öğleden sonra penceresi kayar. */
export function sessionWindows(closeMinute) {
  const prime2Start = Math.max(MINUTE.PRIME_1_END, closeMinute - 90);
  return {
    orb: [MINUTE.OPEN, MINUTE.ORB_END],
    prime1: [MINUTE.ORB_END, MINUTE.PRIME_1_END],
    midday: [MINUTE.PRIME_1_END, prime2Start],
    prime2: [prime2Start, closeMinute - 15],
    closingGuard: [closeMinute - 15, closeMinute - 10],
    eod: [closeMinute - 10, closeMinute],
  };
}

/** Yüksek etkili veri ±15 dk penceresindeyse o olayı döndürür. */
export function activeMacroLockout(nowMs, macroEvents = []) {
  const span = MACRO_LOCKOUT_MINUTES * 60_000;
  return macroEvents.find((event) => {
    const at = Date.parse(event?.time);
    return Number.isFinite(at) && nowMs >= at - span && nowMs <= at + span;
  }) ?? null;
}

/**
 * Anın seans evresini hesaplar.
 * @param {Date|number} now
 * @param {{macroEvents?: Array<{title:string,time:string}>}} [options]
 */
export function getSessionPhase(now, { macroEvents = [] } = {}) {
  const nowMs = typeof now === 'number' ? now : now.getTime();
  const et = zonedParts(new Date(nowMs));
  const day = tradingDayInfo(et.ymd);
  const minute = et.minuteOfDay;
  const windows = sessionWindows(day.closeMinute);
  const inRange = ([start, end]) => minute >= start && minute < end;

  let basePhase;
  let briefSlot = null;
  if (!day.isTradingDay) basePhase = PHASES.CLOSED;
  else if (minute < MINUTE.OPEN) {
    if (minute >= MINUTE.BRIEF_1 && minute < MINUTE.BRIEF_1 + BRIEF_WINDOW_MINUTES) briefSlot = '0815';
    else if (minute >= MINUTE.BRIEF_2 && minute < MINUTE.BRIEF_2 + BRIEF_WINDOW_MINUTES) briefSlot = '0915';
    basePhase = briefSlot ? PHASES.PRE_MARKET_BRIEF : PHASES.PRE_MARKET;
  } else if (inRange(windows.orb)) basePhase = PHASES.ORB_RECORDING;
  else if (inRange(windows.prime1) || inRange(windows.prime2)) basePhase = PHASES.PRIME_HUNTING;
  else if (inRange(windows.midday)) basePhase = PHASES.MIDDAY_CHOP;
  else if (inRange(windows.closingGuard)) basePhase = PHASES.CLOSING_GUARD;
  else if (inRange(windows.eod)) basePhase = PHASES.EOD_EXIT_ALERT;
  else basePhase = PHASES.AFTER_HOURS;

  const lockoutEvent = day.isTradingDay ? activeMacroLockout(nowMs, macroEvents) : null;
  const hunting = basePhase === PHASES.PRIME_HUNTING || basePhase === PHASES.MIDDAY_CHOP;
  const phase = hunting && lockoutEvent ? PHASES.MACRO_LOCKOUT : basePhase;
  const rule = hunting && !lockoutEvent ? SIGNAL_RULES[basePhase] : null;
  return {
    nowMs, tradingDate: et.ymd, minuteOfDay: minute, isTradingDay: day.isTradingDay,
    earlyClose: day.earlyClose, closeMinute: day.closeMinute, windows,
    basePhase, phase, label: PHASE_LABELS[phase], briefSlot, lockoutEvent,
    canSignal: Boolean(rule), rule,
    /** Cron tarayıcısının çalışması gereken aralık (ET 08:10 → kapanış+5 dk). */
    scannerActive: day.isTradingDay && minute >= MINUTE.SCAN_START && minute <= day.closeMinute + 5,
  };
}

/** ET duvar saatindeki bir dakikayı o günün TSİ saatine çevirir (örn. 570 → "17:30"). */
export function etMinuteToTsi(ymd, minuteOfDay) {
  return formatTsi(zonedTimeToUtc(ymd, minuteOfDay));
}

export function formatTsi(value, { withDate = false, withSeconds = false } = {}) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '—';
  return date.toLocaleString('tr-TR', {
    timeZone: TSI_ZONE, hour: '2-digit', minute: '2-digit',
    ...(withSeconds ? { second: '2-digit' } : {}),
    ...(withDate ? { day: '2-digit', month: '2-digit' } : {}),
  });
}

/** Arayüz için evre zaman çizelgesi (TSİ). */
export function sessionTimeline(ymd) {
  const { closeMinute, isTradingDay } = tradingDayInfo(ymd);
  if (!isTradingDay) return [];
  const w = sessionWindows(closeMinute);
  const row = (phase, [start, end]) => ({ phase, label: PHASE_LABELS[phase], start: etMinuteToTsi(ymd, start), end: etMinuteToTsi(ymd, end), startMinute: start, endMinute: end });
  return [
    row(PHASES.PRE_MARKET_BRIEF, [MINUTE.BRIEF_1, MINUTE.BRIEF_1 + BRIEF_WINDOW_MINUTES]),
    row(PHASES.PRE_MARKET_BRIEF, [MINUTE.BRIEF_2, MINUTE.BRIEF_2 + BRIEF_WINDOW_MINUTES]),
    row(PHASES.ORB_RECORDING, w.orb),
    row(PHASES.PRIME_HUNTING, w.prime1),
    ...(w.midday[1] > w.midday[0] ? [row(PHASES.MIDDAY_CHOP, w.midday)] : []),
    row(PHASES.PRIME_HUNTING, w.prime2),
    row(PHASES.CLOSING_GUARD, w.closingGuard),
    row(PHASES.EOD_EXIT_ALERT, w.eod),
  ];
}
