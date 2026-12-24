import type { Metadata } from "next";
import { SettingsForm } from "@/components/settings-form";
import { PageHeader } from "@/components/ui";
import { requireUser } from "@/lib/auth";
import { getSlots } from "@/lib/data";

export const metadata: Metadata = { title: "Settings" };

export default async function SettingsPage() {
  const { supabase, user } = await requireUser();
  const slots = await getSlots(supabase);
  // The web app only needs to know whether the worker can send. EMAIL_ALERTS_CONFIGURED
  // is set on the web deployment when the worker has its email variables.
  const emailConfigured = process.env.EMAIL_ALERTS_CONFIGURED === "true" || Boolean(process.env.RESEND_API_KEY);
  return (
    <>
      <PageHeader title="Settings" />
      <SettingsForm user={user} slots={slots} emailConfigured={emailConfigured} />
    </>
  );
}
