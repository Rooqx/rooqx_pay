import { RooqxError } from "../../../foundation/errors";
import { assertUuidV7 } from "../../database/uuid";
import { deliverySignal, type DeliverySignal, type SignalResult } from "./identity";

/** Trusted host binds a dispatcher to the same database scope and existing hook claim path. */
export type Dispatch = (signal: DeliverySignal, deadline: number, abort: AbortSignal) => Promise<unknown>;

/** Explicit queue opt-in. Only URL-based connections owned by this adapter are created. */
export type BullmqOptions = {readonly enabled: false} | {
  readonly enabled: true;
  readonly projectId: string;
  readonly environment: "test" | "live";
  /** redis:// exact loopback or rediss:// TLS; optional numeric database path, no query or fragment. */
  readonly redisUrl: string;
  /** Omit for a producer-only process. The dispatcher must honor its deadline and cancellation. */
  readonly dispatch?: Dispatch;
};

/** Queue hints never imply successful business delivery. start() starts an optional worker once. */
export interface BullmqAdapter {
  /** Best-effort, bounded signal after commit. Returns unavailable if the peer or Redis fails. */
  enqueue(value: unknown): Promise<SignalResult>;
  /** Start the configured worker; started means constructed, not connected or healthy. */
  start(): Promise<"started" | "disabled" | "unavailable">;
  /** Stops admission and closes only connections created by this adapter. */
  close(): Promise<void>;
}

type Connection = {
  host: string; port: number; username?: string; password?: string; db: number;
  tls?: {servername: string}; connectTimeout: number; maxRetriesPerRequest: number | null;
  enableOfflineQueue: boolean; commandTimeout?: number;
};
interface Job {name: string; data: unknown}
interface PeerResource {
  on(event: "error", listener: (error: unknown) => void): unknown;
  close(force?: boolean): Promise<void>;
  disconnect(): Promise<void>;
}
interface PeerQueue extends PeerResource {
  add(name: string, data: DeliverySignal, options: {attempts: number; removeOnComplete: boolean; removeOnFail: boolean}): Promise<unknown>;
}
type PeerWorker = PeerResource;
/** Minimal BullMQ 5 boundary; avoids a compile-time dependency on the optional peer. */
export interface BullmqPeer {
  Queue: new (name: string, options: {connection: Connection}) => PeerQueue;
  Worker: new (name: string, processor: (job: Job) => Promise<void>, options: {connection: Connection}) => PeerWorker;
}

const hintMs = 1000;
const workerMs = 8000;

function connection(url: string): Connection {
  try {
    if (typeof url !== "string" || url.length > 2048 || /[\x00-\x20\\#?]/.test(url)) throw new Error();
    const u = new URL(url);
    const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const tls = u.protocol === "rediss:";
    const port = u.port === "" ? 6379 : Number(u.port);
    if ((!tls && u.protocol !== "redis:") || !host || ["0.0.0.0", "::"].includes(host) ||
        (!tls && !["localhost", "127.0.0.1", "::1"].includes(host)) || port < 1 || port > 65535 ||
        !/^\/?\d*$/.test(u.pathname)) throw new Error();
    const db = Number(u.pathname.slice(1));
    if (!Number.isSafeInteger(db) || db < 0) throw new Error();
    return {host, port, db, ...(u.username ? {username: decodeURIComponent(u.username)} : {}),
      ...(u.password ? {password: decodeURIComponent(u.password)} : {}),
      ...(tls ? {tls: {servername: host}} : {}), connectTimeout: hintMs,
      maxRetriesPerRequest: 0, enableOfflineQueue: false, commandTimeout: hintMs};
  } catch { throw new RooqxError("VALIDATION_ERROR"); }
}

async function bounded<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<T>(resolve => {timer = setTimeout(() => resolve(fallback), ms);})]);
  } finally { clearTimeout(timer); }
}

