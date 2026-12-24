import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseCsv, CSV_COLUMNS, type CsvAccount, type CsvContext, type CsvMedia } from "@/lib/csv";
import type { Slot } from "@/lib/slots";

const MB = 1024 * 1024;
const accounts: CsvAccount[] = [
  { id: "ig1", platform: "instagram", username: "brand", status: "active" },
  { id: "x1", platform: "x", username: "brand", status: "active" },
  { id: "x2", platform: "x", username: "Founder", status: "needs_reconnect" },
];
const media = (filename: string, over: Partial<CsvMedia> = {}): CsvMedia => ({
  key: `m-${filename}`, filename, mimeType: "image/jpeg", kind: "image", sizeBytes: MB, width: 1080, height: 1080,
  durationMs: null, fromThisImport: true, ...over,
});
const slots: Slot[] = [
  { timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5, 6, 7], active: true },
  { timeOfDay: "18:00", weekdays: [1, 2, 3, 4, 5, 6, 7], active: true },
];
const ctx = (over: Partial<CsvContext> = {}): CsvContext => ({
  accounts,
  media: [media("a.jpg"), media("b.jpg"), media("c.png", { mimeType: "image/png" })],
  timezone: "America/New_York",
  now: new Date("2027-01-10T12:00:00Z"),
  slots,
  occupied: new Map(),
  ...over,
});
const header = CSV_COLUMNS.join(",");
const csv = (...lines: string[]) => [header, ...lines].join("\n");

describe("CSV file checks", () => {
  it("rejects a file with missing columns", () => {
    const r = parseCsv("caption,platform,date\nhi,x,2027-01-15", ctx());
    expect(r.fileErrors[0]).toMatch(/Missing columns: media_filename, account, time/);
    expect(r.rows).toEqual([]);
  });
  it("rejects a header-only file", () => {
    expect(parseCsv(header + "\n", ctx()).fileErrors[0]).toMatch(/no rows/);
  });
  it("rejects more than 500 rows", () => {
    const lines = Array.from({ length: 501 }, () => "hi,,x,brand,2027-01-15,09:00");
    expect(parseCsv(csv(...lines), ctx()).fileErrors[0]).toMatch(/501 rows/);
  });
  it("accepts headers in any case and order, a BOM, CRLF and extra columns", () => {
    const text = "\uFEFFTime,Date,ACCOUNT,Platform,Media_Filename,Caption,notes\r\n09:00,2027-01-15,@brand,x,,hello,ignore me\r\n";
    const r = parseCsv(text, ctx());
    expect(r.fileErrors).toEqual([]);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].errors).toEqual([]);
    expect(r.rows[0].post?.caption).toBe("hello");
  });
});

describe("CSV rows", () => {
  it("parses a valid row and converts the time from the user's zone to UTC", () => {
    const r = parseCsv(csv("Hello world,a.jpg,instagram,@brand,2027-01-15,09:00"), ctx());
    const row = r.rows[0];
    expect(row.line).toBe(2);
    expect(row.errors).toEqual([]);
    expect(row.post).toEqual({
      caption: "Hello world",
      mediaKeys: ["m-a.jpg"],
      targets: [{ accountId: "ig1", platform: "instagram", username: "brand" }],
      scheduledAt: "2027-01-15T14:00:00.000Z",
      fromSlot: false,
    });
  });

  it("keeps commas, quotes and line breaks inside a quoted caption", () => {
    const r = parseCsv(csv('"Line one, with a comma\nand ""quotes""",a.jpg,instagram,brand,2027-01-15,09:00'), ctx());
    expect(r.rows[0].errors).toEqual([]);
    expect(r.rows[0].post?.caption).toBe('Line one, with a comma\nand "quotes"');
  });

  it("accepts platform aliases, handle case and 12-hour times", () => {
    const r = parseCsv(csv("hi,,Twitter,@BRAND,2027-01-15,6:30 PM", "hi,a.jpg,IG,Brand,2027-01-15,6pm"), ctx());
    expect(r.rows.map((x) => x.errors)).toEqual([[], []]);
    expect(r.rows[0].post?.targets[0].accountId).toBe("x1");
    expect(r.rows[0].post?.scheduledAt).toBe("2027-01-15T23:30:00.000Z");
    expect(r.rows[1].post?.targets[0].accountId).toBe("ig1");
  });

  it("sends one row to two accounts with |", () => {
    const r = parseCsv(csv("both,a.jpg,instagram|x,@brand|@brand,2027-01-15,09:00"), ctx());
    expect(r.rows[0].errors).toEqual([]);
    expect(r.rows[0].post?.targets.map((t) => t.accountId)).toEqual(["ig1", "x1"]);
  });

  it("reports each problem on its own row and leaves good rows alone", () => {
    const r = parseCsv(
      csv(
        "ok,a.jpg,instagram,brand,2027-01-15,09:00",
        "bad platform,a.jpg,facebook,brand,2027-01-15,09:00",
        "bad account,a.jpg,x,nobody,2027-01-15,09:00",
        "missing file,zzz.jpg,instagram,brand,2027-01-15,09:00",
        "bad date,a.jpg,instagram,brand,15/01/2027,09:00",
        "bad time,a.jpg,instagram,brand,2027-01-15,25:00",
        "past,a.jpg,instagram,brand,2026-12-01,09:00",
        "no time,a.jpg,instagram,brand,2027-01-15,",
        "mismatch,a.jpg,instagram|x,brand,2027-01-15,09:00",
        ",,x,brand,2027-01-15,10:00",
        "no media for ig,,instagram,brand,2027-01-15,11:00",
        "png to ig,c.png,instagram,brand,2027-01-15,12:00",
        ",,,,,",
      ),
      ctx(),
    );
    const errs = r.rows.map((x) => x.errors.join(" | "));
    expect(errs[0]).toBe("");
    expect(errs[1]).toMatch(/Unknown platform "facebook"/);
    expect(errs[2]).toMatch(/No connected X account named @nobody/);
    expect(errs[3]).toMatch(/File "zzz.jpg" was not uploaded/);
    expect(errs[4]).toMatch(/date "15\/01\/2027" is not valid/);
    expect(errs[5]).toMatch(/time "25:00" is not valid/);
    expect(errs[6]).toMatch(/in the past/);
    expect(errs[7]).toMatch(/time is empty/);
    expect(errs[8]).toMatch(/platform lists 2 and account lists 1/);
    expect(errs[9]).toMatch(/needs text or media/);
    expect(errs[10]).toMatch(/Instagram needs an image or a video/);
    expect(errs[11]).toMatch(/only takes JPEG/);
    // Row numbers match the file, header is line 1. The all-empty line is dropped.
    expect(r.rows.map((x) => x.line)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(r.rows.filter((x) => x.post).length).toBe(1);
  });

  it("checks caption length per platform", () => {
    const long = "a".repeat(300);
    const r = parseCsv(csv(`${long},a.jpg,x,brand,2027-01-15,09:00`, `${long},a.jpg,instagram,brand,2027-01-15,09:00`), ctx());
    expect(r.rows[0].errors[0]).toMatch(/300 of 280/);
    expect(r.rows[1].errors).toEqual([]);
  });

  it("rejects a time lost to DST and warns on one that happens twice", () => {
    const r = parseCsv(
      csv("gap,,x,brand,2027-03-14,02:30", "twice,,x,brand,2027-11-07,01:30"),
      ctx(),
    );
    expect(r.rows[0].errors[0]).toMatch(/does not exist/);
    expect(r.rows[1].errors).toEqual([]);
    expect(r.rows[1].warnings[0]).toMatch(/happens twice/);
    expect(r.rows[1].post?.scheduledAt).toBe("2027-11-07T05:30:00.000Z");
  });

  it("warns, without blocking, on reconnect-needed accounts, duplicates and links", () => {
    const r = parseCsv(
      csv(
        "hi,,x,founder,2027-01-15,09:00",
        "same,,x,brand,2027-01-15,09:00",
        "same,,x,brand,2027-01-15,09:00",
        "link https://example.com,,x,brand,2027-01-16,09:00",
      ),
      ctx(),
    );
    expect(r.rows.every((x) => x.errors.length === 0)).toBe(true);
    expect(r.rows[0].warnings[0]).toMatch(/needs reconnecting/);
    expect(r.rows[1].warnings).toEqual([]);
    expect(r.rows[2].warnings[0]).toMatch(/Same caption, account and time/);
    expect(r.rows[3].warnings[0]).toMatch(/link/);
  });

  it("prefers a file dropped with the CSV over an older library file of the same name", () => {
    const r = parseCsv(
      csv("hi,a.jpg,instagram,brand,2027-01-15,09:00"),
      ctx({
        media: [
          media("a.jpg", { key: "old", fromThisImport: false, createdAt: "2026-01-01T00:00:00Z" }),
          media("A.JPG", { key: "new", fromThisImport: true }),
        ],
      }),
    );
    expect(r.rows[0].post?.mediaKeys).toEqual(["new"]);
    expect(r.rows[0].warnings).toEqual([]);
  });

  it("builds a carousel from several files and rejects a repeated one", () => {
    const r = parseCsv(
      csv("two,a.jpg|b.jpg,instagram,brand,2027-01-15,09:00", "dup,a.jpg|a.jpg,instagram,brand,2027-01-15,10:00"),
      ctx(),
    );
    expect(r.rows[0].post?.mediaKeys).toEqual(["m-a.jpg", "m-b.jpg"]);
    expect(r.rows[1].errors[0]).toMatch(/listed twice/);
  });
});

describe("CSV rows without a date use posting slots", () => {
  it("fills free slots in file order, around fixed-time rows and existing posts", () => {
    const occupied = new Map([["ig1", new Set([Date.parse("2027-01-10T23:00:00Z")])]]); // 18:00 NY on the 10th
    const r = parseCsv(
      csv(
        "slot 1,a.jpg,instagram,brand,,",
        "fixed,a.jpg,instagram,brand,2027-01-11,09:00",
        "slot 2,a.jpg,instagram,brand,,",
        "slot 3,a.jpg,instagram,brand,,",
      ),
      ctx({ occupied }),
    );
    expect(r.rows.map((x) => x.errors)).toEqual([[], [], [], []]);
    expect(r.rows.map((x) => x.post?.scheduledAt)).toEqual([
      "2027-01-10T14:00:00.000Z", // 09:00 today, still two hours away
      "2027-01-11T14:00:00.000Z", // the fixed row
      "2027-01-11T23:00:00.000Z", // 18:00 today is taken and so is 09:00 tomorrow
      "2027-01-12T14:00:00.000Z",
    ]);
    expect(r.rows.map((x) => x.post?.fromSlot)).toEqual([true, false, true, true]);
  });

  it("errors when there are no slots to use", () => {
    const r = parseCsv(csv("hi,a.jpg,instagram,brand,,"), ctx({ slots: [] }));
    expect(r.rows[0].errors[0]).toMatch(/no posting slots/);
  });

  it("does not hand a slot to a row that has other errors", () => {
    const r = parseCsv(csv("bad,zzz.jpg,instagram,brand,,", "good,a.jpg,instagram,brand,,"), ctx());
    expect(r.rows[0].post).toBeNull();
    expect(r.rows[1].post?.scheduledAt).toBe("2027-01-10T14:00:00.000Z");
  });
});

describe("30-row import", () => {
  it("accepts 30 valid rows", () => {
    const lines = Array.from({ length: 30 }, (_, i) => {
      const day = String(11 + Math.floor(i / 2)).padStart(2, "0");
      const time = i % 2 === 0 ? "09:00" : "18:00";
      const platform = i % 3 === 0 ? "x" : "instagram";
      return `Post ${i + 1},a.jpg,${platform},brand,2027-01-${day},${time}`;
    });
    const r = parseCsv(csv(...lines), ctx());
    expect(r.fileErrors).toEqual([]);
    expect(r.rows).toHaveLength(30);
    expect(r.rows.filter((x) => x.errors.length > 0)).toEqual([]);
    expect(new Set(r.rows.map((x) => x.post!.scheduledAt)).size).toBe(30);
  });

  it("ships a sample CSV whose 30 rows all validate once the handles are yours", () => {
    const text = readFileSync(path.resolve(import.meta.dirname, "../../public/sample/sample-posts.csv"), "utf8");
    const r = parseCsv(text, {
      accounts: [
        { id: "ig", platform: "instagram", username: "your_instagram_handle", status: "active" },
        { id: "x", platform: "x", username: "your_x_handle", status: "active" },
      ],
      media: [
        media("sample-1.jpg", { width: 1080, height: 1080 }),
        media("sample-2.jpg", { width: 1080, height: 1350 }),
        media("sample-3.jpg", { width: 1200, height: 675 }),
      ],
      timezone: "Asia/Kolkata",
      now: new Date("2026-12-24T00:00:00Z"),
      slots: [],
      occupied: new Map(),
    });
    expect(r.fileErrors).toEqual([]);
    expect(r.rows).toHaveLength(30);
    expect(r.rows.flatMap((x) => x.errors)).toEqual([]);
    expect(r.rows.flatMap((x) => x.warnings)).toEqual([]);
    expect(r.rows.filter((x) => x.post?.targets[0].platform === "instagram")).toHaveLength(10);
  });
});
