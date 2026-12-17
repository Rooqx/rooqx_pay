import { types } from "node:util";
import type { Environment, RooqxErrorCode } from "../types";
import { toSafeError } from "./errors";

const actions = [
  "checkout_start",
  "provider_call",
  "webhook_intake",
  "settle",
  "outbox_deliver",
  "reconcile"
] as const;
const resourceTypes = ["checkout", "payment", "webhook_event", "outbox_job", "refund"] as const;
const modes = ["test", "live"] as const;
const results = ["ok", "error"] as const;
const maxLatencyMs = 86_400_000;
const maxCounter = 2_147_483_647;
const opaqueUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

declare const logIdBrand: unique symbol;

/** Opaque handle for a server-owned correlation or resource ID. */
export type LogId = { readonly [logIdBrand]: true };

const logIds = new WeakMap<object, string>();

/**
 * Wrap an opaque UUIDv4/v7 from a trusted generator or an authorized server record.
 * Pass only server-owned IDs allocated for correlation or resources. Omit request,
 * provider and bearer IDs even if they have UUID syntax. Invalid IDs return undefined.
 */
export function logIdFromTrustedUuid(value: unknown): LogId | undefined {
  if (typeof value !== "string" || value.length !== 36 || !opaqueUuid.test(value)) {
    return undefined;
  }
  const id = Object.freeze({}) as LogId;
  logIds.set(id, value);
  return id;
}

/** Operational options. Supply mode and measurements from trusted server state. */
export interface LogOptions {
  readonly action: (typeof actions)[number];
  readonly result: (typeof results)[number];
  readonly error?: unknown;
  readonly mode?: Environment;
  readonly correlationId?: LogId | undefined;
  readonly resourceType?: (typeof resourceTypes)[number];
  readonly resourceId?: LogId | undefined;
  /** Elapsed milliseconds, from 0 to 86,400,000 inclusive. */
  readonly latencyMs?: number;
  /** One-based attempt number, up to 2,147,483,647. */
  readonly attempt?: number;
  /** Positive lease owner generation, up to 2,147,483,647. */
  readonly ownerGeneration?: number;
}

/** Flat operational event passed to the destination. */
export interface SafeLogEvent {
  readonly time: string;
  readonly action: LogOptions["action"];
  readonly resultCode: "OK" | RooqxErrorCode;
  readonly mode?: Environment;
  readonly correlationId?: string;
  readonly resourceType?: NonNullable<LogOptions["resourceType"]>;
  readonly resourceId?: string;
  readonly latencyMs?: number;
  readonly attempt?: number;
  readonly ownerGeneration?: number;
}

/**
 * Trusted synchronous destination with Pino's object-only info call shape.
 * Complete the call synchronously. A returned native Promise is a sink failure.
 */
export interface LogDestination {
  info(event: SafeLogEvent): void;
}

function ownData(target: object, key: keyof LogOptions): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

function allowedValue<T extends string>(raw: unknown, allowed: readonly T[]): T | undefined {
  return allowed.find((value) => value === raw);
}

function readLogId(value: unknown): string | undefined {
  return typeof value === "object" && value !== null ? logIds.get(value) : undefined;
}

function counter(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= maxCounter
    ? value
    : undefined;
}

/**
 * Submit a fresh operational event. Invalid required fields discard the event.
 * Invalid optional fields are omitted. Omitted or unknown errors on failed events
 * use INTERNAL_ERROR. Submitted means the synchronous call returned, with no
 * delivery guarantee. A throw or returned native Promise reports sink_failed.
 * The destination may already have acted. Keep payment and audit decisions independent.
 */
export function emitLog(
  destination: LogDestination,
  input: LogOptions
): "submitted" | "discarded" | "sink_failed" {
  // Even reading own property descriptors on a proxy can execute caller code.
  if (typeof input !== "object" || input === null || types.isProxy(input)) {
    return "discarded";
  }
  const action = allowedValue(ownData(input, "action"), actions);
  const result = allowedValue(ownData(input, "result"), results);
  if (action === undefined || result === undefined) {
    return "discarded";
  }

  const mode = allowedValue(ownData(input, "mode"), modes);
  const resourceType = allowedValue(ownData(input, "resourceType"), resourceTypes);
  const correlationId = readLogId(ownData(input, "correlationId"));
  // UUID-shaped strings can still be credentials. Only unwrap explicitly trusted handles.
  const resourceId = resourceType === undefined ? undefined : readLogId(ownData(input, "resourceId"));
  const rawLatency = ownData(input, "latencyMs");
  const latencyMs = typeof rawLatency === "number" && rawLatency >= 0 && rawLatency <= maxLatencyMs
    ? Math.abs(rawLatency)
    : undefined;
  const attempt = counter(ownData(input, "attempt"));
  const ownerGeneration = counter(ownData(input, "ownerGeneration"));

  const event: SafeLogEvent = {
    time: new Date().toISOString(),
    action,
    resultCode: result === "ok" ? "OK" : toSafeError(ownData(input, "error")).code,
    ...(mode === undefined ? {} : { mode }),
    ...(correlationId === undefined ? {} : { correlationId }),
    ...(resourceType === undefined ? {} : { resourceType }),
    ...(resourceId === undefined ? {} : { resourceId }),
    ...(latencyMs === undefined ? {} : { latencyMs }),
    ...(attempt === undefined ? {} : { attempt }),
    ...(ownerGeneration === undefined ? {} : { ownerGeneration })
  };
  try {
    const completion = destination.info(event);
    if (types.isPromise(completion)) {
      // Observe rejections immediately and discard fulfilled values to avoid reading their then property again.
      void Promise.prototype.then.call(completion, () => {}, () => {});
      return "sink_failed";
    }
    return "submitted";
  } catch {
    return "sink_failed";
  }
}