/** Construct an adapter without importing the peer or opening sockets until explicit use. */
export function createBullmq(options: BullmqOptions, load: () => Promise<BullmqPeer>): BullmqAdapter {
  if (options.enabled === false) return {
    enqueue: async () => "disabled", start: async () => "disabled", close: async () => {}
  };
  if (options.enabled !== true || (options.environment !== "test" && options.environment !== "live"))
    throw new RooqxError("VALIDATION_ERROR");
  const projectId = assertUuidV7(options.projectId), environment = options.environment;
  const conn = connection(options.redisUrl), dispatch = options.dispatch;
  const name = `rqxp-hooks-${projectId}-${environment}`;
  let producer: PeerQueue | undefined, worker: PeerWorker | undefined;
  let retiring: Promise<void> | undefined;
  let closing: Promise<void> | undefined, pending: Promise<SignalResult> | undefined;
  let starting: Promise<"started" | "disabled" | "unavailable"> | undefined;
  let closed = false;
  let dispatching: Promise<void> | undefined;
  const abort = new AbortController();
  function scoped(data: unknown): DeliverySignal {
    const signal = deliverySignal(data);
    if (signal.projectId !== projectId || signal.environment !== environment)
      throw new RooqxError("VALIDATION_ERROR");
    return signal;
  }

  async function stop(resource: PeerResource, force = false, disconnectFirst = false): Promise<void> {
    // Queue replies are hints. Force-disconnect an unavailable producer instead of leaving retries alive.
    if (disconnectFirst) await bounded(Promise.resolve().then(() => resource.disconnect()).catch(() => {}), hintMs, undefined);
    const stopped = await bounded(Promise.resolve().then(() => resource.close(force)).then(() => true, () => false),
      hintMs, false);
    if (!stopped) await bounded(Promise.resolve().then(() => resource.disconnect()).catch(() => {}), hintMs, undefined);
  }

  return {
    async enqueue(value) {
      const data = scoped(value);
      // Drop overlapping hints rather than accumulating unbounded offline promises. Polling is authoritative.
      if (closed || pending || retiring) return "unavailable";
      let abandoned = false;
      const work = async (): Promise<SignalResult> => {
        try {
          if (!producer) {
            const peer = await load();
            if (closed || abandoned) return "unavailable";
            producer = new peer.Queue(name, {connection: {...conn}});
            producer.on("error", () => {}); // Never expose Redis credentials or raw errors.
          }
          await producer.add("hook", data, {attempts: 1, removeOnComplete: true, removeOnFail: true});
          return "queued";
        } catch { return "unavailable"; }
      };
      pending = bounded(work(), hintMs, "unavailable");
      const result = await pending;
      // A timed-out command might have succeeded. Abandon only the hint and reset its connection;
      // a later hint can reconnect without waiting for an indefinitely lost reply.
      abandoned = true;
      if (result === "unavailable" && producer) {
        const failed = producer;
        producer = undefined;
        retiring = stop(failed, true, true).finally(() => {retiring = undefined;});
      }
      pending = undefined;
      return result;
    },
    async start() {
      if (closed) return "unavailable";
      if (!dispatch) return "disabled";
      if (worker) return "started";
      starting ??= (async () => {
        try {
          const peer = await load();
          if (closed) return "unavailable" as const;
          const {commandTimeout: _timeout, ...workerConn} = conn;
          void _timeout;
          worker = new peer.Worker(name, async job => {
            if (closed || job.name !== "hook") return;
            let data: DeliverySignal;
            try { data = scoped(job.data); } catch { return; }
            const deadline = Date.now() + workerMs;
            const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(workerMs)]);
            const active = Promise.resolve().then(async () => { await dispatch(data, deadline, signal); });
            dispatching = active;
            try { await active; }
            catch { throw new RooqxError("INTERNAL_ERROR"); }
            finally { if (dispatching === active) dispatching = undefined; }
          }, {connection: {...workerConn, maxRetriesPerRequest: null, enableOfflineQueue: true}});
          worker.on("error", () => {});
          return "started" as const;
        } catch { return "unavailable" as const; }
      })();
      const current = starting;
      const result = await current;
      if (starting === current) starting = undefined;
      return result;
    },
    close() {
      closed = true;
      closing ??= (async () => {
        // Stop new callbacks first, then let the active PostgreSQL operation finish within its budget.
        if (dispatching) await bounded(dispatching.catch(() => {}), workerMs, undefined);
        abort.abort();
        // A forced BullMQ close skips Redis ACK waiting (not the host commit). PostgreSQL recovers
        // any unfinished claim. This also closes the worker's dedicated blocking connection.
        const queue = producer, consumer = worker;
        producer = undefined;
        worker = undefined;
        await Promise.all([retiring, queue && stop(queue, true, true), consumer && stop(consumer, true)]);
      })();
      return closing;
    }
  };
}
