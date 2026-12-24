import type { Metadata } from "next";
import { getImportContext } from "../actions";
import { UploadTabs } from "@/components/upload-tabs";
import { PageHeader } from "@/components/ui";
import { requireUser } from "@/lib/auth";
import { getAccounts } from "@/lib/data";

export const metadata: Metadata = { title: "Bulk upload" };

export default async function UploadPage() {
  const { supabase, user } = await requireUser();
  const [accounts, context] = await Promise.all([getAccounts(supabase), getImportContext()]);
  return (
    <>
      <PageHeader title="Bulk upload" description="Import a CSV of posts, or drop a batch of files and turn each one into a post. Nothing is saved until you confirm." />
      <UploadTabs userId={user.id} accounts={accounts} hasSlots={context.slots.some((s) => s.active)} context={context} />
    </>
  );
}
