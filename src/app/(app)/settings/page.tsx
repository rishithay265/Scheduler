import type { Metadata } from "next";
import { SettingsForm } from "@/components/settings-form";
import { Card, PageHeader } from "@/components/ui";
import { requireUser } from "@/lib/auth";
import { getSlots } from "@/lib/data";

export const metadata: Metadata = { title: "Settings" };

export default async function SettingsPage() {
  const { supabase, user } = await requireUser();
  const slots = await getSlots(supabase);
  // The web app only needs to know whether the worker can send. EMAIL_ALERTS_CONFIGURED
  // is set on the web deployment when the worker has its email variables.
  const emailConfigured = process.env.EMAIL_ALERTS_CONFIGURED === "true" || Boolean(process.env.RESEND_API_KEY);
  const mcpUrl = `${(process.env.APP_URL ?? "").replace(/\/$/, "")}/mcp`;
  return (
    <>
      <PageHeader title="Settings" />
      <SettingsForm user={user} slots={slots} emailConfigured={emailConfigured} />
      <Card className="mt-6 max-w-3xl p-5">
        <h2 className="font-semibold">AI agents (MCP)</h2>
        <p className="mt-1 text-sm text-muted">
          Add this server to an AI agent that supports remote MCP servers, such as Claude, ChatGPT or Cursor. The agent opens a page where you log in
          and allow it, then it can list your accounts, add media from a URL, and create, schedule and check posts for you.
        </p>
        <p className="mt-3 text-xs font-medium text-zinc-700">Server URL</p>
        <code className="mt-1 block overflow-x-auto rounded-md border border-line bg-zinc-50 px-3 py-2 text-sm">{mcpUrl}</code>
        <p className="mt-3 text-xs text-muted">Agents get the same access you have here and nothing more. They never see your Instagram or X tokens.</p>
      </Card>
    </>
  );
}
