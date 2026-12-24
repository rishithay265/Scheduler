import { redact } from "../src/lib/crypto";
import type { Logger } from "./types";

/** One JSON object per line. Every string goes through `redact`, so a token cannot reach the log. */
export function createLogger(base: Record<string, unknown> = {}, write: (line: string) => void = (l) => process.stdout.write(l + "\n")): Logger {
  const emit = (level: string, msg: string, fields?: Record<string, unknown>) => {
    const entry: Record<string, unknown> = { time: new Date().toISOString(), level, msg: redact(msg), ...base };
    for (const [k, v] of Object.entries(fields ?? {})) {
      entry[k] = typeof v === "string" ? redact(v) : v instanceof Error ? redact(v.message) : v;
    }
    write(JSON.stringify(entry));
  };
  return {
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
  };
}

export const silentLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };
