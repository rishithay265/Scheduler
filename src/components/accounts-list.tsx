"use client";

import { useState, useTransition } from "react";
import { addMockAccount, disconnectAccount } from "@/app/(app)/actions";
import { Badge, Button, Card, Notice, PlatformIcon, buttonClass } from "@/components/ui";
import { PLATFORM_LABEL, PLATFORMS, type Platform } from "@/lib/platforms/limits";
import { formatInZone } from "@/lib/time";
import type { SocialAccountRow } from "@/lib/types";

type Props = {
  accounts: SocialAccountRow[];
  usage: Record<string, number>;
  limits: Record<Platform, string>;
  configured: Record<Platform, boolean>;
  mockEnabled: boolean;
  timezone: string;
};

export function AccountsList({ accounts, usage, limits, configured, mockEnabled, timezone }: Props) {
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function act(fn: () => Promise<{ ok: true; data: null } | { ok: false; error: string }>) {
    setError(null);
    startTransition(async () => {
      const res = await fn();
      if (!res.ok) setError(res.error);
    });
  }

  return (
    <div className="max-w-3xl space-y-6">
      {error ? <Notice tone="error">{error}</Notice> : null}
      {PLATFORMS.map((platform) => {
        const list = accounts.filter((a) => a.platform === platform);
        return (
          <Card key={platform} className="p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="flex items-center gap-2 font-semibold">
                <PlatformIcon platform={platform} className="size-4" /> {PLATFORM_LABEL[platform]}
              </h2>
              <div className="flex gap-2">
                {mockEnabled ? (
                  <Button size="sm" disabled={pending} onClick={() => act(() => addMockAccount(platform))}>Add mock account</Button>
                ) : null}
                {configured[platform] ? (
                  <a href={`/api/oauth/${platform}/start`} className={buttonClass("primary", "sm")}>
                    Connect {platform === "x" ? "an X" : "an Instagram"} account
                  </a>
                ) : (
                  <span className={buttonClass("secondary", "sm") + " pointer-events-none opacity-50"}>Connect</span>
                )}
              </div>
            </div>
            <p className="mt-1 text-xs text-muted">
              {platform === "instagram"
                ? "Business and Creator accounts only. Personal accounts cannot publish through the API."
                : "X bills the developer app per post. See docs/platform-limits.md for prices."}
            </p>
            {!configured[platform] ? (
              <div className="mt-3">
                <Notice tone="warn">
                  {platform === "x"
                    ? "X_CLIENT_ID and X_CLIENT_SECRET are not set, so connecting is turned off."
                    : "INSTAGRAM_APP_ID and INSTAGRAM_APP_SECRET are not set, so connecting is turned off."}{" "}
                  The README covers the developer app setup.
                </Notice>
              </div>
            ) : null}

            {list.length === 0 ? (
              <p className="mt-4 text-sm text-muted">No {PLATFORM_LABEL[platform]} accounts connected.</p>
            ) : (
              <ul className="mt-4 divide-y divide-line rounded-md border border-line">
                {list.map((a) => (
                  <li key={a.id} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
                    <div className="min-w-0 flex-1">
                      <p className="flex flex-wrap items-center gap-2 font-medium">
                        @{a.username}
                        {a.is_mock ? <Badge tone="warn">Mock, publishes nowhere</Badge> : null}
                        {a.status === "active" ? <Badge tone="good">Connected</Badge> : <Badge tone="bad">Needs reconnecting</Badge>}
                      </p>
                      <p className="mt-0.5 text-xs text-muted">
                        {usage[a.id] ?? 0} published in the last 24 hours ({limits[platform]})
                        {a.access_expires_at && !a.is_mock
                          ? ` · token ${platform === "x" ? "refreshes" : "expires"} ${formatInZone(a.access_expires_at, timezone, "d LLL yyyy, HH:mm")}`
                          : ""}
                      </p>
                      {a.status !== "active" && a.status_reason ? <p className="mt-0.5 text-xs text-red-700">{a.status_reason}</p> : null}
                    </div>
                    {a.status !== "active" && configured[platform] && !a.is_mock ? (
                      <a href={`/api/oauth/${platform}/start`} className={buttonClass("primary", "sm")}>Reconnect</a>
                    ) : null}
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={pending}
                      onClick={() => {
                        if (window.confirm(`Disconnect @${a.username}? Its scheduled posts will be removed. Published posts stay on ${PLATFORM_LABEL[platform]}.`)) {
                          act(() => disconnectAccount(a.id));
                        }
                      }}
                    >
                      Disconnect
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        );
      })}
    </div>
  );
}
