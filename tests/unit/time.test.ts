import { describe, expect, it } from "vitest";
import { localToUtc, moveToLocalDate, parseDate, parseTime, parseWhen, utcToLocalInputs, formatInZone, isValidTimezone } from "@/lib/time";

const d = (s: string) => parseDate(s)!;
const t = (s: string) => parseTime(s)!;

describe("parseDate", () => {
  it("takes ISO dates", () => {
    expect(parseDate("2027-01-31")).toEqual({ year: 2027, month: 1, day: 31 });
    expect(parseDate(" 2027-3-5 ")).toEqual({ year: 2027, month: 3, day: 5 });
  });
  it("rejects slashed, impossible and empty dates", () => {
    expect(parseDate("01/31/2027")).toBeNull();
    expect(parseDate("31-01-2027")).toBeNull();
    expect(parseDate("2027-02-30")).toBeNull();
    expect(parseDate("2027-13-01")).toBeNull();
    expect(parseDate("")).toBeNull();
  });
  it("knows leap years", () => {
    expect(parseDate("2028-02-29")).not.toBeNull();
    expect(parseDate("2027-02-29")).toBeNull();
  });
});

describe("parseTime", () => {
  it("takes 24-hour times", () => {
    expect(parseTime("09:00")).toEqual({ hour: 9, minute: 0 });
    expect(parseTime("9:05")).toEqual({ hour: 9, minute: 5 });
    expect(parseTime("23:59")).toEqual({ hour: 23, minute: 59 });
    expect(parseTime("18:30:00")).toEqual({ hour: 18, minute: 30 });
  });
  it("takes 12-hour times", () => {
    expect(parseTime("6:30 PM")).toEqual({ hour: 18, minute: 30 });
    expect(parseTime("6pm")).toEqual({ hour: 18, minute: 0 });
    expect(parseTime("12:00 AM")).toEqual({ hour: 0, minute: 0 });
    expect(parseTime("12:15 pm")).toEqual({ hour: 12, minute: 15 });
    expect(parseTime("9 a.m.")).toEqual({ hour: 9, minute: 0 });
  });
  it("rejects nonsense", () => {
    expect(parseTime("24:00")).toBeNull();
    expect(parseTime("9:60")).toBeNull();
    expect(parseTime("13 PM")).toBeNull();
    expect(parseTime("noon")).toBeNull();
    expect(parseTime("")).toBeNull();
  });
});

describe("localToUtc", () => {
  it("converts with the zone's offset on that date", () => {
    // Winter: New York is UTC-5.
    expect(localToUtc(d("2027-01-15"), t("09:00"), "America/New_York")).toMatchObject({ ok: true, ambiguous: false });
    const winter = localToUtc(d("2027-01-15"), t("09:00"), "America/New_York");
    expect(winter.ok && winter.utc.toISOString()).toBe("2027-01-15T14:00:00.000Z");
    // Summer: UTC-4.
    const summer = localToUtc(d("2027-07-15"), t("09:00"), "America/New_York");
    expect(summer.ok && summer.utc.toISOString()).toBe("2027-07-15T13:00:00.000Z");
  });

  it("handles zones with half-hour offsets and no DST", () => {
    const r = localToUtc(d("2027-01-15"), t("18:00"), "Asia/Kolkata");
    expect(r.ok && r.utc.toISOString()).toBe("2027-01-15T12:30:00.000Z");
  });

  it("can land on the previous or next UTC day", () => {
    const tokyo = localToUtc(d("2027-01-15"), t("06:00"), "Asia/Tokyo");
    expect(tokyo.ok && tokyo.utc.toISOString()).toBe("2027-01-14T21:00:00.000Z");
    const la = localToUtc(d("2027-01-15"), t("20:00"), "America/Los_Angeles");
    expect(la.ok && la.utc.toISOString()).toBe("2027-01-16T04:00:00.000Z");
  });

  it("rejects a time skipped when clocks go forward", () => {
    // US spring forward: 14 March 2027, 02:00 -> 03:00.
    const r = localToUtc(d("2027-03-14"), t("02:30"), "America/New_York");
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/does not exist/);
    // The minute before and the first minute after both exist.
    expect(localToUtc(d("2027-03-14"), t("01:59"), "America/New_York").ok).toBe(true);
    const after = localToUtc(d("2027-03-14"), t("03:00"), "America/New_York");
    expect(after.ok && after.utc.toISOString()).toBe("2027-03-14T07:00:00.000Z");
  });

  it("flags a time that happens twice when clocks go back and uses the first", () => {
    // US fall back: 7 November 2027, 02:00 -> 01:00.
    const r = localToUtc(d("2027-11-07"), t("01:30"), "America/New_York");
    expect(r.ok && r.ambiguous).toBe(true);
    // First 01:30 is still EDT (UTC-4).
    expect(r.ok && r.utc.toISOString()).toBe("2027-11-07T05:30:00.000Z");
  });

  it("rejects an unknown zone", () => {
    expect(localToUtc(d("2027-01-15"), t("09:00"), "Mars/Olympus").ok).toBe(false);
    expect(isValidTimezone("Europe/London")).toBe(true);
    expect(isValidTimezone("EST5EDT_nope")).toBe(false);
  });
});

