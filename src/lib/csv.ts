import Papa from "papaparse";
import { MAX_CSV_ROWS, PLATFORM_LABEL, INSTAGRAM_LIMITS, type Platform } from "./platforms/limits";
import { fillSlots, type Slot } from "./slots";
import { localToUtc, parseDate, parseTime, utcToLocal } from "./time";
import { validateTarget, type MediaInfo } from "./validation";

export const CSV_COLUMNS = ["caption", "media_filename", "platform", "account", "date", "time"] as const;

export type CsvAccount = {
  id: string;
  platform: Platform;
  username: string;
  status: "active" | "needs_reconnect";
};

export type CsvMedia = MediaInfo & {
  /** Library id, or a temporary key for a file that is part of this import. */
  key: string;
  /** Files dropped with the CSV win over older library files of the same name. */
  fromThisImport: boolean;
  createdAt?: string;
};

export type CsvContext = {
  accounts: CsvAccount[];
  media: CsvMedia[];
  timezone: string;
  now: Date;
  slots: Slot[];
  /** Instants already taken per account, epoch ms. */
  occupied: Map<string, Set<number>>;
  /** Posts already on the calendar per account and local day, "accountId|yyyy-mm-dd". */
  existingPerDay?: Map<string, number>;
};

export type CsvRowPost = {
  caption: string;
  mediaKeys: string[];
  targets: { accountId: string; platform: Platform; username: string }[];
  /** UTC instant, ISO string. */
  scheduledAt: string;
  fromSlot: boolean;
};

export type CsvRow = {
  /** 1-based line in the file, counting the header as line 1. */
  line: number;
  raw: Record<(typeof CSV_COLUMNS)[number], string>;
  errors: string[];
  warnings: string[];
  post: CsvRowPost | null;
};

export type CsvResult = {
  fileErrors: string[];
  rows: CsvRow[];
};

const PLATFORM_ALIASES: Record<string, Platform> = {
  instagram: "instagram",
  ig: "instagram",
  insta: "instagram",
  x: "x",
  twitter: "x",
};

const splitList = (s: string) =>
  s
    .split("|")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

const normHandle = (s: string) => s.trim().replace(/^@/, "").toLowerCase();

