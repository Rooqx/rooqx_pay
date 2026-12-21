import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { RooqxError } from "../../foundation/errors";
import type { ProviderId } from "../../foundation/errors";
import { readSecretString } from "../../foundation/config";
import type { ValidatedRooqxConfig } from "../../foundation/config";
import { parseProviderJson, MAX_PROVIDER_BYTES } from "./contract";
import type { ProviderOperation, ProviderScope } from "./contract";
import { assertRouteDecision, isStripeRequestKey } from "./router";
import type { RouteDecision } from "./router";
import type { z } from "zod";

const origins = Object.freeze({
  stripe: "https://api.stripe.com",
  paystack: "https://api.paystack.co",
  flutterwave: "https://api.flutterwave.com"
});
const consumedMutations = new WeakSet<RouteDecision>();
const reads: ReadonlySet<ProviderOperation> = new Set(["verifyCredentials", "verifyPayment", "getRefund", "listBanks", "getSubscription", "listAdjustments"]);

/** Stable transport-specific categories until the shared error owner adds public codes. */
export type FailureKind = "ProviderAuthError" | "ProviderRateLimitError" | "ProviderTimeoutError" |
  "ProviderValidationError" | "ProviderCapabilityError" | "ProviderDownError";

/** Safe transport failure. After possible dispatch, mutations always require reconciliation. */
export class ProviderTransportError extends RooqxError {
  constructor(readonly category: FailureKind, readonly correlationId: string, readonly possiblyDispatched: boolean, mutation: boolean, readonly retryAfterMs?: number) {
    super(possiblyDispatched && mutation ? "OUTCOME_UNKNOWN" :
      category === "ProviderCapabilityError" ? "UNSUPPORTED_CAPABILITY" :
      category === "ProviderValidationError" ? "VALIDATION_ERROR" : "OUTCOME_UNKNOWN");
  }

  /** Library-generated correlation only; raw causes, request details and headers never escape. */
  override toJSON() {
    return { ...super.toJSON(), category: this.category, correlationId: this.correlationId, possiblyDispatched: this.possiblyDispatched };
  }
}

/** Credential resolver bound to a verified account and mode. */
export interface HttpCredential {
  readonly scope: ProviderScope;
  readSecret(): string;
}

/** Resolve an environment credential from the already verified configuration, without exposing it in logs. */
export function configuredHttpCredential(config: ValidatedRooqxConfig, scope: ProviderScope): HttpCredential {
  const entry = config.providers.find(p => p.provider === scope.provider && p.merchant.merchantRef === scope.merchantRef);
  if (!entry || config.environment !== scope.environment || (entry.apiVersion !== undefined && entry.apiVersion !== scope.apiVersion) ||
      entry.apiCredential.source !== "environment" || !entry.apiCredential.secret) throw new RooqxError("UNSUPPORTED_CAPABILITY");
  const handle = entry.apiCredential.secret;
  return Object.freeze({ scope: Object.freeze({ ...scope }), readSecret: () => readSecretString(handle) });
}

/** Deadline is absolute epoch milliseconds and excludes the coordinator's commit reserve. */
export interface HttpRequest<T> {
  readonly decision: RouteDecision;
  readonly path: string;
  readonly method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
  readonly credential: HttpCredential;
  readonly body?: string;
  readonly contentType?: "application/json" | "application/x-www-form-urlencoded";
  /** Optional assertion of the persisted Stripe POST key; never overrides routed authority. */
  readonly idempotencyKey?: string;
  readonly schema: z.ZodType<T>;
  readonly deadlineMs: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

interface Dependencies {
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly random: () => number;
  readonly delay: (ms: number, signal?: AbortSignal) => Promise<unknown>;
}

const defaults: Dependencies = { fetch: (...args) => fetch(...args), now: Date.now, random: Math.random,
  delay: (ms, signal) => sleep(ms, undefined, { signal }) };

/** Parse Retry-After delta seconds or HTTP date; ignore malformed hints, never shorten valid ones. */
export function retryAfterMs(value: string | null, now: number): number {
  if (value === null) return 0;
  if (/^[0-9]+$/.test(value)) return Math.min(Number(value) * 1000, Number.MAX_SAFE_INTEGER);
  if (!/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) return 0;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - now) : 0;
}

