import { describe, expect, it } from "vitest";
import { fillSlots, slotOccurrences, type Slot } from "@/lib/slots";

const everyDay = [1, 2, 3, 4, 5, 6, 7];
const nineAndSix: Slot[] = [
  { timeOfDay: "18:00", weekdays: everyDay, active: true },
  { timeOfDay: "09:00:00", weekdays: everyDay, active: true },
];
const iso = (dates: (Date | null)[]) => dates.map((x) => x?.toISOString() ?? null);
const take = (gen: Generator<Date>, n: number) => {
  const out: string[] = [];
  for (const x of gen) {
    out.push(x.toISOString());
    if (out.length === n) break;
  }
  return out;
};

describe("slotOccurrences", () => {
  it("lists slots in time order starting after now", () => {
    // 10:00 UTC on 15 Jan: the 09:00 slot is gone for today.
    const now = new Date("2027-01-15T10:00:00Z");
    expect(take(slotOccurrences(nineAndSix, "UTC", now), 4)).toEqual([
      "2027-01-15T18:00:00.000Z",
      "2027-01-16T09:00:00.000Z",
      "2027-01-16T18:00:00.000Z",
      "2027-01-17T09:00:00.000Z",
    ]);
  });

  it("uses the user's zone, not UTC", () => {
    const now = new Date("2027-01-15T00:00:00Z"); // 19:00 on the 14th in New York
    expect(take(slotOccurrences(nineAndSix, "America/New_York", now), 2)).toEqual([
      "2027-01-15T14:00:00.000Z",
      "2027-01-15T23:00:00.000Z",
    ]);
  });

  it("respects weekdays", () => {
    const weekdaysOnly: Slot[] = [{ timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5], active: true }];
    // 15 Jan 2027 is a Friday.
    const now = new Date("2027-01-15T12:00:00Z");
    expect(take(slotOccurrences(weekdaysOnly, "UTC", now), 2)).toEqual([
      "2027-01-18T09:00:00.000Z",
      "2027-01-19T09:00:00.000Z",
    ]);
  });

  it("keeps the wall-clock time across a DST change", () => {
    const now = new Date("2027-03-13T15:00:00Z");
    const nine: Slot[] = [{ timeOfDay: "09:00", weekdays: everyDay, active: true }];
    expect(take(slotOccurrences(nine, "America/New_York", now), 2)).toEqual([
      "2027-03-14T13:00:00.000Z", // EDT from today
      "2027-03-15T13:00:00.000Z",
    ]);
  });

  it("skips a slot that does not exist on the spring-forward day", () => {
    const now = new Date("2027-03-13T12:00:00Z");
    const halfTwo: Slot[] = [{ timeOfDay: "02:30", weekdays: everyDay, active: true }];
    expect(take(slotOccurrences(halfTwo, "America/New_York", now), 2)).toEqual([
      "2027-03-15T06:30:00.000Z",
      "2027-03-16T06:30:00.000Z",
    ]);
  });

  it("ignores inactive slots and yields nothing when none are active", () => {
    const off: Slot[] = [{ timeOfDay: "09:00", weekdays: everyDay, active: false }];
    expect(take(slotOccurrences(off, "UTC", new Date()), 1)).toEqual([]);
  });
});

describe("fillSlots", () => {
  const now = new Date("2027-01-15T10:00:00Z");

  it("fills in order", () => {
    const out = fillSlots({
      slots: nineAndSix,
      timezone: "UTC",
      now,
      occupied: new Map(),
      items: [{ accountIds: ["a"] }, { accountIds: ["a"] }, { accountIds: ["a"] }],
    });
    expect(iso(out)).toEqual([
      "2027-01-15T18:00:00.000Z",
      "2027-01-16T09:00:00.000Z",
      "2027-01-16T18:00:00.000Z",
    ]);
  });

  it("skips slots already taken by that account", () => {
    const occupied = new Map([["a", new Set([Date.parse("2027-01-15T18:00:00Z"), Date.parse("2027-01-16T18:00:00Z")])]]);
    const out = fillSlots({
      slots: nineAndSix,
      timezone: "UTC",
      now,
      occupied,
      items: [{ accountIds: ["a"] }, { accountIds: ["a"] }],
    });
    expect(iso(out)).toEqual(["2027-01-16T09:00:00.000Z", "2027-01-17T09:00:00.000Z"]);
    // The caller's map is untouched.
    expect(occupied.get("a")!.size).toBe(2);
  });

  it("tracks each account separately", () => {
    const out = fillSlots({
      slots: nineAndSix,
      timezone: "UTC",
      now,
      occupied: new Map(),
      items: [{ accountIds: ["a"] }, { accountIds: ["b"] }, { accountIds: ["a"] }],
    });
    expect(iso(out)).toEqual([
      "2027-01-15T18:00:00.000Z",
      "2027-01-15T18:00:00.000Z",
      "2027-01-16T09:00:00.000Z",
    ]);
  });

  it("puts a post for two accounts in a slot free for both", () => {
    const occupied = new Map([["b", new Set([Date.parse("2027-01-15T18:00:00Z")])]]);
    const out = fillSlots({
      slots: nineAndSix,
      timezone: "UTC",
      now,
      occupied,
      items: [{ accountIds: ["a", "b"] }, { accountIds: ["a"] }],
    });
    expect(iso(out)).toEqual(["2027-01-16T09:00:00.000Z", "2027-01-15T18:00:00.000Z"]);
  });

  it("does not use a slot that is about to pass", () => {
    const out = fillSlots({
      slots: nineAndSix,
      timezone: "UTC",
      now: new Date("2027-01-15T17:58:00Z"),
      occupied: new Map(),
      items: [{ accountIds: ["a"] }],
      minLeadMinutes: 5,
    });
    expect(iso(out)).toEqual(["2027-01-16T09:00:00.000Z"]);
  });

  it("returns null when nothing is free inside the horizon", () => {
    const out = fillSlots({
      slots: [{ timeOfDay: "09:00", weekdays: [1], active: true }],
      timezone: "UTC",
      now,
      occupied: new Map(),
      items: [{ accountIds: ["a"] }, { accountIds: ["a"] }, { accountIds: ["a"] }],
      horizonDays: 10,
    });
    expect(iso(out)).toEqual(["2027-01-18T09:00:00.000Z", "2027-01-25T09:00:00.000Z", null]);
  });

  it("fills 30 posts into two daily slots over 15 days with no repeats", () => {
    const out = fillSlots({
      slots: nineAndSix,
      timezone: "Asia/Kolkata",
      now,
      occupied: new Map(),
      items: Array.from({ length: 30 }, () => ({ accountIds: ["a"] })),
    });
    const times = iso(out);
    expect(new Set(times).size).toBe(30);
    expect([...times].sort()).toEqual(times);
    expect(times[0]).toBe("2027-01-15T12:30:00.000Z"); // 18:00 IST
    expect(times[29]).toBe("2027-01-30T03:30:00.000Z"); // 09:00 IST, 15 days on
  });
});
