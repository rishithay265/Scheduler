import type { Metadata } from "next";
import Link from "next/link";
import { DateTime } from "luxon";
import { CalendarGrid, type CalendarDay, type CalendarItem } from "@/components/calendar-grid";
import { PageHeader, buttonClass } from "@/components/ui";
import { requireUser } from "@/lib/auth";
import { getPostsBetween } from "@/lib/data";
import type { Platform } from "@/lib/platforms/limits";
import type { PostTargetRow, TargetStatus } from "@/lib/types";

export const metadata: Metadata = { title: "Calendar" };

// When a post's targets differ, show the state that most needs attention.
const STATUS_PRIORITY: TargetStatus[] = ["needs_review", "failed", "publishing", "scheduled", "draft", "published"];

export default async function CalendarPage({ searchParams }: { searchParams: Promise<{ view?: string; date?: string }> }) {
  const { supabase, user } = await requireUser();
  const sp = await searchParams;
  const view = sp.view === "week" ? "week" : "month";
  const tz = user.timezone;
  const now = DateTime.now().setZone(tz);
  const parsed = sp.date ? DateTime.fromISO(sp.date, { zone: tz }) : now;
  const anchor = parsed.isValid ? parsed : now;

  const start = (view === "month" ? anchor.startOf("month") : anchor).startOf("week");
  const count = view === "month" ? 42 : 7;
  const end = start.plus({ days: count });
  const today = now.toFormat("yyyy-LL-dd");

  const days: CalendarDay[] = Array.from({ length: count }, (_, i) => {
    const d = start.plus({ days: i });
    const date = d.toFormat("yyyy-LL-dd");
    return {
      date,
      label: d.day === 1 || i === 0 ? d.toFormat("d LLL") : String(d.day),
      inRange: view === "week" || d.month === anchor.month,
      isToday: date === today,
      isPast: date < today,
    };
  });

  const posts = await getPostsBetween(supabase, start.toUTC().toISO()!, end.toUTC().toISO()!);
  const items: CalendarItem[] = [];
  for (const post of posts) {
    const groups = new Map<string, PostTargetRow[]>();
    for (const t of post.post_targets) {
      if (!t.scheduled_at) continue;
      if (!groups.has(t.scheduled_at)) groups.set(t.scheduled_at, []);
      groups.get(t.scheduled_at)!.push(t);
    }
    for (const [iso, targets] of groups) {
      const local = DateTime.fromISO(iso, { zone: "utc" }).setZone(tz);
      if (local < start || local >= end) continue;
      items.push({
        key: `${post.id}|${iso}`,
        postId: post.id,
        date: local.toFormat("yyyy-LL-dd"),
        time: local.toFormat("HH:mm"),
        sort: local.toMillis(),
        caption: (targets[0].caption_override ?? post.caption).slice(0, 80),
        platforms: [...new Set(targets.map((t) => t.platform))] as Platform[],
        status: STATUS_PRIORITY.find((s) => targets.some((t) => t.status === s)) ?? "draft",
        movable: targets.some((t) => t.status === "draft" || t.status === "scheduled"),
      });
    }
  }

  const step = view === "month" ? { months: 1 } : { weeks: 1 };
  const href = (d: DateTime, v = view) => `/calendar?view=${v}&date=${d.toFormat("yyyy-LL-dd")}`;
  const title = view === "month" ? anchor.toFormat("LLLL yyyy") : `${start.toFormat("d LLL")} to ${end.minus({ days: 1 }).toFormat("d LLL yyyy")}`;

  return (
    <>
      <PageHeader
        title={title}
        description={`Times are in ${tz}. Drag a post to another day to reschedule it.`}
        actions={
          <>
            <div className="inline-flex rounded-md border border-line bg-white p-0.5">
              {(["month", "week"] as const).map((v) => (
                <Link
                  key={v}
                  href={href(anchor, v)}
                  aria-current={view === v ? "page" : undefined}
                  className={`rounded px-2.5 py-1 text-xs font-medium capitalize ${view === v ? "bg-zinc-100 text-ink" : "text-muted hover:text-ink"}`}
                >
                  {v}
                </Link>
              ))}
            </div>
            <Link href={href(anchor.minus(step))} className={buttonClass("secondary", "sm")} aria-label="Previous">←</Link>
            <Link href={href(now)} className={buttonClass("secondary", "sm")}>Today</Link>
            <Link href={href(anchor.plus(step))} className={buttonClass("secondary", "sm")} aria-label="Next">→</Link>
            <Link href="/posts" className={buttonClass("secondary", "sm")}>List view</Link>
          </>
        }
      />
      <CalendarGrid days={days} items={items} view={view} />
    </>
  );
}