export function parseCsv(text: string, ctx: CsvContext): CsvResult {
  const parsed = Papa.parse<Record<string, string>>(text.replace(/^\uFEFF/, ""), {
    header: true,
    skipEmptyLines: "greedy",
    transformHeader: (h) => h.trim().toLowerCase(),
  });

  const fileErrors: string[] = [];
  const fields = parsed.meta.fields ?? [];
  const missing = CSV_COLUMNS.filter((c) => !fields.includes(c));
  if (missing.length > 0) {
    fileErrors.push(`Missing column${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}. Expected ${CSV_COLUMNS.join(", ")}.`);
    return { fileErrors, rows: [] };
  }
  if (parsed.data.length === 0) {
    fileErrors.push("The file has a header and no rows.");
    return { fileErrors, rows: [] };
  }
  if (parsed.data.length > MAX_CSV_ROWS) {
    fileErrors.push(`The file has ${parsed.data.length} rows. The limit is ${MAX_CSV_ROWS}.`);
    return { fileErrors, rows: [] };
  }

  // Papaparse reports structural problems (wrong field count, bad quotes) by row index.
  const structural = new Map<number, string[]>();
  for (const e of parsed.errors) {
    if (typeof e.row !== "number") continue;
    const list = structural.get(e.row) ?? [];
    list.push(e.message);
    structural.set(e.row, list);
  }

  const mediaByName = new Map<string, CsvMedia[]>();
  for (const m of ctx.media) {
    const k = m.filename.trim().toLowerCase();
    const list = mediaByName.get(k) ?? [];
    list.push(m);
    mediaByName.set(k, list);
  }

  type Pending = { row: CsvRow; accountIds: string[] };
  const needSlot: Pending[] = [];
  const perDay = new Map<string, number>(ctx.existingPerDay ?? []);
  const occupied = new Map<string, Set<number>>();
  for (const [k, v] of ctx.occupied) occupied.set(k, new Set(v));
  const seen = new Set<string>();

  const rows: CsvRow[] = parsed.data.map((rec, i) => {
    const raw = {
      caption: (rec.caption ?? "").replace(/\r\n/g, "\n"),
      media_filename: (rec.media_filename ?? "").trim(),
      platform: (rec.platform ?? "").trim(),
      account: (rec.account ?? "").trim(),
      date: (rec.date ?? "").trim(),
      time: (rec.time ?? "").trim(),
    };
    const row: CsvRow = { line: i + 2, raw, errors: [...(structural.get(i) ?? [])], warnings: [], post: null };

    // platform + account
    const platformTokens = splitList(raw.platform);
    const accountTokens = splitList(raw.account);
    const targets: CsvRowPost["targets"] = [];
    if (platformTokens.length === 0) row.errors.push("platform is empty. Use instagram or x.");
    if (accountTokens.length === 0) row.errors.push("account is empty. Use the account's handle.");
    if (platformTokens.length > 0 && accountTokens.length > 0) {
      if (platformTokens.length !== accountTokens.length) {
        row.errors.push(
          `platform lists ${platformTokens.length} and account lists ${accountTokens.length}. Give one account per platform, separated by |.`,
        );
      } else {
        platformTokens.forEach((p, idx) => {
          const platform = PLATFORM_ALIASES[p.toLowerCase()];
          if (!platform) {
            row.errors.push(`Unknown platform "${p}". Use instagram or x.`);
            return;
          }
          const handle = normHandle(accountTokens[idx]);
          const account = ctx.accounts.find((a) => a.platform === platform && a.username.toLowerCase() === handle);
          if (!account) {
            row.errors.push(`No connected ${PLATFORM_LABEL[platform]} account named @${handle}.`);
            return;
          }
          if (targets.some((t) => t.accountId === account.id)) {
            row.errors.push(`@${handle} is listed twice.`);
            return;
          }
          if (account.status !== "active") {
            row.warnings.push(`@${handle} needs reconnecting before this can publish.`);
          }
          targets.push({ accountId: account.id, platform, username: account.username });
        });
      }
    }

    // media
    const media: CsvMedia[] = [];
    for (const name of splitList(raw.media_filename)) {
      const matches = mediaByName.get(name.toLowerCase()) ?? [];
      if (matches.length === 0) {
        row.errors.push(`File "${name}" was not uploaded. Add it to the drop area or the media library.`);
        continue;
      }
      const fresh = matches.filter((m) => m.fromThisImport);
      const pool = fresh.length > 0 ? fresh : matches;
      const pick = [...pool].sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))[0];
      if (pool.length > 1) row.warnings.push(`${pool.length} files are named "${name}". Using the newest.`);
      if (media.some((m) => m.key === pick.key)) {
        row.errors.push(`File "${name}" is listed twice.`);
        continue;
      }
      media.push(pick);
    }

    // per-platform caption and media rules
    for (const t of targets) {
      for (const issue of validateTarget(t.platform, raw.caption, media)) {
        (issue.level === "error" ? row.errors : row.warnings).push(issue.message);
      }
    }
    row.errors = [...new Set(row.errors)];
    row.warnings = [...new Set(row.warnings)];

    // date + time
    let scheduled: Date | null = null;
    let wantsSlot = false;
    if (raw.date === "" && raw.time === "") {
      wantsSlot = true;
      if (!ctx.slots.some((s) => s.active)) {
        row.errors.push("date and time are empty and you have no posting slots. Add slots in Settings or fill in both.");
      }
    } else if (raw.date === "" || raw.time === "") {
      row.errors.push(`${raw.date === "" ? "date" : "time"} is empty. Fill in both, or leave both empty to use the next free slot.`);
    } else {
      const d = parseDate(raw.date);
      const t = parseTime(raw.time);
      if (!d) row.errors.push(`date "${raw.date}" is not valid. Use YYYY-MM-DD, for example 2027-01-31.`);
      if (!t) row.errors.push(`time "${raw.time}" is not valid. Use 18:30 or 6:30 PM.`);
      if (d && t) {
        const r = localToUtc(d, t, ctx.timezone);
        if (!r.ok) row.errors.push(r.error);
        else if (r.utc.getTime() <= ctx.now.getTime()) row.errors.push("That time is in the past.");
        else {
          scheduled = r.utc;
          if (r.ambiguous) {
            row.warnings.push(`${raw.time} happens twice on ${raw.date} in ${ctx.timezone} (clocks go back). Using the first.`);
          }
        }
      }
    }

    if (row.errors.length > 0) return row;

    const post: CsvRowPost = {
      caption: raw.caption,
      mediaKeys: media.map((m) => m.key),
      targets,
      scheduledAt: "",
      fromSlot: wantsSlot,
    };
    row.post = post;

    if (scheduled) {
      post.scheduledAt = scheduled.toISOString();
      noteScheduled(row, scheduled);
    } else {
      needSlot.push({ row, accountIds: targets.map((t) => t.accountId) });
    }
    return row;
  });

  function noteScheduled(row: CsvRow, when: Date) {
    const post = row.post!;
    const ms = when.getTime();
    const day = utcToLocal(when, ctx.timezone).toFormat("yyyy-LL-dd");
    for (const t of post.targets) {
      const dupKey = `${t.accountId}|${ms}|${post.caption}`;
      if (seen.has(dupKey)) row.warnings.push(`Same caption, account and time as an earlier row (@${t.username}).`);
      seen.add(dupKey);

      if (!occupied.has(t.accountId)) occupied.set(t.accountId, new Set());
      occupied.get(t.accountId)!.add(ms);

      const dayKey = `${t.accountId}|${day}`;
      const n = (perDay.get(dayKey) ?? 0) + 1;
      perDay.set(dayKey, n);
      if (t.platform === "instagram" && n === INSTAGRAM_LIMITS.publishPerDayFallback + 1) {
        row.warnings.push(
          `@${t.username} has more than ${INSTAGRAM_LIMITS.publishPerDayFallback} Instagram posts on ${day}. Posts over the daily limit wait until it frees up.`,
        );
      }
    }
  }

  // Rows with no date and time take the next free slots, in file order.
  if (needSlot.length > 0) {
    const times = fillSlots({
      slots: ctx.slots,
      timezone: ctx.timezone,
      now: ctx.now,
      occupied,
      items: needSlot.map((p) => ({ accountIds: p.accountIds })),
    });
    needSlot.forEach((p, i) => {
      const when = times[i];
      if (!when) {
        p.row.errors.push("No free posting slot in the next year.");
        p.row.post = null;
        return;
      }
      p.row.post!.scheduledAt = when.toISOString();
      noteScheduled(p.row, when);
    });
  }

  return { fileErrors, rows };
}
