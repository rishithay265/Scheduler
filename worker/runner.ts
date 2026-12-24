import { errorText } from "../src/lib/platforms/errors";
import { deliverNotifications } from "./alerts";
import { claimDue, claimStale, msUntilNextDue } from "./claim";
import { processClaim, recoverClaim } from "./process";
import { refreshDueTokens } from "./tokens";
import type { Deps } from "./types";
import { pruneUsage } from "./usage";

const HOUR = 3_600_000;

export class Worker {
  private readonly inFlight = new Set<Promise<void>>();
  private stopping = false;
  private wake: (() => void) | null = null;
  private loop: Promise<void> | null = null;
  private delivering = false;
  private lastHousekeeping = 0;
  lastTickAt = 0;

  constructor(private readonly deps: Deps) {}

  private track(work: Promise<void>): void {
    const p = work
      .catch((e) => this.deps.log.error("job crashed", { error: errorText(e) }))
      .finally(() => {
        this.inFlight.delete(p);
        // Send any alert the job queued now instead of at the next tick, and look for more work.
        void this.deliver();
        this.wake?.();
      });
    this.inFlight.add(p);
  }

  private async deliver(): Promise<void> {
    if (this.delivering) return;
    this.delivering = true;
    try {
      await deliverNotifications(this.deps);
    } catch (e) {
      this.deps.log.warn("could not deliver alerts", { error: errorText(e) });
    } finally {
      this.delivering = false;
    }
  }

  /**
   * One pass: recover what stopped workers left behind, then claim what is
   * due. Jobs are started and not awaited, so a slow upload never delays the
   * next pass. `concurrency` caps how many run at once.
   */
  async tick(): Promise<{ recovered: number; claimed: number }> {
    const { settings } = this.deps;
    const stale = await claimStale(this.deps, settings.concurrency - this.inFlight.size);
    for (const c of stale) this.track(recoverClaim(this.deps, c));
    const due = await claimDue(this.deps, settings.concurrency - this.inFlight.size);
    for (const c of due) this.track(processClaim(this.deps, c));
    this.lastTickAt = Date.now();

    if (Date.now() - this.lastHousekeeping > HOUR) {
      this.lastHousekeeping = Date.now();
      void refreshDueTokens(this.deps).catch((e) => this.deps.log.warn("token sweep failed", { error: errorText(e) }));
      void pruneUsage(this.deps.pool).catch(() => {});
    }
    void this.deliver();
    return { recovered: stale.length, claimed: due.length };
  }

  /** Resolves when every started job has finished. */
  async drain(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  /** One pass, waited to the end. For tests and one-off runs. */
  async runOnce(): Promise<{ recovered: number; claimed: number }> {
    const result = await this.tick();
    await this.drain();
    while (this.delivering) await new Promise((r) => setTimeout(r, 5));
    await this.deliver();
    return result;
  }

  start(): void {
    if (this.loop) return;
    this.loop = (async () => {
      this.deps.log.info("worker started", { pollIntervalMs: this.deps.settings.pollIntervalMs, concurrency: this.deps.settings.concurrency });
      while (!this.stopping) {
        let wait = this.deps.settings.pollIntervalMs;
        try {
          const { recovered, claimed } = await this.tick();
          if (recovered || claimed) this.deps.log.info("tick", { recovered, claimed, running: this.inFlight.size });
          // Checks every poll interval, and sooner when a post comes due before then.
          const next = await msUntilNextDue(this.deps);
          if (next !== null) wait = Math.min(wait, Math.max(next, 1000));
        } catch (e) {
          this.deps.log.error("tick failed", { error: errorText(e) });
          wait = Math.min(wait, 10_000);
        }
        if (this.stopping) break;
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            this.wake = null;
            resolve();
          };
          const timer = setTimeout(done, wait);
          this.wake = done;
        });
      }
    })();
  }

  /**
   * Stops claiming and gives running jobs `graceMs` to finish. Anything still
   * running after that keeps its lease until it runs out, and the next worker
   * recovers it: requeued if the publish call was never sent, checked against
   * the platform if it was.
   */
  async stop(graceMs = 25_000): Promise<void> {
    this.stopping = true;
    this.wake?.();
    await this.loop;
    if (this.inFlight.size > 0) {
      this.deps.log.info("waiting for running jobs", { running: this.inFlight.size });
      await Promise.race([this.drain(), new Promise((r) => setTimeout(r, graceMs))]);
    }
    this.deps.log.info("worker stopped", { unfinished: this.inFlight.size });
  }
}
