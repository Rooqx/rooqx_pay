import { createHash, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";
import { RooqxError } from "../../../foundation/errors";
import { correlateObservation, MAX_PROVIDER_BYTES, parseProviderJson, unknownStatusDigest } from "../contract";
import type { Capability, Observation, ProviderAdapter, ProviderOperation, ProviderRequest, ProviderResult, RequestFor } from "../contract";
import { createProviderHttpClient } from "../http-client";
import type { CanonicalMoney } from "../../../foundation/money";
import type { HttpCredential } from "../http-client";
import { decodeProviderAmount, encodeProviderAmount } from "../money";
import { routeProvider, validateProviderReference } from "../router";
import type { RouteDecision } from "../router";
import * as schemas from "./schemas";

/** V3 docs reviewed 2026-12-20; no claim of sandbox qualification or account activation. */
export const flutterwaveManifest = Object.freeze({
  apiVersion: "v3", webhookVersion: "v3", verifiedDocsOn: "2026-12-20",
  origin: "https://api.flutterwave.com", merchantMode: "account-dependent",
  region: "explicitly approved per capability",
  documentation: "https://developer.flutterwave.com/api/charge/standard",
});

/** Additional persisted wire terms not present in the shared ProviderRequest.
 * The trusted host supplies these before dispatch, never from browser or webhook input.
 */
export interface FlutterwaveBinding {
  readonly request: ProviderRequest;
  /** Only an unconsumed durable send claim may be marked fresh by the coordinator. */
  readonly dispatch?: "fresh" | "recovery";
  readonly customerEmail?: string;
  readonly customerId?: string;
  readonly redirectUrl?: string;
  readonly originalFlwRef?: string;
  /** Verified original charge principal, not the amount requested for refund. */
  readonly originalChargeAmount?: CanonicalMoney;
  readonly planId?: string;
  readonly planName?: string;
  readonly interval?: "daily" | "weekly" | "monthly" | "quarterly" | "yearly";
  readonly duration?: number;
}

/** An independently verified account binding (RFC-001 F20), not a discovery result.
 * Secrets are read only at dispatch. The host must attest each capability and
 * credential version, including regional eligibility and partial-refund permission.
 */
export interface FlutterwaveOptions {
  readonly credential: HttpCredential;
  readonly accountId: string;
  readonly capabilities: readonly Capability[];
  readonly startsEnabled: boolean;
  readonly bindings: readonly FlutterwaveBinding[];
  readonly webhook: { readonly version: "v3"; readSecret(): string };
  /** Absolute deadline, excluding the caller's commit reserve. */
  readonly deadlineMs: () => number;
  readonly signal?: AbortSignal;
  /** Synthetic HTTP transport, rejected outside NODE_ENV=test by the shared client. */
  readonly testFetch?: typeof fetch;
}

const unsupported = (): never => { throw new RooqxError("UNSUPPORTED_CAPABILITY"); };
const invalid = (): never => { throw new RooqxError("VALIDATION_ERROR"); };
const uncertain = (): never => { throw new RooqxError("OUTCOME_UNKNOWN"); };
const review = (): ProviderResult => ({ observations: [], reviewRequired: true });
const numeric = (id: unknown): id is string => typeof id === "string" && /^[1-9][0-9]{0,127}$/.test(id);
const pathId = (id: unknown): string => {
  if (!numeric(id) || BigInt(id) > 2147483647n) return unsupported();
  return id;
};
const email = (value: unknown): string => {
  if (typeof value !== "string" || value.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return invalid();
  return value;
};
function https(value: unknown, hosted = false): string {
  try {
    if (typeof value !== "string" || value.length > 2048 || /[\s\\]/.test(value)) return invalid();
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.hash ||
        (hosted && (url.hostname !== "checkout.flutterwave.com" || url.port || !url.pathname.startsWith("/v3/hosted/pay/")))) return invalid();
    return value;
  } catch { return invalid(); }
}

const terminalRefund = new Set(["completed-bank-transfer", "completed-momo", "completed-mpgs", "completed-offline", "completed-preauth"]);
const processingRefund = new Set(["completed", "processing", "pending-momo", "pending-bank-transfer", "pending-mpgs"]);
function wireMethod(request: ProviderRequest): string | undefined {
  if (request.method === "card") return "card";
  if (request.method === "bank_transfer" && request.region === "NG" && request.amount.currency === "NGN") return "banktransfer";
  if (request.method === "mobile_money" && request.region === "KE" && request.amount.currency === "KES") return "mpesa";
  // Other regional aliases conflict in the v3 tables; require endpoint proof.
  return undefined;
}
const states = {
  verified_success: { nextAction: "none", reason: "confirmed" },
  pending: { nextAction: "verify", reason: "processing" },
  rejected: { nextAction: "none", reason: "declined" },
  unknown: { nextAction: "review", reason: "unknown_status" },
  mismatch: { nextAction: "review", reason: "scope_mismatch" },
} as const;
type Outcome = keyof typeof states;

function resource(operation: ProviderOperation): Observation["resource"] {
  switch (operation) {
    case "createRefund": case "getRefund": return "refund";
    case "syncPlan": return "plan";
    case "getSubscription": case "cancelSubscription": return "subscription";
    default: return "payment";
  }
}

/** Builds a scoped, v3-only adapter. It never writes business state or replays a mutation.
 * Account discovery and vault activation remain the responsibility of the trusted host.
 */
export function flutterwave(options: FlutterwaveOptions): ProviderAdapter {
  if (!options || !options.credential || !options.webhook || options.webhook.version !== "v3" ||
      !numeric(options.accountId) || !Array.isArray(options.capabilities) || !Array.isArray(options.bindings) ||
      typeof options.credential.readSecret !== "function" || typeof options.webhook.readSecret !== "function" ||
      typeof options.deadlineMs !== "function" || !options.credential.scope) return invalid();
  const scope = Object.freeze({ ...options.credential.scope });
  if (scope.provider !== "flutterwave" || scope.apiVersion !== "v3" || !["test", "live"].includes(scope.environment) ||
      !/^[A-Za-z0-9][A-Za-z0-9_:.\-]{0,127}$/.test(scope.merchantRef)) return unsupported();
  const accountId = options.accountId;
  const readSecret = options.credential.readSecret.bind(options.credential);
  const readWebhookSecret = options.webhook.readSecret.bind(options.webhook);
  const implemented = new Set<ProviderOperation>(["initializeCheckout", "verifyPayment", "createRefund", "getRefund",
    "syncPlan", "getSubscription", "cancelSubscription"]);
  const capabilities = Object.freeze(options.capabilities.filter((c: Capability) => c.apiVersion === "v3" && implemented.has(c.operation))
    .map((c: Capability) => Object.freeze({
    ...c, endpoints: Object.freeze(c.endpoints.map(e => Object.freeze({ ...e }))),
  })));
  const bindings = structuredClone(options.bindings);
  const credential: HttpCredential = {
    scope,
    readSecret: () => {
      const secret = readSecret();
      // Test keys have a distinct prefix. This is a mode check, not proof of identity.
      if (!/^FLWSECK(?:_TEST)?-[A-Za-z0-9-]+$/.test(secret)) return invalid();
      if (secret.startsWith("FLWSECK_TEST-") !== (scope.environment === "test")) return unsupported();
      return secret;
    },
  };
  const send = createProviderHttpClient(options.testFetch ? { fetch: options.testFetch } : undefined);
  const route = { scope, capabilities, startsEnabled: options.startsEnabled };
  const attempted = new Set<string>();
  const unresolvedRefunds = new Map<string, string>();
  // A scoped adapter lasts one bounded job. A sequence of preflight reads cannot
  // extend that job's absolute deadline by obtaining a new budget for each call.
  const deadlineMs = options.deadlineMs();
  if (!Number.isFinite(deadlineMs)) return invalid();
  const offline = options.testFetch !== undefined;
  const signal = options.signal;

  function binding(request: ProviderRequest, operation: ProviderOperation): FlutterwaveBinding {
    if (request.operation !== operation || request.provider !== scope.provider || request.merchantRef !== scope.merchantRef ||
        request.apiVersion !== scope.apiVersion || request.environment !== scope.environment || request.nativeTrial ||
        request.providerRequestKey !== undefined || !wireMethod(request) ||
        (request.plan && request.method !== "card")) return unsupported();
    const matches = bindings.filter(b => isDeepStrictEqual(b.request, request));
    if (matches.length !== 1) return invalid();
    const selected = matches[0]!;
    if (["initializeCheckout", "createRefund", "syncPlan", "cancelSubscription"].includes(operation) &&
        selected.dispatch !== "fresh") return uncertain();
    return selected;
  }
  function decision(request: ProviderRequest): RouteDecision {
    return routeProvider([route], { byCurrency: {} }, { ...request, override: "flutterwave" });
  }
  function requireEndpoint(d: RouteDecision, method: "GET" | "POST" | "PUT", path: string): void {
    if (!d.endpoints.some(e => e.method === method && e.path === path)) return unsupported();
  }
  function result(request: ProviderRequest, outcome: Outcome, ids: Observation["ids"] = {},
    source: Observation["source"] = "api_read", amount?: Observation["amount"], rawStatus?: string): ProviderResult {
    // V3 does not consistently expose the instant a status became final.
    // Record the read/observation instant, not the resource's creation date.
    const now = Date.now();
    const observation: Observation = {
      ...scope, reference: request.reference, schemaVersion: 1, resource: resource(request.operation),
      source, observedAt: now, effectiveAt: now, ids, outcome, ...states[outcome],
      ...(amount ? { amount } : {}), ...(source === "verified_webhook" ? { webhookVersion: "v3" } : {}),
      ...(outcome === "unknown" && rawStatus ? { unknownStatusDigest: unknownStatusDigest(rawStatus) } : {}),
    };
    const normalized = correlateObservation(observation, request, "v3");
    return { observations: [normalized], ...(normalized.nextAction === "review" ? { reviewRequired: true as const } : {}) };
  }
  function agrees(request: ProviderRequest, wire: string, endpoint: "checkout" | "refund" | "plan"): boolean {
    try {
      return decodeProviderAmount("flutterwave", endpoint, request.amount.currency, wire).amountMinor === request.amount.amountMinor;
    } catch { return false; }
  }
  function refundTerms(request: ProviderRequest, b: FlutterwaveBinding): void {
    const original = b.originalChargeAmount;
    if (!b.originalFlwRef || !original || original.kind !== "canonical_money" ||
        original.currency !== request.amount.currency || original.amountMinor < request.amount.amountMinor) return invalid();
  }
  function modeMatches(mode: string | undefined): boolean {
    return mode === undefined || mode === scope.environment;
  }
  function matchesPlanScope(request: ProviderRequest, data: {
    account_id?: string | undefined; mode?: string | undefined; currency?: string | undefined;
  }): boolean {
    // V3 rows can omit account/mode (bound by the verified credential), and
    // subscription currency (checked against the required plan currency).
    // Explicit conflicts override that inference; malformed fields fail parsing.
    return (data.account_id === undefined || data.account_id === accountId) &&
      modeMatches(data.mode) && (data.currency === undefined || data.currency === request.amount.currency);
  }
  async function http<T>(d: RouteDecision, method: "GET" | "POST" | "PUT", path: string, schema: z.ZodType<T>, body?: object): Promise<T> {
    if (method !== "GET") {
      // In-memory guard supplements, never replaces, the durable coordinator's send claim.
      const key = d.request.operation + ":" + d.request.reference;
      if (attempted.has(key)) return uncertain();
      attempted.add(key);
    }
    return send({ decision: d, method, path, schema, credential, deadlineMs,
      ...(signal ? { signal } : {}),
      ...(body ? { body: JSON.stringify(body) } : {}) });
  }
  async function checkPlan(request: ProviderRequest, b: FlutterwaveBinding, read: RouteDecision): Promise<boolean> {
    if (!request.plan || !b.planId || !b.interval || !b.planName || b.duration === undefined) return invalid();
    requireEndpoint(read, "GET", "/v3/payment-plans/:id");
    const { data } = await http(read, "GET", "/v3/payment-plans/" + pathId(b.planId), schemas.plan);
    return matchesPlanScope(request, data) && data.id === b.planId && agrees(request, data.amount, "plan") &&
      data.interval === b.interval && data.name === b.planName && data.duration === String(b.duration) && data.status === "active";
  }
  async function readSubscription(request: ProviderRequest, b: FlutterwaveBinding, read: RouteDecision) {
    if (!request.plan || !b.interval || !b.planName || b.duration === undefined) return invalid();
    requireEndpoint(read, "GET", "/v3/subscriptions");
    requireEndpoint(read, "GET", "/v3/payment-plans/:id");
    const id = pathId(request.subscriptionId);
    const planId = pathId(b.planId);
    const customerEmail = email(b.customerEmail);
    if (!numeric(b.customerId)) return invalid();
    const query = new URLSearchParams({ email: customerEmail, plan: planId, page: "1" });
    const response = await http(read, "GET", "/v3/subscriptions?" + query.toString(), schemas.subscriptionList);
    // Do not select an apparently matching row from an incomplete/ambiguous list.
    if (response.meta.page_info.current_page !== "1" || response.meta.page_info.total_pages !== "1" ||
        response.meta.page_info.total !== String(response.data.length)) return undefined;
    const matches = response.data.filter(s => s.id === id);
    if (matches.length !== 1) return undefined;
    const s = matches[0]!;
    if (!matchesPlanScope(request, s) || s.plan !== planId || s.customer.id !== b.customerId || s.customer.customer_email !== customerEmail ||
        !agrees(request, s.amount, "plan") || !await checkPlan(request, b, read)) return undefined;
    return s;
  }
  return Object.freeze({
    scope, capabilities,
    // No documented v3 read reliably enumerates identity, mode and eligible capabilities.
    // Never return the supplied account as if it were independently discovered.
    async verifyCredentials() { return unsupported(); },
    async initializeCheckout(request: RequestFor<"initializeCheckout">) {
      const b = binding(request, "initializeCheckout");
      request = b.request as RequestFor<"initializeCheckout">;
      const d = decision(request);
      requireEndpoint(d, "POST", "/v3/payments");
      const amount = Number(encodeProviderAmount("flutterwave", "checkout", request.amount));
      const customer = { email: email(b.customerEmail) };
      const redirect_url = https(b.redirectUrl);
      if (request.resourceId || request.originalChargeId || request.subscriptionId) return invalid();
      let payment_plan: number | undefined;
      if (request.plan) {
        payment_plan = Number(pathId(b.planId));
        // Read capability explicitly admits the plan endpoint; never let a plan override the approved price.
        const read = decision({ ...request, operation: "verifyPayment" });
        if (!await checkPlan(request, b, read)) return result(request, "mismatch");
      } else if (b.planId) return invalid();
      const response = await http(d, "POST", "/v3/payments", schemas.checkout, {
        tx_ref: request.reference, amount, currency: request.amount.currency, redirect_url,
        customer, payment_options: wireMethod(request), ...(payment_plan === undefined ? {} : { payment_plan }),
      });
      let hostedUrl: string;
      try { hostedUrl = https(response.data.link, true); } catch { return uncertain(); }
      return { ...result(request, "pending", {}, "mutation_reply"), hostedUrl };
    },
    async verifyPayment(request: RequestFor<"verifyPayment">) {
      const b = binding(request, "verifyPayment");
      request = b.request as RequestFor<"verifyPayment">;
      const d = decision(request);
      const customerEmail = email(b.customerEmail);
      requireEndpoint(d, "GET", request.resourceId ? "/v3/transactions/:id/verify" : "/v3/transactions/verify_by_reference");
      if (request.plan) requireEndpoint(d, "GET", "/v3/payment-plans/:id");
      const path = request.resourceId ? "/v3/transactions/" + pathId(request.resourceId) + "/verify" :
        "/v3/transactions/verify_by_reference?" + new URLSearchParams({ tx_ref: request.reference }).toString();
      const { data } = await http(d, "GET", path, schemas.transaction);
      if (data.account_id !== accountId || !modeMatches(data.mode) || data.tx_ref !== request.reference ||
          data.customer.email !== customerEmail || (b.customerId && data.customer.id !== b.customerId) ||
          (request.resourceId && data.id !== request.resourceId) || data.payment_type !== wireMethod(request) ||
          (b.originalFlwRef && data.flw_ref !== b.originalFlwRef)) return result(request, "mismatch");
      if (data.currency !== request.amount.currency || !agrees(request, data.amount, "checkout")) return result(request, "mismatch");
      if (request.plan && !await checkPlan(request, b, d)) return result(request, "mismatch");
      const ids = { payment: data.id, transaction: data.id, charge: data.id, customer: data.customer.id };
      // Provider docs permit overpayment; Rooqx requires exact approved gross, not net or excess.
      const outcome = data.status === "successful" ? "verified_success" : data.status === "failed" && request.resourceId ? "rejected" :
        data.status === "pending" ? "pending" : "unknown";
      return result(request, outcome, ids, "api_read", request.amount, data.status);
    },
    async createRefund(request: RequestFor<"createRefund">) {
      const b = binding(request, "createRefund");
      request = b.request as RequestFor<"createRefund">;
      const d = decision(request);
      const charge = pathId(request.originalChargeId);
      refundTerms(request, b);
      if (request.resourceId) return invalid();
      if (scope.environment === "test" && request.method === "card" && !offline) return unsupported();
      const amount = Number(encodeProviderAmount("flutterwave", "refund", request.amount));
      // The database coordinator enforces this across workers. Also deny a
      // second unresolved automatic refund within this scoped adapter.
      if (unresolvedRefunds.has(charge)) return uncertain();
      unresolvedRefunds.set(charge, request.reference);
      const { data } = await http(d, "POST", "/v3/transactions/" + charge + "/refund", schemas.refund,
        { amount, comments: request.reference });
      // The initiation reply's tx_id is NOT the original charge ID. A successful
      // call gives a candidate individual refund ID; disbursement needs a read.
      if (data.account_id !== accountId || !modeMatches(data.mode) || (data.transaction_id && data.transaction_id !== charge) ||
          (data.currency && data.currency !== request.amount.currency) || !agrees(request, data.amount_refunded, "refund")) return result(request, "mismatch", {}, "mutation_reply");
      // The docs conflict about flw_ref in the creation reply (example URF vs
      // original charge reference). Keep the ID for recovery, never settle here.
      return result(request, "pending", { refund: data.id, charge }, "mutation_reply", request.amount);
    },
    async getRefund(request: RequestFor<"getRefund">) {
      const b = binding(request, "getRefund");
      request = b.request as RequestFor<"getRefund">;
      const d = decision(request);
      if (!request.resourceId) return review(); // No safe amount/time/list-based recovery.
      const id = pathId(request.resourceId);
      const charge = pathId(request.originalChargeId);
      refundTerms(request, b);
      const { data } = await http(d, "GET", "/v3/refunds/" + id, schemas.refund);
      if (data.id !== id || data.account_id !== accountId || !modeMatches(data.mode) ||
          data.transaction_id !== charge || data.flw_ref !== b.originalFlwRef ||
          (data.currency && data.currency !== request.amount.currency) || !agrees(request, data.amount_refunded, "refund")) return result(request, "mismatch");
      const outcome = terminalRefund.has(data.status) ? "verified_success" : processingRefund.has(data.status) ? "pending" : "unknown";
      if (outcome === "verified_success" && unresolvedRefunds.get(charge) === request.reference) unresolvedRefunds.delete(charge);
      return result(request, outcome, { refund: id, charge }, "api_read", request.amount, data.status);
    },
    async syncPlan(request: RequestFor<"syncPlan">) {
      const b = binding(request, "syncPlan");
      request = b.request as RequestFor<"syncPlan">;
      const d = decision(request);
      if (!request.plan || request.method !== "card" || request.resourceId || b.planId ||
          !b.planName || b.planName.length > 128 || !b.interval || !["daily", "weekly", "monthly", "quarterly", "yearly"].includes(b.interval) ||
          b.duration === undefined || !Number.isInteger(b.duration) || b.duration < 1 || b.duration > 2147483647) return invalid();
      const { data } = await http(d, "POST", "/v3/payment-plans", schemas.plan, {
        name: b.planName, interval: b.interval, duration: b.duration,
        amount: Number(encodeProviderAmount("flutterwave", "plan", request.amount)), currency: request.amount.currency,
      });
      if (!matchesPlanScope(request, data) || data.name !== b.planName || data.interval !== b.interval || data.duration !== String(b.duration) ||
          !agrees(request, data.amount, "plan") || data.status !== "active") return result(request, "mismatch", {}, "mutation_reply");
      return result(request, "verified_success", { plan: data.id }, "mutation_reply", request.amount);
    },
    async getSubscription(request: RequestFor<"getSubscription">) {
      const b = binding(request, "getSubscription");
      request = b.request as RequestFor<"getSubscription">;
      const s = await readSubscription(request, b, decision(request));
      if (!s) return result(request, "mismatch");
      // No verified paid period is exposed by this endpoint. Active isn't paid coverage.
      return result(request, s.status === "cancelled" ? "verified_success" : s.status === "active" ? "pending" : "unknown",
        { subscription: s.id, customer: s.customer.id, plan: s.plan }, "api_read", request.amount, s.status);
    },
    async cancelSubscription(request: RequestFor<"cancelSubscription">) {
      const b = binding(request, "cancelSubscription");
      request = b.request as RequestFor<"cancelSubscription">;
      const d = decision(request);
      requireEndpoint(d, "PUT", "/v3/subscriptions/:id/cancel");
      const read = decision({ ...request, operation: "getSubscription" });
      const s = await readSubscription(request, b, read);
      if (!s || !["active", "cancelled"].includes(s.status)) return result(request, "mismatch");
      const ids = { subscription: s.id, customer: s.customer.id, plan: s.plan };
      if (s.status === "cancelled") return result(request, "verified_success", ids, "api_read", request.amount);
      // Cancel only the verified individual subscription, never the shared payment plan.
      const { data } = await http(d, "PUT", "/v3/subscriptions/" + pathId(s.id) + "/cancel", schemas.cancellation);
      if (!matchesPlanScope(request, data) || data.id !== s.id || data.plan !== s.plan || data.customer.id !== s.customer.id ||
          data.customer.customer_email !== s.customer.customer_email || !agrees(request, data.amount, "plan")) return result(request, "mismatch", {}, "mutation_reply");
      return result(request, "pending", ids, "mutation_reply", request.amount);
    },
    async retryRefund() { return unsupported(); },
    async listBanks() { return unsupported(); },
    async extendTrial() { return unsupported(); },
    async listAdjustments() { return review(); }, // Dispute lifecycle/cursor/deadline absent in shared observation.
    async parseAndVerifyWebhook(raw: Uint8Array, headers: Headers): Promise<ProviderResult> {
      if (raw.byteLength > MAX_PROVIDER_BYTES) return invalid();
      let secret: string;
      try { secret = readWebhookSecret(); } catch { return invalid(); }
      const supplied = headers.get("verif-hash");
      if (!secret || !supplied || supplied.includes(",") || headers.has("flutterwave-signature") ||
          !timingSafeEqual(createHash("sha256").update(secret).digest(), createHash("sha256").update(supplied).digest())) return invalid();
      let decoded: string;
      try { decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw); } catch { return invalid(); }
      const data = parseProviderJson(decoded, schemas.webhook);
      if ((data.account_id !== undefined && data.account_id !== accountId) ||
          ("mode" in data && !modeMatches(data.mode))) return review();
      // V3's static header authenticates no body bytes. Parse the exact original
      // bytes and return only a lookup hint, even when the payload claims failure.
      const matches = bindings.filter(({ request: r, originalFlwRef, customerEmail, planId }) =>
        r.provider === scope.provider && r.merchantRef === scope.merchantRef &&
        r.environment === scope.environment && r.apiVersion === scope.apiVersion &&
        (data.kind === "payment" ? r.operation === "verifyPayment" &&
          r.reference === data.tx_ref && (!r.resourceId || r.resourceId === data.id) :
          data.kind === "refund" ? r.operation === "getRefund" && r.resourceId === data.id &&
          r.originalChargeId === data.charge && originalFlwRef === data.flw_ref :
          r.operation === "getSubscription" && !!r.subscriptionId && (!data.id || r.subscriptionId === data.id) &&
          customerEmail === data.customer.email && planId === data.plan.id));
      if (matches.length !== 1) {
        // A static header proves only the endpoint secret, not the payload.
        // An early event needs explicit matching account scope and a usable
        // lookup identity; an authenticated API read must establish ownership.
        if (matches.length > 1 || data.account_id !== accountId || !data.id) return review();
        if (data.kind === "payment") {
          try { validateProviderReference(data.tx_ref, "payment"); } catch { return review(); }
        }
        // Do not treat a contradictory local binding as a new orphan.
        if (bindings.some(({ request: r }) => r.provider === scope.provider && r.merchantRef === scope.merchantRef &&
            r.environment === scope.environment && (data.kind === "payment" ? r.operation === "verifyPayment" &&
              (r.reference === data.tx_ref || r.resourceId === data.id) : data.kind === "refund" ?
              r.operation === "getRefund" && r.resourceId === data.id :
              r.operation === "getSubscription" && r.subscriptionId === data.id))) return review();
        const ids: Observation["ids"] = data.kind === "payment" ? { payment: data.id, transaction: data.id, charge: data.id } :
          data.kind === "refund" ? { refund: data.id, charge: data.charge } : { subscription: data.id };
        const now = Date.now();
        return { observations: [{ ...scope, reference: data.kind === "payment" ? data.tx_ref : data.id,
          schemaVersion: 1, source: "verified_webhook", observedAt: now, effectiveAt: now, resource: data.kind,
          ids, outcome: "pending", nextAction: "verify", reason: "processing", webhookVersion: "v3" }],
          webhookIntake: { kind: "lookup" } };
      }
      const r = matches[0]!.request;
      if (("currency" in data && data.currency && data.currency !== r.amount.currency) ||
          (data.amount && !agrees(r, data.amount, data.kind === "refund" ? "refund" : "checkout"))) return review();
      const ids = data.kind === "payment" ? { payment: data.id, transaction: data.id, charge: data.id } :
        data.kind === "refund" ? { refund: data.id, charge: data.charge } :
          { subscription: r.subscriptionId! };
      return result(r, "pending", ids, "verified_webhook");
    },
  });
}
