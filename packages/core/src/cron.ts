const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of week", min: 0, max: 7 },
] as const;

export class CronError extends Error {}

function parseNumber(token: string, min: number, max: number, field: string): number {
  if (!/^\d+$/.test(token)) throw new CronError(`Invalid ${field} value: ${token}`);
  const value = Number(token);
  if (value < min || value > max) throw new CronError(`${field} value ${value} is outside ${min}-${max}`);
  return value;
}

function parseField(expr: string, spec: (typeof FIELDS)[number]): Set<number> {
  const values = new Set<number>();
  if (expr === "") throw new CronError(`Empty ${spec.name} field`);
  for (const part of expr.split(",")) {
    if (part === "") throw new CronError(`Empty list item in ${spec.name}`);
    const [rangePart, stepPart, extra] = part.split("/");
    if (extra !== undefined || rangePart === undefined) throw new CronError(`Invalid ${spec.name} item: ${part}`);
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart) || Number(stepPart) < 1) throw new CronError(`Invalid step in ${spec.name}: ${part}`);
      step = Number(stepPart);
    }
    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = spec.min;
      end = spec.max;
    } else if (rangePart.includes("-")) {
      const [a, b, more] = rangePart.split("-");
      if (more !== undefined || a === undefined || b === undefined) throw new CronError(`Invalid range in ${spec.name}: ${part}`);
      start = parseNumber(a, spec.min, spec.max, spec.name);
      end = parseNumber(b, spec.min, spec.max, spec.name);
      if (start > end) throw new CronError(`Range start is after end in ${spec.name}: ${part}`);
    } else {
      start = parseNumber(rangePart, spec.min, spec.max, spec.name);
      end = stepPart !== undefined ? spec.max : start;
    }
    for (let value = start; value <= end; value += step) {
      values.add(spec.name === "day of week" && value === 7 ? 0 : value);
    }
  }
  return values;
}

interface ParsedCron {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domRestricted: boolean;
  dowRestricted: boolean;
}

export function parseCron(expr: string): ParsedCron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new CronError("Cron expression must have five fields: minute hour day-of-month month day-of-week");
  const [minute, hour, dom, month, dow] = parts as [string, string, string, string, string];
  return {
    minute: parseField(minute, FIELDS[0]),
    hour: parseField(hour, FIELDS[1]),
    dom: parseField(dom, FIELDS[2]),
    month: parseField(month, FIELDS[3]),
    dow: parseField(dow, FIELDS[4]),
    domRestricted: dom !== "*",
    dowRestricted: dow !== "*",
  };
}

export function isValidCron(expr: string): boolean {
  try {
    parseCron(expr);
    return true;
  } catch {
    return false;
  }
}

function matchesDay(cron: ParsedCron, date: Date): boolean {
  const domMatch = cron.dom.has(date.getDate());
  const dowMatch = cron.dow.has(date.getDay());
  if (cron.domRestricted && cron.dowRestricted) return domMatch || dowMatch;
  if (cron.domRestricted) return domMatch;
  if (cron.dowRestricted) return dowMatch;
  return true;
}

/** True when the local time of `date` (to the minute) matches the cron expression. */
export function cronMatches(expr: string, date: Date): boolean {
  const cron = parseCron(expr);
  return (
    cron.minute.has(date.getMinutes()) &&
    cron.hour.has(date.getHours()) &&
    cron.month.has(date.getMonth() + 1) &&
    matchesDay(cron, date)
  );
}

/**
 * Next matching local time strictly after `from`, or null if none in the next
 * 366 days. Useful for showing "next run" in the dashboard.
 */
export function nextCronRun(expr: string, from: Date = new Date()): Date | null {
  const cron = parseCron(expr);
  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);
  const limit = new Date(from.getTime());
  limit.setDate(limit.getDate() + 366);
  // Step by minutes. Callers use this for display, not for hot loops.
  while (cursor <= limit) {
    if (
      cron.month.has(cursor.getMonth() + 1) &&
      matchesDay(cron, cursor) &&
      cron.hour.has(cursor.getHours()) &&
      cron.minute.has(cursor.getMinutes())
    ) {
      return new Date(cursor.getTime());
    }
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  return null;
}

/** Minute key used to deduplicate schedule runs: YYYY-MM-DDTHH:MM in local time. */
export function minuteKey(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
