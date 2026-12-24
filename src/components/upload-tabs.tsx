"use client";

import clsx from "clsx";
import { useState } from "react";
import type { ImportContext } from "@/app/(app)/actions";
import { BulkFiles } from "@/components/bulk-files";
import { CsvImport } from "@/components/csv-import";
import type { SocialAccountRow } from "@/lib/types";

type Props = { userId: string; accounts: SocialAccountRow[]; hasSlots: boolean; context: ImportContext };

export function UploadTabs(props: Props) {
  const [tab, setTab] = useState<"csv" | "files">("csv");
  return (
    <div>
      <div role="tablist" aria-label="Bulk upload" className="mb-4 inline-flex rounded-md border border-line bg-white p-0.5">
        {(
          [
            ["csv", "Import a CSV"],
            ["files", "Drop files"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={clsx("rounded px-3 py-1.5 text-sm font-medium", tab === id ? "bg-zinc-100 text-ink" : "text-muted hover:text-ink")}
          >
            {label}
          </button>
        ))}
      </div>
      {tab === "csv" ? (
        <CsvImport userId={props.userId} context={props.context} />
      ) : (
        <BulkFiles userId={props.userId} accounts={props.accounts} hasSlots={props.hasSlots} />
      )}
    </div>
  );
}