function admittedEndpoint(decision: RouteDecision, method: HttpRequest<unknown>["method"], path: string): boolean {
  const actual = path.split("/");
  return decision.endpoints.some(endpoint => {
    if (method !== endpoint.method) return false;
    const expected = endpoint.path.split("/");
    return actual.length === expected.length && expected.every((segment, index) =>
      segment === ":id" ? /^[A-Za-z0-9_-]+$/.test(actual[index] ?? "") : segment === actual[index]);
  });
}

function destination(provider: ProviderId, path: string): URL {
  if (!Object.hasOwn(origins, provider) || !/^\/(?!\/)/.test(path) ||
      /[\\#\u0000-\u0020\u007f]/.test(path) || /%(?:2f|5c|2e|00)/i.test(path.split("?")[0] ?? "") || /(?:^|\/)\.{1,2}(?:\/|$)/.test(path.split("?")[0] ?? "")) throw new RooqxError("VALIDATION_ERROR");
  const origin = origins[provider];
  const url = new URL(path, origin);
  if (url.origin !== origin || url.username || url.password ||
      (provider === "stripe" && !url.pathname.startsWith("/v1/")) ||
      (provider === "flutterwave" && !url.pathname.startsWith("/v3/"))) throw new RooqxError("VALIDATION_ERROR");
  return url;
}

// Race cancellation even when a response stream or injected fetch ignores the signal.
async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let onAbort: () => void = () => undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error("Provider operation cancelled"));
      signal.addEventListener("abort", onAbort, { once: true });
    })]);
  } finally { signal.removeEventListener("abort", onAbort); }
}

