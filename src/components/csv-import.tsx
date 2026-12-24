"use client";

import clsx from "clsx";
import { AlertTriangle, CheckCircle2, FileSpreadsheet, XCircle } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import { importCsv, registerMedia, type ImportContext } from "@/app/(app)/actions";
import { Dropzone } from "@/components/dropzone";
import { Button, Card, Notice, PlatformIcon } from "@/components/ui";
import { CSV_COLUMNS, parseCsv, type CsvMedia, type CsvResult } from "@/lib/csv";
import { createClient } from "@/lib/supabase/client";
import { formatInZone } from "@/lib/time";
import { isAcceptedMedia, pool, probeFile, uploadToStorage, type ProbedFile } from "@/lib/upload";

type Props = { userId: string; context: ImportContext };

export function CsvImport({ userId, context }: Props) {
  const [csv, setCsv] = useState<{ name: string; text: string } | null>(null);
  const [files, setFiles] = useState<ProbedFile[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [imported, setImported] = useState<{ imported: number; skipped: number; result: CsvResult } | null>(null);
  const [onlyProblems, setOnlyProblems] = useState(false);

  async function addFiles(list: File[]) {
    setError(null);
    setImported(null);
    const csvFile = list.find((f) => f.name.toLowerCase().endsWith(".csv") || f.type === "text/csv");
    const mediaFiles = list.filter(isAcceptedMedia);
    const ignored = list.length - mediaFiles.length - (csvFile ? 1 : 0);
    if (csvFile) setCsv({ name: csvFile.name, text: await csvFile.text() });
    if (mediaFiles.length > 0) {
      const probed = await pool(mediaFiles, 4, probeFile);
      setFiles((prev) => {
        const keys = new Set(prev.map((p) => p.key));
        return [...prev, ...probed.filter((p) => !keys.has(p.key))];
      });
    }
    setNote(ignored > 0 ? `${ignored} file${ignored > 1 ? "s" : ""} ignored: not a CSV, image or video.` : null);
  }

  const preview = useMemo(() => {
    if (!csv) return null;
    const local: CsvMedia[] = files.map((f) => ({
      key: f.key,
      filename: f.filename,
      mimeType: f.mimeType,
      kind: f.kind,
      sizeBytes: f.sizeBytes,
      width: f.width,
      height: f.height,
      durationMs: f.durationMs,
      fromThisImport: true,
    }));
    return parseCsv(csv.text, {
      accounts: context.accounts,
      media: [...local, ...context.media],
      timezone: context.timezone,
      now: new Date(),
      slots: context.slots,
      occupied: new Map(context.occupied.map(([k, v]) => [k, new Set(v)])),
    });
  }, [csv, files, context]);

  const result = imported?.result ?? preview;
  const valid = result?.rows.filter((r) => r.post) ?? [];
  const bad = result?.rows.filter((r) => !r.post) ?? [];
  const shown = result ? (onlyProblems ? result.rows.filter((r) => r.errors.length > 0 || r.warnings.length > 0) : result.rows) : [];

  async function runImport() {
    if (!csv || !preview) return;
    setError(null);
    try {
      const needed = new Set(preview.rows.flatMap((r) => r.post?.mediaKeys ?? []).filter((k) => k.startsWith("local:")));
      const toUpload = files.filter((f) => needed.has(f.key));
      let freshMediaIds: string[] = [];
      if (toUpload.length > 0) {
        const supabase = createClient();
        let n = 0;
        setProgress(`Uploading 0 of ${toUpload.length}`);
        const paths = await pool(toUpload, 3, async (f) => {
          const path = await uploadToStorage(supabase, userId, f);
          setProgress(`Uploading ${++n} of ${toUpload.length}`);
          return path;
        });
        const registered = await registerMedia(
          toUpload.map((f, i) => ({
            storagePath: paths[i],
            filename: f.filename,
            mimeType: f.mimeType,
            sizeBytes: f.sizeBytes,
            width: f.width,
            height: f.height,
            durationMs: f.durationMs,
          })),
        );
        if (!registered.ok) throw new Error(registered.error);
        freshMediaIds = registered.data.media.map((m) => m.id);
      }
      setProgress("Saving posts");
      const res = await importCsv({ text: csv.text, freshMediaIds });
      if (!res.ok) throw new Error(res.error);
      setImported(res.data);
      setFiles([]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Import failed.");
    } finally {
      setProgress(null);
    }
  }

  function reset() {
    setCsv(null);
    setFiles([]);
    setImported(null);
    setError(null);
    setNote(null);
  }

  return (
    <div className="space-y-4">
      <Card className="p-4 text-sm">
        <p>
          Columns: <code className="font-mono text-xs">{CSV_COLUMNS.join(", ")}</code>.
        </p>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-muted">
          <li>
            <code className="font-mono text-xs">platform</code> is <code className="font-mono text-xs">instagram</code> or{" "}
            <code className="font-mono text-xs">x</code>. <code className="font-mono text-xs">account</code> is the handle.
          </li>
          <li>
            <code className="font-mono text-xs">date</code> is YYYY-MM-DD and <code className="font-mono text-xs">time</code> is 18:30 or 6:30 PM, in{" "}
            {context.timezone}. Leave both empty to use the next free posting slot.
          </li>
          <li>
            Use <code className="font-mono text-xs">|</code> to post one row to two accounts (<code className="font-mono text-xs">instagram|x</code>) or to attach
            several files (<code className="font-mono text-xs">a.jpg|b.jpg</code>).
          </li>
        </ul>
        <p className="mt-3">
          <a href="/sample/sample-posts.csv" download className="font-medium text-accent hover:underline">Download the sample CSV</a>
          <span className="text-muted"> and its three images: </span>
          {[1, 2, 3].map((n) => (
            <a key={n} href={`/sample/sample-${n}.jpg`} download className="mr-2 font-medium text-accent hover:underline">sample-{n}.jpg</a>
          ))}
        </p>
      </Card>

      {!imported ? (
        <Dropzone
          onFiles={addFiles}
          accept=".csv,text/csv,image/jpeg,image/png,image/webp,image/gif,video/mp4,video/quicktime"
          title="Drop the CSV and the media files it names"
          hint="Files already in your media library are matched by filename, so you only need to drop new ones."
          disabled={progress !== null}
        />
      ) : null}

      {csv ? (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <FileSpreadsheet className="size-4 text-zinc-500" aria-hidden /> {csv.name}
          </span>
          {files.length > 0 ? <span className="text-muted">{files.length} media file{files.length > 1 ? "s" : ""} dropped</span> : null}
          <button type="button" onClick={reset} className="text-xs font-medium text-accent hover:underline">Start over</button>
        </div>
      ) : null}

      {note ? <Notice tone="warn">{note}</Notice> : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      {result?.fileErrors.map((e) => <Notice key={e} tone="error">{e}</Notice>)}
      {imported ? (
        <Notice tone="success">
          Imported {imported.imported} post{imported.imported === 1 ? "" : "s"}
          {imported.skipped > 0 ? `, skipped ${imported.skipped} with errors` : ""}.{" "}
          <Link href="/calendar" className="font-medium underline">Open the calendar</Link>.
        </Notice>
      ) : null}

      {result && result.rows.length > 0 ? (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-sm">
              <span className="font-medium text-emerald-700">{valid.length} ready</span>
              {bad.length > 0 ? <span className="font-medium text-red-700"> · {bad.length} with errors</span> : null}
              <span className="text-muted"> · {result.rows.length} rows</span>
            </p>
            <label className="flex items-center gap-1.5 text-xs text-muted">
              <input type="checkbox" checked={onlyProblems} onChange={(e) => setOnlyProblems(e.target.checked)} /> Only rows with problems
            </label>
            {!imported ? (
              <Button variant="primary" className="ml-auto" onClick={runImport} disabled={progress !== null || valid.length === 0}>
                {progress ?? (bad.length > 0 ? `Import ${valid.length}, skip ${bad.length}` : `Import ${valid.length} posts`)}
              </Button>
            ) : null}
          </div>

          <Card className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-line text-xs text-muted">
                <tr>
                  <th className="px-3 py-2 font-medium">Line</th>
                  <th className="px-3 py-2 font-medium">Caption</th>
                  <th className="px-3 py-2 font-medium">Media</th>
                  <th className="px-3 py-2 font-medium">Account</th>
                  <th className="px-3 py-2 font-medium">When ({context.timezone})</th>
                  <th className="px-3 py-2 font-medium">Result</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {shown.map((row) => (
                  <tr key={row.line} className={clsx("align-top", row.errors.length > 0 && "bg-red-50/50")}>
                    <td className="px-3 py-2 text-muted tabular-nums">{row.line}</td>
                    <td className="max-w-64 px-3 py-2">
                      <p className="line-clamp-2 break-words">{row.raw.caption || <span className="text-muted">(empty)</span>}</p>
                    </td>
                    <td className="max-w-40 px-3 py-2 break-words text-xs">{row.raw.media_filename || <span className="text-muted">none</span>}</td>
                    <td className="px-3 py-2 text-xs">
                      {row.post ? (
                        <ul className="space-y-0.5">
                          {row.post.targets.map((t) => (
                            <li key={t.accountId} className="flex items-center gap-1.5">
                              <PlatformIcon platform={t.platform} /> @{t.username}
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <span>{row.raw.platform} {row.raw.account}</span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-xs whitespace-nowrap">
                      {row.post ? (
                        <>
                          {formatInZone(row.post.scheduledAt, context.timezone, "ccc d LLL yyyy, HH:mm")}
                          {row.post.fromSlot ? <span className="text-muted"> (slot)</span> : null}
                        </>
                      ) : (
                        <span className="text-muted">{row.raw.date} {row.raw.time}</span>
                      )}
                    </td>
                    <td className="min-w-56 px-3 py-2 text-xs">
                      {row.errors.length === 0 && row.warnings.length === 0 ? (
                        <span className="inline-flex items-center gap-1 text-emerald-700">
                          <CheckCircle2 className="size-3.5" aria-hidden /> Ready
                        </span>
                      ) : null}
                      <ul className="space-y-1">
                        {row.errors.map((e, i) => (
                          <li key={`e${i}`} className="flex gap-1 text-red-700">
                            <XCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden /> {e}
                          </li>
                        ))}
                        {row.warnings.map((w, i) => (
                          <li key={`w${i}`} className="flex gap-1 text-amber-800">
                            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden /> {w}
                          </li>
                        ))}
                      </ul>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </>
      ) : null}
    </div>
  );
}
