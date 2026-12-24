import { DateTime, IANAZone } from "luxon";

export function isValidTimezone(tz: string): boolean {
  return typeof tz === "string" && tz.length > 0 && IANAZone.isValidZone(tz);
}

export type DateParts = { year: number; month: number; day: number };
export type TimeParts = { hour: number; minute: number };

/** Accepts YYYY-MM-DD only. Slashed dates are ambiguous between regions. */
export function parseDate(input: string): DateParts | null {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(input.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = DateTime.fromObject({ year, month, day }, { zone: "UTC" });
  if (!dt.isValid) return null;
  return { year, month, day };
}

/** Accepts 24-hour "18:05" and 12-hour "6:05 PM", "6pm". */
export function parseTime(input: string): TimeParts | null {
  const s = input.trim().toLowerCase();
  let m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(s);
  if (m) {
    const hour = Number(m[1]);
    const minute = Number(m[2]);
    if (hour > 23 || minute > 59) return null;
    return { hour, minute };
  }
  m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)$/.exec(s);
  if (m) {
    let hour = Number(m[1]);
    const minute = m[2] ? Number(m[2]) : 0;
    if (hour < 1 || hour > 12 || minute > 59) return null;
    const pm = m[3].startsWith("p");
    if (hour === 12) hour = pm ? 12 : 0;
    else if (pm) hour += 12;
    return { hour, minute };
  }
  return null;
}

export type LocalToUtc =
  | { ok: true; utc: Date; ambiguous: boolean }
  | { ok: false; error: string };

/**
 * Turns a wall-clock time in an IANA zone into a UTC instant.
 * A time that does not exist (clocks jump forward) is an error.
 * A time that happens twice (clocks go back) resolves to the first one and
 * is flagged.
 */
export function localToUtc(date: DateParts, time: TimeParts, tz: string): LocalToUtc {
  if (!isValidTimezone(tz)) return { ok: false, error: `Unknown timezone "${tz}"` };
  const dt = DateTime.fromObject(
    { ...date, hour: time.hour, minute: time.minute, second: 0, millisecond: 0 },
    { zone: tz },
  );
  if (!dt.isValid) return { ok: false, error: "Not a real date" };
  if (dt.hour !== time.hour || dt.minute !== time.minute || dt.day !== date.day) {
    return {
      ok: false,
      error: `${pad(time.hour)}:${pad(time.minute)} does not exist on that date in ${tz} (clocks go forward)`,
    };
  }
  const candidates = dt.getPossibleOffsets();
  if (candidates.length > 1) {
    const first = candidates.reduce((a, b) => (a.toMillis() <= b.toMillis() ? a : b));
    return { ok: true, utc: first.toJSDate(), ambiguous: true };
  }
  return { ok: true, utc: dt.toJSDate(), ambiguous: false };
}

export type ParsedWhen = { ok: true; utc: Date } | { ok: false; error: string };

/**
 * Reads a time written by a person or an agent. With an offset or a Z
 * ("2027-01-05T09:00:00+05:30") it is an exact instant. Without one
 * ("2027-01-05 09:00") it is wall-clock time in `tz`.
 */
export function parseWhen(input: string, tz: string): ParsedWhen {
  const text = input.trim();
  if (/(z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    const dt = DateTime.fromISO(text.replace(" ", "T"), { setZone: true });
    if (!dt.isValid) return { ok: false, error: `"${input}" is not a valid ISO 8601 time` };
    return { ok: true, utc: dt.toJSDate() };
  }
  const m = text.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{1,2}:\d{2})(?::\d{2}(?:\.\d+)?)?$/);
  const date = m ? parseDate(m[1]) : null;
  const time = m ? parseTime(m[2]) : null;
  if (!date || !time) return { ok: false, error: `"${input}" is not a time. Use "YYYY-MM-DD HH:mm" or ISO 8601 with an offset` };
  const r = localToUtc(date, time, tz);
  return r.ok ? { ok: true, utc: r.utc } : r;
}

export function utcToLocal(utc: Date | string, tz: string): DateTime {
  const d = typeof utc === "string" ? DateTime.fromISO(utc, { zone: "utc" }) : DateTime.fromJSDate(utc, { zone: "utc" });
  return d.setZone(isValidTimezone(tz) ? tz : "UTC");
}

/** "2027-01-05" and "18:30" for filling date and time inputs. */
export function utcToLocalInputs(utc: Date | string, tz: string): { date: string; time: string } {
  const dt = utcToLocal(utc, tz);
  return { date: dt.toFormat("yyyy-LL-dd"), time: dt.toFormat("HH:mm") };
}

export function formatInZone(utc: Date | string, tz: string, fmt = "ccc d LLL yyyy, h:mm a"): string {
  return utcToLocal(utc, tz).toFormat(fmt);
}

/** Moves an instant to another calendar day in `tz`, keeping the wall-clock time. */
export function moveToLocalDate(utc: Date | string, date: DateParts, tz: string): LocalToUtc {
  const dt = utcToLocal(utc, tz);
  return localToUtc(date, { hour: dt.hour, minute: dt.minute }, tz);
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}
