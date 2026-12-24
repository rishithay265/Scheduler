import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { errorText } from "../src/lib/platforms/errors";
import { loadDeps } from "./config";
import { Worker } from "./runner";

// Local runs read .env.local and .env. A host's own environment variables win.
for (const file of [".env.local", ".env"]) {
  if (existsSync(file)) process.loadEnvFile(file);
}

async function main(): Promise<void> {
  const deps = loadDeps();
  // Fail at start, loudly, if the database is unreachable or the schema is missing.
  await deps.pool.query("select 1 from post_targets limit 1");

  if (!deps.sendEmail) deps.log.warn("RESEND_API_KEY or ALERT_FROM_EMAIL is not set: alerts will be recorded and not emailed");
  if (!deps.apps.x) deps.log.warn("X_CLIENT_ID or X_CLIENT_SECRET is not set: X logins cannot be renewed");
  if (!deps.apps.instagram) deps.log.warn("META_APP_ID or META_APP_SECRET is not set: Instagram logins that expire cannot be renewed");

  const worker = new Worker(deps);
  worker.start();

  const port = Number(process.env.PORT);
  const server =
    port > 0
      ? createServer((req, res) => {
          // Healthy means the loop has ticked recently.
          const fresh = Date.now() - worker.lastTickAt < deps.settings.pollIntervalMs * 3 + 30_000;
          res.writeHead(req.url === "/health" && fresh ? 200 : req.url === "/health" ? 503 : 404, { "Content-Type": "application/json" });
          res.end(JSON.stringify(req.url === "/health" ? { ok: fresh, lastTickAt: new Date(worker.lastTickAt).toISOString() } : { error: "not found" }));
        }).listen(port, () => deps.log.info("health endpoint listening", { port }))
      : null;

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    deps.log.info("shutting down", { signal });
    server?.close();
    await worker.stop();
    await deps.pool.end().catch(() => {});
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((e) => {
  console.error(JSON.stringify({ level: "error", msg: "worker could not start", error: errorText(e) }));
  process.exit(1);
});
