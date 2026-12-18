/**
 * Timezone-safe date utilities for Daily Ledger expense filtering.
 */

export const QUICK_DATE_PRESETS = [
  { id: 'all', label: 'All Time' },
  { id: 'today', label: 'Today' },
  { id: 'yesterday', label: 'Yesterday' },
  { id: 'this_week', label: 'This Week' },
  { id: 'last_week', label: 'Last Week' },
  { id: 'this_month', label: 'This Month' },
  { id: 'last_month', label: 'Last Month' },
  { id: 'last_7_days', label: 'Last 7 Days' },
  { id: 'last_30_days', label: 'Last 30 Days' },
  { id: 'custom', label: 'Custom Range' },
];

export function toLocalDateKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addDaysLocal(date, days) {
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
  return next;
}

/**
 * Resolve the runtime's IANA timezone. Falls back to 'UTC' when the engine
 * cannot report or accept a zone (older engines / locked-down environments).
 */
export function resolveUserTimeZone() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (isValidTimeZone(tz)) return tz;
  } catch {
    /* ignore — fall through to UTC */
  }
  return 'UTC';
}

/**
 * True when `timezone` is a string the runtime accepts as an IANA zone.
 */
export function isValidTimeZone(timezone) {
  if (typeof timezone !== 'string' || !timezone.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

function formatDayKey(date, timezone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  const y = get('year');
  const m = get('month');
  const d = get('day');
  if (!y || !m || !d) return '';
  return `${y}-${m}-${d}`;
}

/**
 * Pure, timezone-aware calendar-day key (YYYY-MM-DD) for an instant.
 *
 * @param {Date|string|number} date
 * @param {string} [timezone] IANA zone; defaults to the user's local zone,
 *   falling back to UTC when unavailable.
 * @returns {string} 'YYYY-MM-DD', or '' for an invalid/empty date. Never throws.
 */
export function localDayKey(date, timezone) {
  if (date === null || date === undefined || date === '') return '';
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  const tz = isValidTimeZone(timezone) ? timezone : resolveUserTimeZone();
  try {
    return formatDayKey(d, tz);
  } catch {
    return toLocalDateKey(d);
  }
}

/** Calendar-day key for "now" in the given timezone (default: user's local zone). */
export function localTodayKey(timezone) {
  return localDayKey(new Date(), timezone);
}

/**
 * Calendar-day key offset by whole days from "today", computed on the calendar
 * (not by subtracting milliseconds) so DST transitions cannot shift the day.
 */
export function localDayOffsetKey(offsetDays = 0, timezone) {
  const base = localTodayKey(timezone);
  if (!base) return '';
  const days = Number(offsetDays);
  if (!Number.isFinite(days) || days === 0) return base;
  const [y, m, d] = base.split('-').map(Number);
  const shifted = new Date(Date.UTC(y, m - 1, d));
  shifted.setUTCDate(shifted.getUTCDate() + Math.trunc(days));
  const yy = shifted.getUTCFullYear();
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(shifted.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/**
 * Extracts a canonical YYYY-MM-DD calendar date key from a stored transaction date.
 * - Bare YYYY-MM-DD strings stay untouched.
 * - UTC-midnight ISO strings (created via `new Date('YYYY-MM-DD')`) keep their UTC calendar date
 *   so users in negative UTC offsets don't shift a day earlier.
 * - Full local timestamps convert to the user's local calendar date.
 */
export function getExpenseDateKey(rawDate) {
  if (!rawDate) return '';
  if (typeof rawDate === 'string') {
    const trimmed = rawDate.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    if (/^\d{4}-\d{2}-\d{2}T00:00:00(?:\.000)?Z$/i.test(trimmed)) {
      return trimmed.slice(0, 10);
    }
  }
  const d = new Date(rawDate);
  if (isNaN(d.getTime())) return '';
  // Date instances created from `new Date('YYYY-MM-DD')` sit at exact UTC midnight
  if (
    d.getUTCHours() === 0 &&
    d.getUTCMinutes() === 0 &&
    d.getUTCSeconds() === 0 &&
    d.getUTCMilliseconds() === 0
  ) {
    return d.toISOString().slice(0, 10);
  }
  return localDayKey(d);
}

export function formatShortHumanDate(dateKey) {
  if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return '';
  const [y, m, d] = dateKey.split('-').map(Number);
  const local = new Date(y, m - 1, d);
  return local.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

/**
 * Computes inclusive { start, end } YYYY-MM-DD bounds for any quick preset or custom range.
 */
export function resolveDateRange(preset = 'all', customStart = '', customEnd = '', now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const todayKey = toLocalDateKey(today);

  if (preset === 'all') {
    return {
      preset,
      start: '',
      end: '',
      isValid: true,
      error: '',
      label: 'All Time',
      rangeText: 'All recorded dates',
    };
  }

  if (preset === 'today') {
    return {
      preset,
      start: todayKey,
      end: todayKey,
      isValid: true,
      error: '',
      label: 'Today',
      rangeText: formatShortHumanDate(todayKey),
    };
  }

  if (preset === 'yesterday') {
    const yestKey = toLocalDateKey(addDaysLocal(today, -1));
    return {
      preset,
      start: yestKey,
      end: yestKey,
      isValid: true,
      error: '',
      label: 'Yesterday',
      rangeText: formatShortHumanDate(yestKey),
    };
  }

  if (preset === 'this_week') {
    // ISO week: Monday to Sunday (inclusive)
    const dayOfWeek = today.getDay();
    const diffToMon = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const mon = addDaysLocal(today, diffToMon);
    const sun = addDaysLocal(mon, 6);
    const start = toLocalDateKey(mon);
    const end = toLocalDateKey(sun);
    return {
      preset,
      start,
      end,
      isValid: true,
      error: '',
      label: 'This Week',
      rangeText: `${formatShortHumanDate(start)} – ${formatShortHumanDate(end)}`,
    };
  }

  if (preset === 'last_week') {
    const dayOfWeek = today.getDay();
    const diffToMon = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const thisMon = addDaysLocal(today, diffToMon);
    const lastMon = addDaysLocal(thisMon, -7);
    const lastSun = addDaysLocal(thisMon, -1);
    const start = toLocalDateKey(lastMon);
    const end = toLocalDateKey(lastSun);
    return {
      preset,
      start,
      end,
      isValid: true,
      error: '',
      label: 'Last Week',
      rangeText: `${formatShortHumanDate(start)} – ${formatShortHumanDate(end)}`,
    };
  }

  if (preset === 'this_month') {
    const first = new Date(today.getFullYear(), today.getMonth(), 1);
    const last = new Date(today.getFullYear(), today.getMonth() + 1, 0);
    const start = toLocalDateKey(first);
    const end = toLocalDateKey(last);
    return {
      preset,
      start,
      end,
      isValid: true,
      error: '',
      label: 'This Month',
      rangeText: `${formatShortHumanDate(start)} – ${formatShortHumanDate(end)}`,
    };
  }

  if (preset === 'last_month') {
    const first = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    const last = new Date(today.getFullYear(), today.getMonth(), 0);
    const start = toLocalDateKey(first);
    const end = toLocalDateKey(last);
    return {
      preset,
      start,
      end,
      isValid: true,
      error: '',
      label: 'Last Month',
      rangeText: `${formatShortHumanDate(start)} – ${formatShortHumanDate(end)}`,
    };
  }

  if (preset === 'last_7_days') {
    const start = toLocalDateKey(addDaysLocal(today, -6));
    const end = todayKey;
    return {
      preset,
      start,
      end,
      isValid: true,
      error: '',
      label: 'Last 7 Days',
      rangeText: `${formatShortHumanDate(start)} – ${formatShortHumanDate(end)}`,
    };
  }

  if (preset === 'last_30_days') {
    const start = toLocalDateKey(addDaysLocal(today, -29));
    const end = todayKey;
    return {
      preset,
      start,
      end,
      isValid: true,
      error: '',
      label: 'Last 30 Days',
      rangeText: `${formatShortHumanDate(start)} – ${formatShortHumanDate(end)}`,
    };
  }

  if (preset === 'custom') {
    const start = (customStart || '').trim();
    const end = (customEnd || '').trim();

    if (start && end && end < start) {
      return {
        preset,
        start,
        end,
        isValid: false,
        error: 'End date cannot be earlier than start date.',
        label: 'Custom Range',
        rangeText: 'Invalid date range',
      };
    }

    let rangeText = 'Select start or end date';
    if (start && end) {
      rangeText =
        start === end
          ? formatShortHumanDate(start)
          : `${formatShortHumanDate(start)} – ${formatShortHumanDate(end)}`;
    } else if (start) {
      rangeText = `From ${formatShortHumanDate(start)}`;
    } else if (end) {
      rangeText = `Up to ${formatShortHumanDate(end)}`;
    }

    return {
      preset,
      start,
      end,
      isValid: true,
      error: '',
      label: 'Custom Range',
      rangeText,
    };
  }

  return {
    preset: 'all',
    start: '',
    end: '',
    isValid: true,
    error: '',
    label: 'All Time',
    rangeText: 'All recorded dates',
  };
}

export function isExpenseInDateRange(rawDate, range) {
  if (!range || !range.isValid) return false;
  if (!range.start && !range.end) return true;
  const dateKey = getExpenseDateKey(rawDate);
  if (!dateKey) return false;
  if (range.start && dateKey < range.start) return false;
  if (range.end && dateKey > range.end) return false;
  return true;
}
