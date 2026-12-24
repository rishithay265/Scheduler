import type { Metadata } from "next";
import { AccountsList } from "@/components/accounts-list";
import { Notice, PageHeader } from "@/components/ui";
import { requireUser } from "@/lib/auth";
import { getAccounts, getPublishCounts } from "@/lib/data";
import { serverEnv } from "@/lib/env";
import { INSTAGRAM_LIMITS, X_LIMITS } from "@/lib/platforms/limits";

export const metadata: Metadata = { title: "Accounts" };

const MESSAGES: Record<string, string> = {
  denied: "You cancelled the connection.",
  state: "That connection attempt expired or did not start here. Try again.",
  exchange: "The platform refused the connection. Try again, and check the app's keys and callback URL.",
  profile: "Connected, but the account's profile could not be read. Try again.",
  no_instagram_account: "The login worked, but no Instagram account was shared with the app. Connect again and tick the Instagram account on Meta's screen. It must be a Business or Creator account.",
  missing_permission: "The login did not grant permission to publish. Connect again and leave the Instagram permissions switched on.",
  config: "This platform's keys are not set on the server.",
  save: "The platform accepted the connection, but the account could not be saved. Try again.",
};

export default async function AccountsPage({ searchParams }: { searchParams: Promise<{ connected?: string; error?: string }> }) {
  const { supabase, user } = await requireUser();
  const sp = await searchParams;
  const accounts = await getAccounts(supabase);

  const usage = await getPublishCounts(supabase);

  return (
    <>
      <PageHeader title="Accounts" description="Connect as many Instagram and X accounts as you need. Tokens are encrypted and never reach the browser." />
      <div className="mb-4 max-w-3xl space-y-2">
        {sp.connected ? <Notice tone="success">Connected @{sp.connected.slice(0, 200)}.</Notice> : null}
        {sp.error ? <Notice tone="error">{MESSAGES[sp.error] ?? "Could not connect the account."}</Notice> : null}
      </div>
      <AccountsList
        accounts={accounts}
        usage={usage}
        limits={{
          instagram: `limit ${INSTAGRAM_LIMITS.publishPerDayFallback} to ${INSTAGRAM_LIMITS.publishPerDayDocumentedMax} a day, set by Meta`,
          x: `limit ${X_LIMITS.postsPer15Min} per 15 minutes`,
        }}
        configured={{ instagram: serverEnv.isConfigured("instagram"), x: serverEnv.isConfigured("x") }}
        timezone={user.timezone}
      />
    </>
  );
}
