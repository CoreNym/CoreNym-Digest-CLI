import { DateTime } from 'luxon';
import type { Config, Kind, Period } from './types.ts';

export const kinds = ['today', 'day', 'week', 'month', 'year', 'all'] as const;

export function period(c: Config, kind: Kind, value?: string, now = Date.now()): Period {
  // Convert the instant once. All subsequent arithmetic is on calendar dates, not local elapsed hours.
  const today = DateTime.fromMillis(now, { zone: c.timezone }).toISODate();
  if (!today) throw new Error('时区无效，请使用 IANA 时区。');
  if (kind === 'all') return { kind, start: '0001-01-01', end: '9999-12-31', label: '全部资料' };
  const isoWeek = kind === 'week' && value?.includes('W');
  const format = isoWeek ? "kkkk-'W'WW" : kind === 'month' ? 'yyyy-MM' : kind === 'year' ? 'yyyy' : 'yyyy-MM-dd';
  const date = value === undefined ? DateTime.fromISO(today, { zone: 'utc' })
    : DateTime.fromFormat(value, format, { zone: 'utc' });
  if (!date.isValid || date.year < 1 || (value !== undefined && date.toFormat(format) !== value) || (kind === 'day' && !value)) {
    throw new Error('日期无效。请使用 YYYY-MM-DD、YYYY-Www、YYYY-MM 或 YYYY，并检查闰日及跨年周。');
  }
  let first = date, last = date;
  let label = date.toISODate()!;
  if (kind === 'week') {
    if (!value) first = date.minus({ days: (date.weekday - c.weekStart + 7) % 7 });
    last = first.plus({ days: 6 });
    label = first.weekday === 1 ? first.toFormat("kkkk-'W'WW") : first.toISODate()!;
  } else if (kind === 'month' || kind === 'year') {
    first = date.startOf(kind);
    last = date.endOf(kind);
    label = first.toFormat(format);
  }
  return { kind, label, start: first.toISODate()!, end: last.toISODate()! };
}