describe("display", () => {
  it("round-trips through the user's zone", () => {
    const r = localToUtc(d("2027-06-01"), t("18:45"), "Europe/Berlin");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(utcToLocalInputs(r.utc, "Europe/Berlin")).toEqual({ date: "2027-06-01", time: "18:45" });
      expect(utcToLocalInputs(r.utc, "UTC")).toEqual({ date: "2027-06-01", time: "16:45" });
      expect(formatInZone(r.utc, "Europe/Berlin", "yyyy-LL-dd HH:mm")).toBe("2027-06-01 18:45");
    }
  });

  it("keeps the wall-clock time when a post is dragged across a DST change", () => {
    // 09:00 New York on 10 March (EST) dragged to 20 March (EDT) stays 09:00 local.
    const before = localToUtc(d("2027-03-10"), t("09:00"), "America/New_York");
    expect(before.ok).toBe(true);
    if (!before.ok) return;
    const moved = moveToLocalDate(before.utc, d("2027-03-20"), "America/New_York");
    expect(moved.ok && moved.utc.toISOString()).toBe("2027-03-20T13:00:00.000Z");
    expect(before.utc.toISOString()).toBe("2027-03-10T14:00:00.000Z");
  });
});

describe("parseWhen", () => {
  it("reads a bare time as wall-clock time in the user's zone", () => {
    expect(parseWhen("2027-01-05 09:00", "Asia/Kolkata")).toEqual({ ok: true, utc: new Date("2027-01-05T03:30:00Z") });
    expect(parseWhen("2027-01-05T09:00", "America/New_York")).toEqual({ ok: true, utc: new Date("2027-01-05T14:00:00Z") });
    expect(parseWhen(" 2027-07-05T18:30:00 ", "Europe/London")).toEqual({ ok: true, utc: new Date("2027-07-05T17:30:00Z") });
  });

  it("reads a time with Z or an offset as an exact instant, whatever the user's zone", () => {
    expect(parseWhen("2027-01-05T09:00:00Z", "Asia/Kolkata")).toEqual({ ok: true, utc: new Date("2027-01-05T09:00:00Z") });
    expect(parseWhen("2027-01-05T09:00:00+05:30", "America/New_York")).toEqual({ ok: true, utc: new Date("2027-01-05T03:30:00Z") });
    expect(parseWhen("2027-01-05 09:00-0500", "UTC")).toEqual({ ok: true, utc: new Date("2027-01-05T14:00:00Z") });
  });

  it("refuses a wall-clock time that does not exist", () => {
    const r = parseWhen("2027-03-14 02:30", "America/New_York");
    expect(r.ok).toBe(false);
  });

  it("refuses things that are not times", () => {
    for (const bad of ["tomorrow", "2027-01-05", "09:00", "2027-13-45 09:00", "2027-01-05 25:00", "2027-02-30T09:00:00Z", ""]) {
      expect(parseWhen(bad, "UTC").ok, bad).toBe(false);
    }
  });
});
