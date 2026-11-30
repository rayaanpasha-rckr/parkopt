// Simulated time. Every timestamp carries UTC, site-local wall time, tz id and UTC offset
// (the inventory's audit record requires local + UTC + tz + offset).

export const DEFAULT_TZ = 'America/Chicago'; // Houston
export const BUSINESS_DATE = '2026-11-23';
export const SEC = 1000;
export const MIN = 60 * SEC;
export const HOUR = 60 * MIN;

export interface Stamp {
  ms: number;
  utc: string;
  local: string;
  tz: string;
  utcOffset: string;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'longOffset',
    });
    formatters.set(tz, f);
  }
  return f;
}

export function stamp(ms: number, tz: string = DEFAULT_TZ): Stamp {
  const p: Record<string, string> = {};
  for (const part of formatter(tz).formatToParts(new Date(ms))) p[part.type] = part.value;
  const off = p.timeZoneName === 'GMT' ? '+00:00' : p.timeZoneName.replace('GMT', '');
  return {
    ms,
    utc: new Date(ms).toISOString(),
    local: `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${off}`,
    tz,
    utcOffset: off,
  };
}

function offsetMinutes(ms: number, tz: string): number {
  const off = stamp(ms, tz).utcOffset;
  const sign = off.startsWith('-') ? -1 : 1;
  const [h, m] = off.slice(1).split(':').map(Number);
  return sign * (h * 60 + m);
}

/** Site-local date + wall time -> epoch ms. */
export function localToMs(date: string, time: string, tz: string = DEFAULT_TZ): number {
  const [y, mo, d] = date.split('-').map(Number);
  const [hh, mm, ss = 0] = time.split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, d, hh, mm, ss);
  return guess - offsetMinutes(guess, tz) * MIN;
}

/** "HH:MM:SS" local wall time of a stamp. */
export function clockTime(s: Stamp): string {
  return s.local.slice(11, 19);
}

/** "YYYY-MM-DD" local date of a stamp. */
export function localDate(s: Stamp): string {
  return s.local.slice(0, 10);
}
