"use client";

import clsx from "clsx";
import Link from "next/link";
import { useOptimistic, useState, useTransition } from "react";
import { movePostToDate } from "@/app/(app)/actions";
import { Notice, PlatformIcon, STATUS_DOT } from "@/components/ui";
import type { Platform } from "@/lib/platforms/limits";
import { STATUS_LABEL, type TargetStatus } from "@/lib/types";

export type CalendarItem = {
  key: string;
  postId: string;
  date: string; // yyyy-LL-dd in the user's zone
  time: string; // HH:mm in the user's zone
  sort: number;
  caption: string;
  platforms: Platform[];
  status: TargetStatus;
  movable: boolean;
};

export type CalendarDay = { date: string; label: string; inRange: boolean; isToday: boolean; isPast: boolean };

type Props = { days: CalendarDay[]; items: CalendarItem[]; view: "month" | "week" };

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export function CalendarGrid({ days, items, view }: Props) {
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [overDate, setOverDate] = useState<string | null>(null);
  const [, startTransition] = useTransition();
  const [optimistic, moveOptimistic] = useOptimistic(items, (state, move: { key: string; date: string }) =>
    state.map((i) => (i.key === move.key ? { ...i, date: move.date } : i)),
  );

  const byDate = new Map<string, CalendarItem[]>();
  for (const item of optimistic) {
    if (!byDate.has(item.date)) byDate.set(item.date, []);
    byDate.get(item.date)!.push(item);
  }
  for (const list of byDate.values()) list.sort((a, b) => a.time.localeCompare(b.time) || a.sort - b.sort);

  function drop(date: string) {
    const item = items.find((i) => i.key === dragging);
    setDragging(null);
    setOverDate(null);
    if (!item || item.date === date) return;
    setError(null);
    startTransition(async () => {
      moveOptimistic({ key: item.key, date });
      const res = await movePostToDate(item.postId, date);
      if (!res.ok) setError(res.error);
    });
  }

  const limit = view === "month" ? 4 : 50;

  return (
    <div className="space-y-3">
      {error ? <Notice tone="error">{error}</Notice> : null}
      <div className="overflow-x-auto">
        <div className="min-w-[44rem] overflow-hidden rounded-lg border border-line bg-white">
          <div className="grid grid-cols-7 border-b border-line bg-zinc-50 text-xs font-medium text-muted">
            {WEEKDAYS.map((d) => (
              <div key={d} className="px-2 py-1.5">{d}</div>
            ))}
          </div>
          <div className="grid grid-cols-7">
            {days.map((day, idx) => {
              const list = byDate.get(day.date) ?? [];
              return (
                <div
                  key={day.date}
                  onDragOver={(e) => {
                    if (!dragging) return;
                    e.preventDefault();
                    setOverDate(day.date);
                  }}
                  onDragLeave={() => setOverDate((d) => (d === day.date ? null : d))}
                  onDrop={(e) => {
                    e.preventDefault();
                    drop(day.date);
                  }}
                  className={clsx(
                    "border-line p-1.5",
                    view === "month" ? "min-h-28" : "min-h-96",
                    idx % 7 !== 6 && "border-r",
                    idx < days.length - 7 && "border-b",
                    !day.inRange && "bg-zinc-50/70",
                    overDate === day.date && "bg-teal-50",
                  )}
                >
                  <div className="mb-1 flex items-center justify-between">
                    <span
                      className={clsx(
                        "inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-xs tabular-nums",
                        day.isToday ? "bg-accent font-semibold text-white" : day.inRange ? "text-zinc-700" : "text-zinc-400",
                      )}
                    >
                      {day.label}
                    </span>
                    {!day.isPast ? (
                      <Link
                        href={`/posts/new?date=${day.date}`}
                        aria-label={`New post on ${day.date}`}
                        className="rounded px-1 text-xs text-zinc-400 hover:bg-zinc-100 hover:text-ink"
                      >
                        +
                      </Link>
                    ) : null}
                  </div>
                  <ul className="space-y-1">
                    {list.slice(0, limit).map((item) => (
                      <li key={item.key}>
                        <Link
                          href={`/posts/${item.postId}`}
                          draggable={item.movable}
                          onDragStart={(e) => {
                            e.dataTransfer.effectAllowed = "move";
                            e.dataTransfer.setData("text/plain", item.key);
                            setDragging(item.key);
                          }}
                          onDragEnd={() => {
                            setDragging(null);
                            setOverDate(null);
                          }}
                          title={`${item.time} · ${STATUS_LABEL[item.status]}${item.movable ? " · drag to another day" : ""}`}
                          className={clsx(
                            "flex items-center gap-1 rounded border border-line bg-white px-1.5 py-1 text-xs hover:border-zinc-400",
                            item.movable && "cursor-grab active:cursor-grabbing",
                            dragging === item.key && "opacity-50",
                          )}
                        >
                          <span className={clsx("size-1.5 shrink-0 rounded-full", STATUS_DOT[item.status])} aria-hidden />
                          <span className="shrink-0 tabular-nums text-muted">{item.time}</span>
                          {item.platforms.map((p) => (
                            <PlatformIcon key={p} platform={p} className="size-3 shrink-0" />
                          ))}
                          <span className="truncate">{item.caption || "(no caption)"}</span>
                          <span className="sr-only">{STATUS_LABEL[item.status]}</span>
                        </Link>
                      </li>
                    ))}
                    {list.length > limit ? <li className="px-1 text-xs text-muted">+{list.length - limit} more</li> : null}
                  </ul>
                </div>
              );
            })}
          </div>
        </div>
      </div>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
        {(Object.keys(STATUS_LABEL) as TargetStatus[]).map((s) => (
          <li key={s} className="inline-flex items-center gap-1.5">
            <span className={clsx("size-1.5 rounded-full", STATUS_DOT[s])} aria-hidden /> {STATUS_LABEL[s]}
          </li>
        ))}
      </ul>
    </div>
  );
}
