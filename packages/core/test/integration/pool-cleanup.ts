import type { EventEmitter } from "node:events";

/** Counts real pg client removal callbacks, including removals before pool.end(). */
export interface PoolRemovals {
  /** Sanitized counts only; never expose a pg client or its connection parameters. */
  snapshot(): { connected: number; removed: number; outstanding: number };
  /** Waits once for all observed clients to be removed; rejects at the deadline. */
  wait(timeoutMs: number): Promise<void>;
  /** Detaches only this tracker's listeners after cleanup, including on timeout. */
  dispose(): void;
}
async function bounded(work: () => Promise<unknown>, timeoutMs: number, phase: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(work),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Cleanup timed out: ${phase}`)), timeoutMs); })
    ]);
  } finally { clearTimeout(timer); }
}

/** Attach immediately after constructing the pool, before its first checkout. */
export function trackPoolRemovals(pool: EventEmitter): PoolRemovals {
  const pending = new Set<unknown>();
  let connected = 0, removed = 0;
  let notify: (() => void) | undefined;
  const onConnect = (client: unknown) => { connected++; pending.add(client); };
  const onRemove = (client: unknown) => {
    if (pending.delete(client)) removed++;
    if (pending.size === 0) notify?.();
  };
  pool.on("connect", onConnect);
  pool.on("remove", onRemove);
  return {
    snapshot: () => ({ connected, removed, outstanding: pending.size }),
    async wait(timeoutMs) {
      try {
        await bounded(() => new Promise<void>(resolve => {
          notify = resolve;
          if (pending.size === 0) resolve();
        }), timeoutMs, "client removals");
      } finally { notify = undefined; }
    },
    dispose() { pool.off("connect", onConnect); pool.off("remove", onRemove); }
  };
}

/** Optional handles allow afterAll to clean up any completed portion of beforeAll. */
interface SuiteResources {
  label: string;
  database?: { close(): Promise<unknown> } | undefined;
  pool?: { end(): Promise<unknown> } | undefined;
  removals?: PoolRemovals | undefined;
  harness?: { stop(): Promise<unknown> } | undefined;
}
/**
 * Attempts every acquired cleanup step in order and propagates all failures.
 * Each phase is bounded (default five seconds), even if a checked-out client leaks.
 */
export async function closeSuiteResources(resources: SuiteResources, timeoutMs = 5_000): Promise<void> {
  const errors: unknown[] = [];
  async function attempt(work: () => Promise<unknown>, phase: string) {
    try { await bounded(work, timeoutMs, phase); } catch (error) { errors.push(error); }
  }
  try {
    if (resources.database) await attempt(() => resources.database!.close(), "database wrapper");
    if (resources.pool) await attempt(() => resources.pool!.end(), "pool.end");
    console.info(JSON.stringify({ cleanup: resources.label, phase: "after-pool-end", ...resources.removals?.snapshot() }));
    // pg-pool empties its client array before client.end callbacks emit remove.
    // Stopping PostgreSQL at pool.end resolution can still kill those connections.
    if (resources.removals) {
      try { await resources.removals.wait(timeoutMs); } catch (error) { errors.push(error); }
    }
    console.info(JSON.stringify({ cleanup: resources.label, phase: "before-server-stop", ...resources.removals?.snapshot() }));
  } finally {
    if (resources.removals) await attempt(async () => { resources.removals!.dispose(); }, "removal tracker");
    if (resources.harness) await attempt(() => resources.harness!.stop(), "PostgreSQL harness");
  }
  if (errors.length) throw new AggregateError(errors, `Integration cleanup failed: ${resources.label}`);
}
