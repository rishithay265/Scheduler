import { DateTime } from "luxon";
import { isValidTimezone } from "./time";

export type Slot = {
  /** "09:00" or "09:00:00", wall-clock in the user's timezone. */
  timeOfDay: string;
  /** ISO weekdays, 1 = Monday .. 7 = Sunday. */
  weekdays: number[];
  active: boolean;
};

export type FillItem = { accountIds: string[] };

export type FillOptions = {
  slots: Slot[];
  timezone: string;
  now: Date;
  /** Instants already taken, per account, as epoch milliseconds. */
  occupied: Map<string, Set<number>>;
  items: FillItem[];
  /** A slot closer than this to `now` is skipped. */
  minLeadMinutes?: number;
  horizonDays?: number;
};

/**
 * Upcoming slot instants in ascending order, strictly after `after`.
 * A slot time that does not exist on a given day (clocks jump forward) is
 * skipped for that day. One that happens twice uses the first.
 */
export function* slotOccurrences(
  slots: Slot[],
  timezone: string,
  after: Date,
  horizonDays = 366,
): Generator<Date> {
  if (!isValidTimezone(timezone)) throw new Error(`Unknown timezone "${timezone}"`);
  const active = slots
    .filter((s) => s.active && s.weekdays.length > 0)
    .map((s) => {
      const [h, m] = s.timeOfDay.split(":").map(Number);
      return { hour: h, minute: m, weekdays: new Set(s.weekdays) };
    })
    .filter((s) => Number.isInteger(s.hour) && Number.isInteger(s.minute));
  if (active.length === 0) return;

  const afterMs = after.getTime();
  const startDay = DateTime.fromJSDate(after, { zone: timezone }).startOf("day");
  for (let i = 0; i <= horizonDays; i++) {
    const day = startDay.plus({ days: i });
    const instants: number[] = [];
    for (const s of active) {
      if (!s.weekdays.has(day.weekday)) continue;
      const dt = DateTime.fromObject(
        { year: day.year, month: day.month, day: day.day, hour: s.hour, minute: s.minute },
        { zone: timezone },
      );
      if (!dt.isValid || dt.hour !== s.hour || dt.minute !== s.minute) continue;
      const candidates = dt.getPossibleOffsets();
      const ms = Math.min(...candidates.map((c) => c.toMillis()));
      if (ms > afterMs) instants.push(ms);
    }
    instants.sort((a, b) => a - b);
    let last = -1;
    for (const ms of instants) {
      if (ms === last) continue;
      last = ms;
      yield new Date(ms);
    }
  }
}

/**
 * Gives each item, in order, the earliest slot that is free for all of its
 * accounts. Returns null for an item when nothing is free inside the horizon.
 * Does not mutate `occupied`.
 */
export function fillSlots(opts: FillOptions): (Date | null)[] {
  const lead = (opts.minLeadMinutes ?? 5) * 60_000;
  const after = new Date(opts.now.getTime() + lead);
  const taken = new Map<string, Set<number>>();
  for (const [k, v] of opts.occupied) taken.set(k, new Set(v));

  // Materialise occurrences lazily and share them between items.
  const gen = slotOccurrences(opts.slots, opts.timezone, after, opts.horizonDays ?? 366);
  const seen: number[] = [];
  let exhausted = false;
  const at = (i: number): number | null => {
    while (!exhausted && seen.length <= i) {
      const n = gen.next();
      if (n.done) exhausted = true;
      else seen.push(n.value.getTime());
    }
    return i < seen.length ? seen[i] : null;
  };

  return opts.items.map((item) => {
    for (let i = 0; ; i++) {
      const ms = at(i);
      if (ms === null) return null;
      const free = item.accountIds.every((a) => !taken.get(a)?.has(ms));
      if (!free) continue;
      for (const a of item.accountIds) {
        if (!taken.has(a)) taken.set(a, new Set());
        taken.get(a)!.add(ms);
      }
      return new Date(ms);
    }
  });
}