async function readBody(response: Response, signal: AbortSignal): Promise<string> {
  if (!/^application\/(?:json|[a-z0-9.+-]+\+json)(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) throw new RooqxError("VALIDATION_ERROR");
  const length = response.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_PROVIDER_BYTES)) throw new RooqxError("VALIDATION_ERROR");
  if (!response.body) throw new RooqxError("VALIDATION_ERROR");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let result = "";
  try {
    while (true) {
      signal.throwIfAborted();
      const part = await abortable(reader.read(), signal);
      signal.throwIfAborted();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > MAX_PROVIDER_BYTES) throw new RooqxError("VALIDATION_ERROR");
      result += decoder.decode(part.value, { stream: true });
    }
    return result + decoder.decode();
  } finally {
    // Don't wait indefinitely for a malicious stream's cancellation.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Native fetch client; optional synthetic transport/time dependencies are accepted only in tests. */
export function createProviderHttpClient(testDependencies?: Partial<Dependencies>) {
  if (testDependencies && process.env.NODE_ENV !== "test") throw new RooqxError("UNSUPPORTED_CAPABILITY");
  const deps = { ...defaults, ...testDependencies };
  return async function send<T>(input: HttpRequest<T>): Promise<T> {
    const correlationId = randomUUID();
    const fail = (kind: FailureKind, dispatched: boolean, mutation: boolean, retryAfter?:number) => new ProviderTransportError(kind, correlationId, dispatched, mutation, retryAfter);
    let url: URL;
    let headers: Headers;
    let mutation: boolean;
    try {
      assertRouteDecision(input.decision);
      if (consumedMutations.has(input.decision)) throw new RooqxError("UNSUPPORTED_CAPABILITY");
      const request = input.decision.request;
      mutation = !reads.has(request.operation);
      const scope = input.credential.scope;
      if (scope.provider !== request.provider || scope.merchantRef !== request.merchantRef ||
          scope.environment !== request.environment || scope.apiVersion !== request.apiVersion) throw new RooqxError("UNSUPPORTED_CAPABILITY");
      if (!["GET", "POST", "PUT", "DELETE", "PATCH"].includes(input.method) || (mutation && input.method === "GET") || (!mutation && input.method !== "GET") ||
          (!mutation && input.body !== undefined) ||
          !Number.isFinite(input.deadlineMs) || (input.timeoutMs !== undefined && (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0))) throw new RooqxError("VALIDATION_ERROR");
      url = destination(request.provider, input.path);
      if (!admittedEndpoint(input.decision, input.method, url.pathname)) throw new RooqxError("UNSUPPORTED_CAPABILITY");
      // Stripe v1 POSTs must use the persisted key. A caller cannot omit or replace the key
      // and accidentally create a second financial operation during recovery.
      let stripeKey: string | undefined;
      if (request.provider === "stripe" && input.method === "POST") {
        const required = request.operation === "initializeCheckout" || request.operation === "createRefund";
        if (required || request.providerRequestKey !== undefined || input.idempotencyKey !== undefined) {
          if (!isStripeRequestKey(request.providerRequestKey) ||
              (input.idempotencyKey !== undefined && input.idempotencyKey !== request.providerRequestKey)) {
            throw new RooqxError("VALIDATION_ERROR");
          }
          stripeKey = request.providerRequestKey;
        }
      } else if (input.idempotencyKey !== undefined) throw new RooqxError("UNSUPPORTED_CAPABILITY");
      const secret = input.credential.readSecret();
      if (!secret || /[\r\n]/.test(secret)) throw new RooqxError("VALIDATION_ERROR");
      headers = new Headers({ Authorization: "Bearer " + secret, Accept: "application/json" });
      if (input.body !== undefined) headers.set("Content-Type", input.contentType ?? "application/json");
      if (request.provider === "stripe") {
        headers.set("Stripe-Version", request.apiVersion);
        if (stripeKey !== undefined) headers.set("Idempotency-Key", stripeKey);
      }
    } catch (error) { throw fail(error instanceof RooqxError && error.code === "UNSUPPORTED_CAPABILITY" ? "ProviderCapabilityError" : "ProviderValidationError", false, false); }
    const timeout = Math.min(input.timeoutMs ?? 10_000, 15_000);
    for (let attempt = 0; attempt < (mutation ? 1 : 2); attempt++) {
      const remaining = input.deadlineMs - deps.now();
      if (remaining <= 0 || input.signal?.aborted) throw fail("ProviderTimeoutError", false, mutation);
      const timer = AbortSignal.timeout(Math.max(1, Math.floor(Math.min(timeout, remaining))));
      const signal = input.signal ? AbortSignal.any([input.signal, timer]) : timer;
      let kind: FailureKind = "ProviderDownError";
      let retryable = false;
      let hint = 0;
      let dispatched = false;
      try {
        signal.throwIfAborted();
        // From this point even a thrown fetch may represent an accepted mutation.
        dispatched = true;
        if (mutation) consumedMutations.add(input.decision);
        const response = await abortable(deps.fetch(url, { method: input.method, headers, redirect: "error", signal,
          ...(input.body === undefined ? {} : { body: input.body }) }), signal);
        if (response.redirected || (response.url && new URL(response.url).origin !== url.origin) ||
            (response.status >= 300 && response.status < 400)) {
          void response.body?.cancel().catch(() => undefined);
          throw fail("ProviderValidationError", true, mutation);
        }
        if (response.ok) {
          try {
            const data = parseProviderJson(await readBody(response, signal), input.schema);
            signal.throwIfAborted();
            if (deps.now() >= input.deadlineMs) throw fail("ProviderTimeoutError", true, mutation);
            return data;
          } catch {
            void response.body?.cancel().catch(() => undefined);
            throw fail(signal.aborted || deps.now() >= input.deadlineMs ? "ProviderTimeoutError" : "ProviderValidationError", true, mutation);
          }
        }
        void response.body?.cancel().catch(() => undefined);
        if (response.status === 401 || response.status === 403) kind = "ProviderAuthError";
        else if (response.status === 429) { kind = "ProviderRateLimitError"; retryable = true; }
        else if ([408, 500, 502, 503, 504].includes(response.status)) {
          kind = response.status === 408 ? "ProviderTimeoutError" : "ProviderDownError"; retryable = true;
        } else kind = "ProviderValidationError";
        hint = retryAfterMs(response.headers.get("retry-after"), deps.now());
      } catch (error) {
        if (error instanceof ProviderTransportError && error.correlationId === correlationId) throw error;
        kind = signal.aborted ? "ProviderTimeoutError" : "ProviderDownError";
        retryable = !input.signal?.aborted;
      }
      const delay = Math.max(hint, 100 + Math.floor(deps.random() * 200));
      if (mutation || !retryable || attempt === 1 || input.signal?.aborted || deps.now() + delay >= input.deadlineMs) {
        throw fail(kind, dispatched, mutation,kind==="ProviderRateLimitError"?Math.max(hint,1000):undefined);
      }
      try { await deps.delay(delay, input.signal); }
      catch { throw fail("ProviderTimeoutError", dispatched, mutation); }
    }
    throw fail("ProviderDownError", false, mutation);
  };
}
