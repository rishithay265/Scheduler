"use client";

import { Trash2 } from "lucide-react";
import { useMemo, useState, useTransition } from "react";
import { addSlot, removeSlot, updateSettings, updateSlot } from "@/app/(app)/actions";
import { Button, Card, Input, Label, Notice, Select } from "@/components/ui";
import type { SlotRow, UserRow } from "@/lib/types";

const DAYS: [number, string][] = [
  [1, "Mon"],
  [2, "Tue"],
  [3, "Wed"],
  [4, "Thu"],
  [5, "Fri"],
  [6, "Sat"],
  [7, "Sun"],
];

type Message = { tone: "error" | "success"; text: string } | null;

export function SettingsForm({ user, slots, emailConfigured }: { user: UserRow; slots: SlotRow[]; emailConfigured: boolean }) {
  const [timezone, setTimezone] = useState(user.timezone);
  const [emailAlerts, setEmailAlerts] = useState(user.email_alerts);
  const [alertEmail, setAlertEmail] = useState(user.alert_email ?? "");
  const [message, setMessage] = useState<Message>(null);
  const [slotMessage, setSlotMessage] = useState<Message>(null);
  const [time, setTime] = useState("09:00");
  const [weekdays, setWeekdays] = useState<number[]>([1, 2, 3, 4, 5, 6, 7]);
  const [pending, startTransition] = useTransition();

  const zones = useMemo(() => {
    const list = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
    return [...new Set(["UTC", user.timezone, ...list])];
  }, [user.timezone]);

  function save(e: React.FormEvent) {
    e.preventDefault();
    setMessage(null);
    startTransition(async () => {
      const res = await updateSettings({ timezone, emailAlerts, alertEmail });
      setMessage(res.ok ? { tone: "success", text: "Saved." } : { tone: "error", text: res.error });
    });
  }

  function slotAction(fn: () => Promise<{ ok: true; data: null } | { ok: false; error: string }>) {
    setSlotMessage(null);
    startTransition(async () => {
      const res = await fn();
      if (!res.ok) setSlotMessage({ tone: "error", text: res.error });
    });
  }

  return (
    <div className="grid max-w-3xl gap-6">
      <Card className="p-5">
        <h2 className="mb-4 font-semibold">Time and alerts</h2>
        <form onSubmit={save} className="space-y-4">
          <div>
            <Label htmlFor="timezone">Timezone</Label>
            <Select id="timezone" value={timezone} onChange={(e) => setTimezone(e.target.value)} className="max-w-sm">
              {zones.map((z) => (
                <option key={z} value={z}>{z}</option>
              ))}
            </Select>
            <p className="mt-1 text-xs text-muted">
              Every time in the app shows in this zone. Posts already scheduled keep their exact moment, so their clock time shifts if you change it.
            </p>
          </div>
          <div>
            <label className="flex items-center gap-2">
              <input type="checkbox" className="size-4" checked={emailAlerts} onChange={(e) => setEmailAlerts(e.target.checked)} />
              Email me when a post fails or an account needs reconnecting
            </label>
          </div>
          <div>
            <Label htmlFor="alert-email">Send alerts to</Label>
            <Input
              id="alert-email"
              type="email"
              value={alertEmail}
              onChange={(e) => setAlertEmail(e.target.value)}
              placeholder={user.email}
              className="max-w-sm"
            />
            <p className="mt-1 text-xs text-muted">Leave empty to use {user.email}.</p>
          </div>
          {!emailConfigured ? (
            <Notice tone="warn">Email sending is not configured on the worker (RESEND_API_KEY and ALERT_FROM_EMAIL), so no alerts go out yet.</Notice>
          ) : null}
          {message ? <Notice tone={message.tone}>{message.text}</Notice> : null}
          <Button type="submit" variant="primary" disabled={pending}>Save</Button>
        </form>
      </Card>

      <Card className="p-5">
        <h2 className="font-semibold">Posting slots</h2>
        <p className="mt-1 mb-4 text-sm text-muted">
          Recurring times in {user.timezone}. Posts sent to slots take the next free one, in order, one post per account per slot.
        </p>
        {slots.length === 0 ? (
          <p className="mb-4 text-sm text-muted">No slots yet. Add 09:00 and 18:00 to post twice a day.</p>
        ) : (
          <ul className="mb-4 divide-y divide-line rounded-md border border-line">
            {slots.map((slot) => (
              <li key={slot.id} className="flex flex-wrap items-center gap-3 px-3 py-2">
                <span className="w-14 font-medium tabular-nums">{slot.time_of_day.slice(0, 5)}</span>
                <div className="flex gap-1">
                  {DAYS.map(([n, label]) => {
                    const on = slot.weekdays.includes(n);
                    return (
                      <button
                        key={n}
                        type="button"
                        aria-pressed={on}
                        disabled={pending}
                        onClick={() =>
                          slotAction(() => updateSlot(slot.id, { weekdays: on ? slot.weekdays.filter((d) => d !== n) : [...slot.weekdays, n] }))
                        }
                        className={`rounded px-1.5 py-0.5 text-xs ${on ? "bg-teal-50 font-medium text-accent-strong" : "text-zinc-400 hover:text-ink"}`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
                <label className="ml-auto flex items-center gap-1.5 text-xs">
                  <input
                    type="checkbox"
                    checked={slot.active}
                    disabled={pending}
                    onChange={(e) => slotAction(() => updateSlot(slot.id, { active: e.target.checked }))}
                  />
                  Active
                </label>
                <button
                  type="button"
                  aria-label={`Delete the ${slot.time_of_day.slice(0, 5)} slot`}
                  disabled={pending}
                  onClick={() => slotAction(() => removeSlot(slot.id))}
                  className="text-zinc-400 hover:text-red-700"
                >
                  <Trash2 className="size-4" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        )}
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            slotAction(() => addSlot({ time, weekdays }));
          }}
        >
          <div>
            <Label htmlFor="slot-time">Time</Label>
            <Input id="slot-time" type="time" value={time} onChange={(e) => setTime(e.target.value)} className="w-32" required />
          </div>
          <fieldset>
            <legend className="mb-1 text-xs font-medium text-zinc-700">Days</legend>
            <div className="flex gap-2">
              {DAYS.map(([n, label]) => (
                <label key={n} className="flex items-center gap-1 text-xs">
                  <input
                    type="checkbox"
                    checked={weekdays.includes(n)}
                    onChange={(e) => setWeekdays((prev) => (e.target.checked ? [...prev, n] : prev.filter((d) => d !== n)))}
                  />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>
          <Button type="submit" disabled={pending}>Add slot</Button>
        </form>
        {slotMessage ? <div className="mt-3"><Notice tone={slotMessage.tone}>{slotMessage.text}</Notice></div> : null}
      </Card>
    </div>
  );
}
