/**
 * Just enough of cron for Claude Code's CronCreate jobs (fixed-interval /loop, reminders) and
 * Remote Control's scheduled tasks: five fields (minute hour day-of-month month day-of-week) with
 * numbers, *, ranges, steps and lists, in local time like Claude Code itself, or in a named time
 * zone. Anything else counts as unreadable (null).
 */

interface Field {
  values: Set<number>;
  /** The field was "*" (matters for the day-of-month / day-of-week rule). */
  any: boolean;
}

const RANGES: ReadonlyArray<[number, number]> = [
  [0, 59], // minute
  [0, 23], // hour
  [1, 31], // day of month
  [1, 12], // month
  [0, 7], // day of week (0 and 7 are Sunday)
];

function parseField(text: string, [min, max]: [number, number]): Field | null {
  const values = new Set<number>();
  for (const part of text.split(',')) {
    const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!match) return null;
    const step = match[4] !== undefined ? Number(match[4]) : 1;
    let from = min;
    let to = max;
    if (match[1] !== '*') {
      from = Number(match[2]);
      // "5/15" means from 5 to the end, every 15.
      to = match[3] !== undefined ? Number(match[3]) : match[4] !== undefined ? max : from;
    }
    if (!(step >= 1) || from < min || to > max || from > to) return null;
    for (let v = from; v <= to; v += step) values.add(v);
  }
  return { values, any: text === '*' };
}

export function parseCron(expr: string): Field[] | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const fields = parts.map((part, i) => parseField(part, RANGES[i]!));
  if (fields.some((f) => f === null)) return null;
  const dow = fields[4]!;
  if (dow.values.has(7)) dow.values.add(0);
  return fields as Field[];
}

const MINUTE = 60_000;

const formatters = new Map<string, Intl.DateTimeFormat>();

/**
 * How far a time zone's clock is ahead of UTC at `utcMs` (ms), or null for a zone this PC does
 * not know. "UTC" and IANA names such as "Asia/Bangkok" work.
 */
export function zoneOffsetMs(zone: string, utcMs: number): number | null {
  let format = formatters.get(zone);
  if (!format) {
    try {
      format = new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
      });
    } catch {
      return null;
    }
    formatters.set(zone, format);
  }
  const parts = format.formatToParts(new Date(utcMs));
  const get = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find((p) => p.type === type)?.value);
  const wall = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  return Number.isFinite(wall) ? wall - Math.floor(utcMs / 1000) * 1000 : null;
}

/**
 * The UTC time of a wall-clock time in `zone`. `wallMs` holds the wall-clock time as if it were
 * UTC (Date.UTC(2026, 3, 20, 9, 0) for 09:00 on 20 April). null for an unknown zone.
 */
export function wallToUtc(wallMs: number, zone: string): number | null {
  const first = zoneOffsetMs(zone, wallMs);
  if (first === null) return null;
  // The offset at the wall time itself can differ near a daylight-saving change: check once more.
  const second = zoneOffsetMs(zone, wallMs - first);
  return wallMs - (second ?? first);
}

/** Date fields read in local time, or as UTC (for a wall-clock time held as if it were UTC). */
interface Calendar {
  month(d: Date): number;
  date(d: Date): number;
  day(d: Date): number;
  hours(d: Date): number;
  minutes(d: Date): number;
  nextMonth(d: Date): void;
  nextDay(d: Date): void;
  nextHour(d: Date): void;
  nextMinute(d: Date): void;
}

const LOCAL: Calendar = {
  month: (d) => d.getMonth() + 1,
  date: (d) => d.getDate(),
  day: (d) => d.getDay(),
  hours: (d) => d.getHours(),
  minutes: (d) => d.getMinutes(),
  nextMonth: (d) => {
    d.setMonth(d.getMonth() + 1, 1);
    d.setHours(0, 0, 0, 0);
  },
  nextDay: (d) => {
    d.setDate(d.getDate() + 1);
    d.setHours(0, 0, 0, 0);
  },
  nextHour: (d) => d.setHours(d.getHours() + 1, 0, 0, 0),
  nextMinute: (d) => d.setMinutes(d.getMinutes() + 1, 0, 0),
};

const UTC: Calendar = {
  month: (d) => d.getUTCMonth() + 1,
  date: (d) => d.getUTCDate(),
  day: (d) => d.getUTCDay(),
  hours: (d) => d.getUTCHours(),
  minutes: (d) => d.getUTCMinutes(),
  nextMonth: (d) => {
    d.setUTCMonth(d.getUTCMonth() + 1, 1);
    d.setUTCHours(0, 0, 0, 0);
  },
  nextDay: (d) => {
    d.setUTCDate(d.getUTCDate() + 1);
    d.setUTCHours(0, 0, 0, 0);
  },
  nextHour: (d) => d.setUTCHours(d.getUTCHours() + 1, 0, 0, 0),
  nextMinute: (d) => d.setUTCMinutes(d.getUTCMinutes() + 1, 0, 0),
};

function firstMatch(fields: Field[], from: number, end: number, cal: Calendar): number | null {
  const [minute, hour, dom, month, dow] = fields as [Field, Field, Field, Field, Field];
  const date = new Date(Math.ceil(from / MINUTE) * MINUTE);
  while (date.getTime() <= end) {
    if (!month.values.has(cal.month(date))) {
      cal.nextMonth(date);
      continue;
    }
    // Standard cron: when both day fields are restricted, either one may match.
    const domOk = dom.values.has(cal.date(date));
    const dowOk = dow.values.has(cal.day(date));
    const dayOk = dom.any && dow.any ? true : dom.any ? dowOk : dow.any ? domOk : domOk || dowOk;
    if (!dayOk) {
      cal.nextDay(date);
      continue;
    }
    if (!hour.values.has(cal.hours(date))) {
      cal.nextHour(date);
      continue;
    }
    if (!minute.values.has(cal.minutes(date))) {
      cal.nextMinute(date);
      continue;
    }
    return date.getTime();
  }
  return null;
}

/**
 * The first time at or after `from` (rounded up to a whole minute) that matches `expr`, or null
 * when the expression cannot be read or nothing matches within `horizonMs`. The fields are read
 * in local time, or in `zone` ("UTC", "America/Los_Angeles") when one is given.
 */
export function nextCronTime(expr: string, from: number, horizonMs = 8 * 24 * 60 * MINUTE, zone?: string): number | null {
  const fields = parseCron(expr);
  if (!fields) return null;
  if (zone === undefined) return firstMatch(fields, from, from + horizonMs, LOCAL);
  // Search the zone's wall clock (held as if it were UTC), then turn the match back into UTC.
  const offset = zoneOffsetMs(zone, from);
  if (offset === null) return null;
  const wall = firstMatch(fields, from + offset, from + offset + horizonMs, UTC);
  return wall === null ? null : wallToUtc(wall, zone);
}

/**
 * Whether a recurring job is gone: a run fell due after `idleSince` and is more than `grace` late, though
 * every run writes to the transcript. A loop stopped in Claude's own window (Esc, /tasks) leaves nothing
 * else to go by. `idleSince`: since when the session has sat ready for a run, or null when it has not.
 */
export function missedRun(expr: string, idleSince: number | null, now: number, grace: number, zone?: string): boolean {
  const due = idleSince === null ? null : nextCronTime(expr, idleSince + 1, undefined, zone);
  return due !== null && now > due + grace;
}
