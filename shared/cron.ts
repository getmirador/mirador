/** A standard five-field cron expression (minute hour day-of-month month day-of-week), read in the time zone of the machine that runs Claude Code, as it reads it. */

type Field = { values: Set<number>; any: boolean };

const RANGES = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12 },
  { min: 0, max: 7 },
] as const;

const NUMBER = /^\d+$/;

/** One comma-separated part: `*`, `n`, `a-b`, each with an optional `/step`. */
function addPart(values: Set<number>, part: string, min: number, max: number): boolean {
  const [range, step, ...rest] = part.split("/");
  if (rest.length > 0 || range === undefined) return false;
  const stepBy = step === undefined ? 1 : NUMBER.test(step) ? Number(step) : 0;
  if (stepBy < 1) return false;
  let from: number;
  let to: number;
  if (range === "*") {
    from = min;
    to = max;
  } else {
    const [first, last, ...extra] = range.split("-");
    if (extra.length > 0 || first === undefined || !NUMBER.test(first) || (last !== undefined && !NUMBER.test(last))) return false;
    from = Number(first);
    to = last === undefined ? (step === undefined ? from : max) : Number(last);
  }
  if (from < min || to > max || from > to) return false;
  for (let value = from; value <= to; value += stepBy) values.add(value);
  return true;
}

function parseField(text: string, min: number, max: number): Field | null {
  const values = new Set<number>();
  for (const part of text.split(",")) if (!addPart(values, part, min, max)) return null;
  return { values, any: text.startsWith("*") };
}

/** The expression's fields, or null for anything that isn't five numeric fields of a cron expression. */
function parse(expression: string): Field[] | null {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const fields = parts.map((part, index) => parseField(part, RANGES[index]!.min, RANGES[index]!.max));
  if (fields.some((field) => field === null)) return null;
  const parsed = fields as Field[];
  parsed[4] = { ...parsed[4]!, values: new Set([...parsed[4]!.values].map((day) => day % 7)) };
  return parsed;
}

const A_YEAR_OF_DAYS = 366;

const wallClockFormats = new Map<string, Intl.DateTimeFormat>();

/** A zone's format, or null for a name that is no IANA zone. */
function wallClockFormat(timeZone: string): Intl.DateTimeFormat | null {
  if (!wallClockFormats.has(timeZone)) {
    try {
      wallClockFormats.set(timeZone, new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }));
    } catch {
      return null;
    }
  }
  return wallClockFormats.get(timeZone)!;
}

/** What a clock in the zone (this computer's without one) shows at `at`, as the UTC time of the same reading, so its UTC fields are the clock's. */
function wallClockOf(at: number, format: Intl.DateTimeFormat | null): number {
  if (!format) {
    const local = new Date(at);
    return Date.UTC(local.getFullYear(), local.getMonth(), local.getDate(), local.getHours(), local.getMinutes(), local.getSeconds());
  }
  const part = (type: Intl.DateTimeFormatPartTypes) => Number(format.formatToParts(at).find((each) => each.type === type)!.value);
  return Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"));
}

/** The moment a clock in the zone shows this reading; a reading a clock change skips lands past the change. */
function momentOf(wallClock: number, format: Intl.DateTimeFormat | null): number {
  if (!format) {
    const reading = new Date(wallClock);
    return new Date(reading.getUTCFullYear(), reading.getUTCMonth(), reading.getUTCDate(), reading.getUTCHours(), reading.getUTCMinutes()).getTime();
  }
  const guess = wallClock - (wallClockOf(wallClock, format) - wallClock);
  return wallClock - (wallClockOf(guess, format) - guess);
}

/**
 * The first minute after `after` the expression names, read in `timeZone` (an IANA name; this computer's zone without
 * one, or for a name that is none), or null when it names none within a year or isn't a cron expression of numbers. A
 * day matches when its day of month and its day of week both do; when the expression restricts both, either does, as
 * cron has it.
 */
export function nextCronFire(expression: string, after: Date, timeZone?: string): Date | null {
  const fields = parse(expression);
  if (!fields) return null;
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as [Field, Field, Field, Field, Field];
  const format = timeZone ? wallClockFormat(timeZone) : null;
  const matchesDay = (day: Date) => {
    const ofMonth = dayOfMonth.values.has(day.getUTCDate());
    const ofWeek = dayOfWeek.values.has(day.getUTCDay());
    return !dayOfMonth.any && !dayOfWeek.any ? ofMonth || ofWeek : ofMonth && ofWeek;
  };
  const start = new Date(wallClockOf(after.getTime(), format));
  start.setUTCSeconds(0, 0);
  start.setUTCMinutes(start.getUTCMinutes() + 1);
  const firstDay = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate());
  const day = new Date(firstDay);
  for (let checked = 0; checked <= A_YEAR_OF_DAYS; checked++, day.setUTCDate(day.getUTCDate() + 1)) {
    if (!month.values.has(day.getUTCMonth() + 1) || !matchesDay(day)) continue;
    const sameDay = day.getTime() === firstDay;
    for (const h of [...hour.values].sort((a, b) => a - b)) {
      if (sameDay && h < start.getUTCHours()) continue;
      for (const m of [...minute.values].sort((a, b) => a - b)) {
        if (sameDay && h === start.getUTCHours() && m < start.getUTCMinutes()) continue;
        return new Date(momentOf(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), h, m), format));
      }
    }
  }
  return null;
}
