import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import { RooqxError } from "../../../foundation/errors";
import { correlateObservation, failedRenewal, parseProviderJson, unknownStatusDigest } from "../contract";
import type { Capability, Observation, ProviderAdapter, ProviderRequest, ProviderResult, ProviderScope, PaystackSigningPolicy, RequestFor, ProviderOperation } from "../contract";
import { createProviderHttpClient, ProviderTransportError } from "../http-client";
import type { HttpCredential } from "../http-client";
import { routeProvider } from "../router";
import type { RouteDecision } from "../router";
import { decodeProviderAmount, encodeProviderAmount } from "../money";
import { API_VERSION, WEBHOOK_VERSION, LEGACY_WEBHOOK_VERSION, admittedCapability } from "./manifest";
import { verifyPaystackSignature } from "./signature";
import type { SigningKey } from "./signature";
import * as schemas from "./schemas";

/** Trusted account evidence supplied by the credential owner, never inferred from a key.
 * The resolver must check current revocation, version and verified merchant binding on every call.
 */
export interface PaystackAccount {
  readonly credential: HttpCredential;
  readonly integrationId: string;
  /** Metadata from the existing verified credential record, not user-entered flags. */
  readonly verification: { readonly method: "provider_api_read" | "operator_attested_binding"; readonly evidenceRef: string; readonly verifiedAtMs: number; readonly credentialVersion: number };
  readonly capabilities: readonly Capability[];
  readonly startsEnabled: boolean;
}

/** Trusted, persisted operation context, not customer input. Secrets are transient.
 * Deadline includes all reads and sends; the caller reserves time for durable commit.
 */
export interface PaystackOperationContext {
  readonly deadlineMs: number;
  readonly signal?: AbortSignal;
  readonly email?: string;
  readonly callbackUrl?: string;
  readonly planName?: string;
  readonly interval?: z.infer<typeof schemas.interval>;
  readonly planCode?: string;
  readonly customerCode?: string;
  /** Existing linked customer for one-time payment verification; not a subscription context. */
  readonly paymentCustomerCode?: string;
  readonly refundNeedsAttention?: boolean;
  readonly page?: number;
  /** Scoped secret for a non-reversible digest of transient cancellation/bank data. */
  readonly sensitiveDigestKey?: Uint8Array;
  readonly bank?: { readonly accountNumber: string; readonly bankId: string; readonly currency: string };
}

/** A committed coordinator decision for the exact persisted digest, not a reusable permit.
 * "recover" means an earlier send may have happened; "denied" conveys no read/write grant.
 */
export type PaystackDispatchDecision =
  | { readonly decision: "dispatch" | "recover"; readonly requestDigest: string }
  | { readonly decision: "denied" };

/** Server-side wiring. Account resolution must be backed by independently verified provider
 * evidence or audited operator approval; no reliable general identity/capability endpoint is assumed.
 */
export interface PaystackOptions {
  readonly scope: ProviderScope;
  readonly capabilities: readonly Capability[];
  readonly resolveAccount: () => PaystackAccount;
  /** Resolve trusted persisted terms; this read alone never authorizes a send. */
  readonly operationContext: (request: ProviderRequest) => PaystackOperationContext;
  /** Atomically consume a fresh durable authorization for this exact scoped operation and digest.
   * Commit the possible-dispatch record before returning "dispatch". Never grant it again, even
   * after lease expiry, worker restart, empty lookup or lost reply. Return "recover" for the exact
   * already-consumed operation on the original integration and "denied" for unapproved or
   * conflicting terms (including changed account binding). Honor the
   * deadline/signal and release database locks before returning; no provider I/O in this callback.
   */
  readonly consumeDispatch: (request: ProviderRequest, budget: {
    readonly integrationId: string; readonly credentialVersion: number;
    readonly deadlineMs: number; readonly signal?: AbortSignal;
  }) => Promise<PaystackDispatchDecision>;
  readonly resolveSigning: () => { readonly scope: ProviderScope; readonly integrationId: string; readonly policy: PaystackSigningPolicy; readonly keys: readonly SigningKey[]; readonly legacySecret?: string };
}

const unsupported = () => new RooqxError("UNSUPPORTED_CAPABILITY");
const invalid = () => new RooqxError("VALIDATION_ERROR");

/** No POST may follow this decision. Only a proven consumed operation permits automatic lookup. */
class DispatchRequiresRecovery extends RooqxError<"OUTCOME_UNKNOWN"> {
  constructor(readonly lookupAllowed: boolean) { super("OUTCOME_UNKNOWN"); }
}
const sameScope = (a: ProviderScope, b: ProviderScope) => a.provider === b.provider && a.merchantRef === b.merchantRef &&
  a.environment === b.environment && a.apiVersion === b.apiVersion;
const capKey = (c: Capability) => JSON.stringify([c.operation, c.region, c.method, c.currency, String(c.minMinor), String(c.maxMinor), c.apiVersion, c.endpoints]);
/** Provider lifecycle signals are intentionally distinct from financial settlement facts.
 * Consumers must reconcile them against persisted subscription or payment identity.
 */
export type PaystackLifecycle =
  | { readonly kind: "subscription"; readonly state: "active" | "attention" | "future_nonrenewal" | "disabled" | "deferred_or_created" | "disable_requested"; readonly subscriptionId: string; readonly nextPaymentAt?: number }
  | { readonly kind: "refund"; readonly state: "needs_attention" | "observed"; readonly refundId: string }
  | { readonly kind: "payment_reversal"; readonly transactionId: string }
  | { readonly kind: "dispute"; readonly state: "created" | "reminder" | "resolved"; readonly disputeId: string };

/** Adapter-only lifecycle evidence until the cross-rail contract carries these distinctions. */
export interface PaystackResult extends ProviderResult {
  readonly lifecycle?: PaystackLifecycle;
  readonly banks?: readonly { readonly id: string; readonly name: string }[];
}

/** The Paystack adapter adds lifecycle observations without granting settlement authority. */
export interface PaystackAdapter extends ProviderAdapter {
  verifyPayment(request: RequestFor<"verifyPayment">): Promise<PaystackResult>;
  listBanks(request: RequestFor<"listBanks">): Promise<PaystackResult>;
  listAdjustments(request: RequestFor<"listAdjustments">): Promise<PaystackResult>;
  getSubscription(request: RequestFor<"getSubscription">): Promise<PaystackResult>;
  cancelSubscription(request: RequestFor<"cancelSubscription">): Promise<PaystackResult>;
  parseAndVerifyWebhook(raw: Uint8Array, headers: Headers): Promise<PaystackResult>;
}
const states = {
  verified_success: ["none", "confirmed"], pending: ["verify", "processing"], action_required: ["customer_action", "customer_action"],
  rejected: ["none", "declined"], unknown: ["review", "unknown_status"], mismatch: ["review", "scope_mismatch"]
} as const;

function observation(request: ProviderScope & { reference: string }, resource: Observation["resource"], source: Observation["source"],
  outcome: Observation["outcome"], ids: Observation["ids"] = {}, extra: Partial<Observation> = {}): Observation {
  const time = Date.now();
  return { schemaVersion: 1, provider: request.provider, merchantRef: request.merchantRef, environment: request.environment,
    apiVersion: request.apiVersion, reference: request.reference, resource, source, observedAt: time, effectiveAt: time,
    outcome, nextAction: states[outcome][0], reason: states[outcome][1], ids, ...extra };
}
function result(evidence: Observation): ProviderResult {
  return { observations: [evidence], ...(evidence.nextAction === "review" ? { reviewRequired: true as const } : {}) };
}
function uncertain(request: ProviderRequest, resource: Observation["resource"], source: Observation["source"]): ProviderResult {
  return result(observation(request, resource, source, "unknown"));
}
function mismatch(request: ProviderRequest, resource: Observation["resource"], source: Observation["source"], reason: Observation["reason"] = "scope_mismatch"): ProviderResult {
  return result(observation(request, resource, source, "mismatch", {}, { reason }));
}

/** Digest exact method/path/body plus scoped identity; the coordinator persists it before a send. */
export function paystackRequestDigest(request: ProviderRequest, method: string, path: string, body: string, sensitiveDigestKey?: Uint8Array): string {
  // A bare hash would allow someone with the digest to guess low-entropy bank details.
  const sensitive = request.operation === "retryRefund" || request.operation === "cancelSubscription";
  if (sensitive && (!sensitiveDigestKey || sensitiveDigestKey.byteLength < 32)) throw invalid();
  const digest = sensitive ? createHmac("sha256", sensitiveDigestKey!) : createHash("sha256");
  return digest.update(JSON.stringify([request.provider, request.merchantRef, request.environment,
    request.apiVersion, request.operation, request.reference, request.operationId, request.region, request.method,
    request.amount.currency, request.amount.amountMinor.toString(), request.plan?.revision,
    request.originalChargeId, request.subscriptionId, request.resourceId, method, path, body])).digest("hex");
}

/** Construct a scoped Paystack adapter. Unknown discovery, revoked credentials and unapproved
 * capabilities fail closed. No method writes business state or automatically retries mutations.
 */
export function paystack(options?: PaystackOptions): PaystackAdapter {
  if (!options || options.scope.provider !== "paystack" || options.scope.apiVersion !== API_VERSION ||
    !/^[A-Za-z0-9][A-Za-z0-9_:.-]{0,127}$/.test(options.scope.merchantRef) || !["test", "live"].includes(options.scope.environment)) throw unsupported();
  const wiring = options;
  const scope = Object.freeze({ ...options.scope });
  const capabilities = Object.freeze(options.capabilities.filter(admittedCapability).map(c => Object.freeze({
    ...c, endpoints: Object.freeze(c.endpoints.map(e => Object.freeze({ ...e })))
  })));
  const send = createProviderHttpClient();
  // The bounded local history stops same-instance replays even if a caller caches a grant.
  // Eviction is safe only because the coordinator must durably consume before every new send.
  const recentDispatches = new Map<string, string>();
  const inFlight = new Map<string, string>();
  const rememberDispatch = (key: string, binding: string) => {
    recentDispatches.set(key, binding);
    if (recentDispatches.size > 1024) recentDispatches.delete(recentDispatches.keys().next().value!);
  };
  const validSecret = (secret: string) => new RegExp("^(?:sk|rk)_" + scope.environment + "_[A-Za-z0-9_-]+$").test(secret);
  // Resolve secrets only at the transport boundary; sanitize even a resolver failure.
  const activeCredential = (a: PaystackAccount): HttpCredential => ({
    scope, readSecret() {
      try {
        if (!sameScope(a.credential.scope, scope)) throw unsupported();
        const secret = a.credential.readSecret();
        if (!validSecret(secret)) throw unsupported();
        return secret;
      } catch { throw unsupported(); }
    }
  });
  const account = (): PaystackAccount => {
    try {
      const a = options.resolveAccount();
      const proof = a.verification;
      if (!sameScope(a.credential.scope, scope) || !/^[1-9][0-9]{0,127}$/.test(a.integrationId) ||
        !proof || !["provider_api_read", "operator_attested_binding"].includes(proof.method) ||
        !schemas.code.safeParse(proof.evidenceRef).success || !Number.isSafeInteger(proof.verifiedAtMs) ||
        proof.verifiedAtMs <= 0 || proof.verifiedAtMs > Date.now() || !Number.isSafeInteger(proof.credentialVersion) ||
        proof.credentialVersion < 1 || typeof a.startsEnabled !== "boolean") throw unsupported();
      return a;
    } catch { throw unsupported(); }
  };
  const route = (request: ProviderRequest, operation: ProviderOperation, a: PaystackAccount): RouteDecision => {
    if (!sameScope(scope, request) || request.operation !== operation || request.nativeTrial || request.providerRequestKey !== undefined) throw unsupported();
    if (["initializeCheckout", "createRefund", "syncPlan"].includes(operation) && request.resourceId !== undefined) throw unsupported();
    if (["initializeCheckout", "createRefund", "retryRefund", "syncPlan", "cancelSubscription"].includes(operation) &&
      (!schemas.code.safeParse(request.operationId).success || !/^[a-f0-9]{64}$/.test(request.requestDigest ?? ""))) throw invalid();
    if (["createRefund", "getRefund", "retryRefund", "listAdjustments"].includes(operation) &&
      !/^[1-9][0-9]{0,127}$/.test(request.originalChargeId ?? "")) throw invalid();
    if (["verifyPayment", "getRefund", "retryRefund", "createRefund", "listAdjustments"].includes(operation) &&
      request.resourceId !== undefined && !/^[1-9][0-9]{0,127}$/.test(request.resourceId)) throw invalid();
    const keys = new Set(a.capabilities.filter(admittedCapability).map(capKey));
    return routeProvider([{ scope, startsEnabled: a.startsEnabled, capabilities: capabilities.filter(c => keys.has(capKey(c))) }],
      { byCurrency: {} }, { ...request, override: "paystack" });
  };
  function context(request: ProviderRequest): PaystackOperationContext {
    try {
      const c = wiring.operationContext(request);
      if (!Number.isSafeInteger(c.deadlineMs)) throw invalid();
      return Object.freeze({ ...c, ...(c.bank ? { bank: Object.freeze({ ...c.bank }) } : {}),
        ...(c.sensitiveDigestKey ? { sensitiveDigestKey: Uint8Array.from(c.sensitiveDigestKey) } : {}) });
    } catch { throw invalid(); }
  }
  async function http<T>(decision: RouteDecision, a: PaystackAccount, ctx: PaystackOperationContext, path: string, schema: z.ZodType<T>, body?: string): Promise<T> {
    const method = body === undefined ? "GET" : "POST";
    const r = decision.request;
    // A write is authorized only for the persisted exact wire request, not a new set of terms.
    if (body !== undefined && (!r.operationId || r.requestDigest !== paystackRequestDigest(r, method, path, body, ctx.sensitiveDigestKey))) throw invalid();
    const activeAccount = () => {
      const active = account();
      if (active.integrationId !== a.integrationId || active.verification.credentialVersion !== a.verification.credentialVersion) throw unsupported();
      route(r, r.operation, active);
      return active;
    };
    const deliver = (active: PaystackAccount) => send({ decision, credential: activeCredential(active), method, path, schema, deadlineMs: ctx.deadlineMs,
      ...(ctx.signal ? { signal: ctx.signal } : {}), ...(body === undefined ? {} : { body }) });
    const active = activeAccount();
    if (body === undefined) return deliver(active);
    if (typeof wiring.consumeDispatch !== "function") throw unsupported();
    const digest = r.requestDigest!;
    const binding = JSON.stringify([active.integrationId, digest]);
    // Creation references are unique on this rail, independent of a caller's operation ID.
    // Other mutations use their persisted command ID (a separate authorized retry is possible).
    const key = JSON.stringify([r.operation, ["createRefund", "initializeCheckout"].includes(r.operation) ? r.reference.toLowerCase() : r.operationId]);
    const consumed = recentDispatches.get(key);
    if (consumed !== undefined) {
      if (consumed !== binding) throw new RooqxError("IDEMPOTENCY_CONFLICT");
      throw new DispatchRequiresRecovery(true);
    }
    const running = inFlight.get(key);
    if (running !== undefined) {
      if (running !== binding) throw new RooqxError("IDEMPOTENCY_CONFLICT");
      throw new DispatchRequiresRecovery(false);
    }
    if (ctx.signal?.aborted || Date.now() >= ctx.deadlineMs) throw new DispatchRequiresRecovery(false);
    // Mark before awaiting the coordinator so concurrent calls cannot race two authorizations.
    inFlight.set(key, binding);
    try {
      let grant: PaystackDispatchDecision;
      try {
        grant = await wiring.consumeDispatch(r, { integrationId: active.integrationId, credentialVersion: active.verification.credentialVersion,
          deadlineMs: ctx.deadlineMs, ...(ctx.signal ? { signal: ctx.signal } : {}) });
      } catch {
        // The authorization commit itself may have been lost; never assume permission to resend.
        throw new DispatchRequiresRecovery(false);
      }
      if (grant?.decision === "denied") throw unsupported();
      if (!grant || (grant.decision !== "dispatch" && grant.decision !== "recover") || grant.requestDigest !== digest)
        throw new DispatchRequiresRecovery(false);
      // Record the consumed decision before any await/send. A timeout or validation failure
      // after consumption cannot restore authorization, and recovery never sends another POST.
      rememberDispatch(key, binding);
      if (grant.decision === "recover") throw new DispatchRequiresRecovery(true);
      if (ctx.signal?.aborted || Date.now() >= ctx.deadlineMs) throw new DispatchRequiresRecovery(true);
      // Credential revocation, version or capability changes while the claim awaited still win.
      return await deliver(activeAccount());
    } finally {
      inFlight.delete(key);
    }
  }
  function setup<T extends ProviderOperation>(request: RequestFor<T>, operation: T) {
    const a = account();
    const d = route(request, operation, a);
    const r = d.request;
    return { a, d, r, ctx: context(r) };
  }
  function amountMatches(r: ProviderRequest, wire: string, currency: string, endpoint: "checkout" | "refund" | "plan"): boolean {
    if (r.amount.currency !== currency) return false;
    try { return decodeProviderAmount("paystack", endpoint, r.amount.currency, wire).amountMinor === r.amount.amountMinor; }
    catch { return false; }
  }
  function refundEvidence(r: ProviderRequest, a: PaystackAccount, data: z.infer<typeof schemas.refund>, source: Observation["source"]): ProviderResult {
    const charge = typeof data.transaction === "string" ? data.transaction : data.transaction.id;
    if (data.dispute != null || data.integration !== a.integrationId || data.domain !== scope.environment || data.reference !== r.reference ||
      !r.originalChargeId || charge !== r.originalChargeId || (r.resourceId && r.resourceId !== data.id) ||
      (typeof data.transaction !== "string" && (data.transaction.domain !== scope.environment || data.transaction.currency !== r.amount.currency)))
      return mismatch(r, "refund", source);
    if (!amountMatches(r, data.amount, data.currency, "refund")) return mismatch(r, "refund", source, "amount_mismatch");
    const outcome = data.status === "processed" && source === "api_read" ? "verified_success" :
      data.status === "failed" && source === "api_read" ? "rejected" :
      data.status === "needs-attention" ? "action_required" :
      ["pending", "processing", "processed"].includes(data.status) ? "pending" : "unknown";
    return result(correlateObservation(observation(r, "refund", source, outcome, { refund: data.id, charge },
      { amount: r.amount, ...(outcome === "unknown" ? { unknownStatusDigest: unknownStatusDigest(data.status) } : {}) }), r));
  }
  async function refundLookup(r: ProviderRequest, a: PaystackAccount, ctx: PaystackOperationContext): Promise<ProviderResult> {
    const request = { ...r, operation: "getRefund" as const };
    try {
      const d = route(request, "getRefund", a);
      const response = await http(d, a, ctx, "/refund?reference=" + encodeURIComponent(r.reference), schemas.refundList);
      if (response.data.length !== 1 || response.meta.total !== "1" || response.meta.pageCount !== "1" || response.meta.page !== "1")
        return uncertain(r, "refund", "api_read");
      return refundEvidence(request, a, response.data[0]!, "api_read");
    } catch (error) {
      if(error instanceof ProviderTransportError && error.category==="ProviderRateLimitError") throw error;
      return uncertain(r, "refund", "api_read");
    }
  }

  async function subscriptionRead(r: ProviderRequest, a: PaystackAccount, ctx: PaystackOperationContext) {
    if (!schemas.subscriptionCode.safeParse(r.subscriptionId).success ||
      !schemas.customerCode.safeParse(ctx.customerCode).success || !schemas.planCode.safeParse(ctx.planCode).success) throw invalid();
    const d = route({ ...r, operation: "getSubscription" }, "getSubscription", a);
    const data = await http(d, a, ctx, "/subscription/" + r.subscriptionId, schemas.subscriptionReply);
    if (data.subscription_code !== r.subscriptionId || data.integration !== a.integrationId || data.domain !== scope.environment ||
      data.customer.integration !== a.integrationId || data.customer.domain !== scope.environment || data.customer.customer_code !== ctx.customerCode ||
      data.plan.domain !== scope.environment || (data.plan.integration !== undefined && data.plan.integration !== a.integrationId) ||
      data.plan.plan_code !== ctx.planCode || !amountMatches(r, data.amount, data.plan.currency, "plan") ||
      !amountMatches(r, data.plan.amount, data.plan.currency, "plan")) throw invalid();
    return data;
  }

  const adapter: PaystackAdapter = {
    scope, capabilities,
    async verifyCredentials() {
      // This consumes previously verified account evidence; it is not provider discovery.
      const a = account();
      try {
        const secret = a.credential.readSecret();
        if (!validSecret(secret) ||
          !a.capabilities.some(c => admittedCapability(c) && capabilities.some(approved => capKey(approved) === capKey(c)))) throw unsupported();
      } catch { throw unsupported(); }
      return scope;
    },
    async initializeCheckout(request) {
      const { r, a, d, ctx } = setup(request, "initializeCheckout");
      // Paystack overrides amount when a plan is supplied. A fresh plan read is not admitted
      // by this shared contract, so plan checkout remains disabled until the owner adds it.
      if (r.plan || r.method === "direct_debit") throw unsupported();
      if (!z.string().email().max(254).safeParse(ctx.email).success) throw invalid();
      if (ctx.callbackUrl !== undefined) throw unsupported(); // Host callback allowlist wiring is not owned here.
      const body = JSON.stringify({ email: ctx.email, amount: encodeProviderAmount("paystack", "checkout", r.amount),
        currency: r.amount.currency, reference: r.reference, channels: [r.method] });
      try {
        const data = await http(d, a, ctx, "/transaction/initialize", schemas.initialized, body);
        const url = new URL(data.authorization_url);
        if (data.reference !== r.reference || url.origin !== "https://checkout.paystack.com" || url.username || url.password ||
          url.search || url.hash || url.pathname !== "/" + data.access_code) return mismatch(r, "payment", "mutation_reply");
        return { ...result(observation(r, "payment", "mutation_reply", "pending")), hostedUrl: url.href };
      } catch (e) {
        if (e instanceof DispatchRequiresRecovery) return uncertain(r, "payment", "mutation_reply");
        if (e instanceof RooqxError && (!(e instanceof ProviderTransportError) || !e.possiblyDispatched)) throw e;
        return uncertain(r, "payment", "mutation_reply");
      }
    },
    async verifyPayment(request) {
      const { r, a, d, ctx } = setup(request, "verifyPayment");
      try {
        const data = await http(d, a, ctx, "/transaction/verify/" + r.reference, schemas.payment);
        if (data.reference !== r.reference || data.domain !== scope.environment ||
          (data.integration !== undefined && data.integration !== a.integrationId) ||
          data.channel !== r.method || (r.resourceId && r.resourceId !== data.id) ||
          (ctx.paymentCustomerCode !== undefined && (!schemas.customerCode.safeParse(ctx.paymentCustomerCode).success ||
            data.customer?.customer_code !== ctx.paymentCustomerCode))) return mismatch(r, "payment", "api_read");
        if (!amountMatches(r, data.amount, data.currency, "checkout")) return mismatch(r, "payment", "api_read", "amount_mismatch");
        const outcome = data.status === "success" && data.paid_at ? "verified_success" :
          data.status === "failed" ? "rejected" : data.status === "ongoing" ? "action_required" :
          ["pending", "processing", "queued", "abandoned"].includes(data.status) ? "pending" : "unknown";
        const paidAt = data.paid_at ? Date.parse(data.paid_at) : undefined;
        if (paidAt !== undefined && (paidAt <= 0 || paidAt > Date.now() + 300_000)) return mismatch(r, "payment", "api_read", "incompatible_schema");
        const evidence = result(correlateObservation(observation(r, "payment", "api_read", outcome, { payment: data.id, transaction: data.id, charge: data.id,
          ...(ctx.paymentCustomerCode ? {customer:ctx.paymentCustomerCode} : {}) },
          { amount: r.amount, ...(paidAt !== undefined ? { effectiveAt: paidAt } : {}),
            ...(outcome === "unknown" ? { unknownStatusDigest: unknownStatusDigest(data.status) } : {}) }), r));
        // A reversal can be a chargeback or a refund; never fabricate an individual refund.
        return data.status === "reversed" && evidence.observations[0]?.outcome !== "mismatch"
          ? { ...evidence, lifecycle: { kind: "payment_reversal", transactionId: data.id } } : evidence;
      } catch (error) {
      if(error instanceof ProviderTransportError && error.category==="ProviderRateLimitError") throw error;
      return uncertain(r, "payment", "api_read");
    }
    },
    async createRefund(request) {
      const { r, a, d, ctx } = setup(request, "createRefund");
      if (!/^[1-9][0-9]{0,127}$/.test(r.originalChargeId ?? "")) throw invalid();
      const body = JSON.stringify({ transaction: r.originalChargeId, amount: Number(encodeProviderAmount("paystack", "refund", r.amount)),
        currency: r.amount.currency, reference: r.reference });
      try {
        const data = await http(d, a, ctx, "/refund", schemas.refundReply, body);
        return refundEvidence(r, a, data, "mutation_reply");
      } catch (e) {
        // Transport currently hides HTTP status. A 409 or any possibly dispatched failure
        // is safe to investigate by reference, never safe to send again.
        if (e instanceof DispatchRequiresRecovery) return e.lookupAllowed ? refundLookup(r, a, ctx) : uncertain(r, "refund", "mutation_reply");
        if (e instanceof ProviderTransportError && e.possiblyDispatched) return refundLookup(r, a, ctx);
        throw e;
      }
    },
    async getRefund(request) {
      const { r, a, ctx } = setup(request, "getRefund");
      if (!r.originalChargeId) throw invalid();
      return refundLookup(r, a, ctx);
    },
    async retryRefund(request) {
      const { r, a, d, ctx } = setup(request, "retryRefund");
      if (!r.resourceId || !/^[1-9][0-9]{0,127}$/.test(r.resourceId) || !r.originalChargeId ||
        !ctx.refundNeedsAttention || !ctx.bank || ctx.bank.currency !== r.amount.currency ||
        !/^[0-9]{10}$/.test(ctx.bank.accountNumber) || !/^[1-9][0-9]{0,127}$/.test(ctx.bank.bankId)) throw invalid();
      const path = "/refund/retry_with_customer_details/" + r.resourceId;
      const body = JSON.stringify({ refund_account_details: { currency: ctx.bank.currency, account_number: ctx.bank.accountNumber, bank_id: ctx.bank.bankId } });
      if (r.requestDigest !== paystackRequestDigest(r, "POST", path, body, ctx.sensitiveDigestKey)) throw invalid();
      const prior = await refundLookup(r, a, ctx);
      if (prior.observations[0]?.outcome !== "action_required" || prior.observations[0].ids.refund !== r.resourceId) return prior;
      try {
        await http(d, a, ctx, path, schemas.accepted, body);
      } catch (e) {
        if (e instanceof DispatchRequiresRecovery) return e.lookupAllowed ? refundLookup(r, a, ctx) : uncertain(r, "refund", "mutation_reply");
        if (!(e instanceof ProviderTransportError) || !e.possiblyDispatched) throw e;
      }
      return refundLookup(r, a, ctx);
    },
    async syncPlan(request) {
      const { r, a, d, ctx } = setup(request, "syncPlan");
      if (!r.plan || r.resourceId || !ctx.planName || ctx.planName.length > 128 || !schemas.interval.safeParse(ctx.interval).success) throw invalid();
      const body = JSON.stringify({ name: ctx.planName, interval: ctx.interval, amount: Number(encodeProviderAmount("paystack", "plan", r.amount)), currency: r.amount.currency });
      try {
        const data = await http(d, a, ctx, "/plan", schemas.planReply, body);
        if (data.domain !== scope.environment || data.integration !== a.integrationId || data.interval !== ctx.interval || data.name !== ctx.planName) return mismatch(r, "plan", "mutation_reply");
        if (!amountMatches(r, data.amount, data.currency, "plan")) return mismatch(r, "plan", "mutation_reply", "amount_mismatch");
        return result(correlateObservation(observation(r, "plan", "mutation_reply", "verified_success", { plan: data.plan_code }, { amount: r.amount }), r));
      } catch (e) {
        if (e instanceof DispatchRequiresRecovery || (e instanceof ProviderTransportError && e.possiblyDispatched)) return uncertain(r, "plan", "mutation_reply");
        throw e;
      }
    },
    async getSubscription(request) {
      const { r, a, ctx } = setup(request, "getSubscription");
      try {
        const data = await subscriptionRead(r, a, ctx);
        // Lifecycle evidence alone does not establish paid coverage or a trial.
        const deferred = data.start !== undefined && Number(data.start) * 1000 > Date.now();
        const state = data.status === "active" ? (deferred ? "deferred_or_created" : "active") : data.status === "attention" ? "attention" :
          data.status === "non-renewing" ? "future_nonrenewal" :
          ["complete", "completed", "cancelled"].includes(data.status) ? "disabled" : undefined;
        const evidence = result(correlateObservation(observation(r, "subscription", "api_read", state ? "pending" : "unknown",
          { subscription: data.subscription_code, plan: data.plan.plan_code, customer: data.customer.customer_code },
          { ...(state ? {} : { unknownStatusDigest: unknownStatusDigest(data.status) }) }), r));
        return state && evidence.observations[0]?.outcome !== "mismatch"
          ? { ...evidence, lifecycle: { kind: "subscription", state, subscriptionId: data.subscription_code,
            ...(data.next_payment_date ? { nextPaymentAt: Date.parse(data.next_payment_date) } : {}) } } : evidence;
      } catch { return uncertain(r, "subscription", "api_read"); }
    },
    async cancelSubscription(request) {
      const { r, a, d, ctx } = setup(request, "cancelSubscription");
      const data = await subscriptionRead(r, a, ctx);
      if (data.status !== "active" || !data.email_token) return uncertain(r, "subscription", "api_read");
      const body = JSON.stringify({ code: data.subscription_code, token: data.email_token });
      try { await http(d, a, ctx, "/subscription/disable", schemas.accepted, body); }
      catch (e) {
        if (e instanceof DispatchRequiresRecovery) return uncertain(r, "subscription", "mutation_reply");
        if (!(e instanceof ProviderTransportError) || !e.possiblyDispatched) throw e;
      }
      // An acknowledgement is not final disablement. Read later without resending.
      return { ...result(observation(r, "subscription", "mutation_reply", "pending", { subscription: data.subscription_code })),
        lifecycle: { kind: "subscription", state: "disable_requested", subscriptionId: data.subscription_code } };
    },
    async listBanks(request) {
      const { r, a, d, ctx } = setup(request, "listBanks");
      if (r.region !== "NG" || r.amount.currency !== "NGN") throw unsupported();
      const page = ctx.page ?? 1;
      if (!Number.isSafeInteger(page) || page < 1 || page > 1000) throw invalid();
      const rows = await http(d, a, ctx, "/bank?country=nigeria&currency=NGN&perPage=100&page=" + page, schemas.banks);
      if (new Set(rows.map(row => row.id)).size !== rows.length) return { observations: [], reviewRequired: true };
      return { observations: [], banks: rows.filter(row => row.active && !row.is_deleted).map(row => ({ id: row.id, name: row.name })),
        ...(rows.length === 100 ? (page < 1000 ? { cursor: String(page + 1) } : { reviewRequired: true }) : {}) };
    },
    async listAdjustments(request) {
      const { r, a, d, ctx } = setup(request, "listAdjustments");
      if (!/^[1-9][0-9]{0,127}$/.test(r.originalChargeId ?? "")) throw invalid();
      const page = ctx.page ?? 1;
      if (!Number.isSafeInteger(page) || page < 1 || page > 1000) throw invalid();
      try {
        const listing = await http(d, a, ctx, "/dispute?transaction=" + r.originalChargeId + "&perPage=100&page=" + page, schemas.disputes);
        const pages = Number(listing.meta.pageCount);
        if (listing.meta.page !== String(page) || !Number.isSafeInteger(pages) || pages < 0 || pages > 1000 ||
          new Set(listing.data.map(row => row.id)).size !== listing.data.length ||
          listing.data.some(row => row.domain !== scope.environment || row.transaction.domain !== scope.environment ||
            (row.integration !== undefined && row.integration !== a.integrationId) || row.transaction.id !== r.originalChargeId ||
            row.transaction.reference !== r.reference || (r.resourceId && row.id !== r.resourceId) ||
            !amountMatches(r, row.transaction.amount, row.transaction.currency, "checkout"))) return mismatch(r, "adjustment", "api_read");
        // Dispute status is evidence of an adjustment case, not proof of funds returned.
        return { observations: listing.data.map(row => observation(r, "adjustment", "api_read", "unknown",
          { adjustment: row.id, charge: row.transaction.id }, { unknownStatusDigest: unknownStatusDigest(row.status) })),
          ...(page < pages ? { cursor: String(page + 1) } : {}), ...(listing.data.length ? { reviewRequired: true as const } : {}) };
      } catch { return uncertain(r, "adjustment", "api_read"); }
    },
    async extendTrial() { throw unsupported(); },
    async parseAndVerifyWebhook(raw, headers) {
      let signing: ReturnType<PaystackOptions["resolveSigning"]>;
      try { signing = wiring.resolveSigning(); } catch { throw unsupported(); }
      if (!sameScope(signing.scope, scope) || !/^[1-9][0-9]{0,127}$/.test(signing.integrationId)) throw unsupported();
      const scheme = verifyPaystackSignature(raw, headers, Date.now(), signing.policy, signing.keys, signing.legacySecret?.startsWith("sk_" + scope.environment + "_") ? signing.legacySecret : undefined);
      let event: z.infer<typeof schemas.webhook>;
      try { event = parseProviderJson(new TextDecoder("utf-8", { fatal: true }).decode(raw), schemas.webhook); }
      catch { return { observations: [], reviewRequired: true }; }
      return webhookEvidence(scope, signing.integrationId, event, scheme === "current" ? WEBHOOK_VERSION : LEGACY_WEBHOOK_VERSION);
    }
  };
  return Object.freeze(adapter);
}

function webhookEvidence(scope: ProviderScope, integrationId: string, event: z.infer<typeof schemas.webhook>, version: string): PaystackResult {
  // Authenticated bytes authorize a lookup, not settlement; preserve separate invoice,
  // charge, refund and dispute IDs. Resource ownership is rechecked by the API read.
  const instant = z.string().datetime({ offset: true });
  const base = z.object({ domain: schemas.domain, integration: schemas.integration.optional(), id: schemas.integration.optional(), reference: schemas.code.optional(),
    subscription_code: schemas.subscriptionCode.optional(), invoice_code: schemas.invoiceCode.optional(),
    period_start: instant.nullish(), period_end: instant.nullish(), created_at: instant.nullish(), next_payment_date: instant.nullish(),
    subscription: z.object({ subscription_code: schemas.subscriptionCode }).optional(),
    transaction: z.union([schemas.integration, z.object({ id: schemas.integration.optional(), reference: schemas.code.optional() })]).nullish() });
  // IDs can be numeric on the wire and must remain exact.
  const parsed = base.safeParse(event.data);
  if (!parsed.success || parsed.data.domain !== scope.environment || (parsed.data.integration !== undefined && parsed.data.integration !== integrationId)) return { observations: [], reviewRequired: true };
  const data = parsed.data;
  if (data.subscription_code && data.subscription && data.subscription_code !== data.subscription.subscription_code) return { observations: [], reviewRequired: true };
  const subscription = data.subscription_code ?? data.subscription?.subscription_code;
  const transaction = typeof data.transaction === "string" ? { id: data.transaction } : data.transaction;
  const ref = data.reference ?? transaction?.reference ?? data.invoice_code ?? subscription;
  const start = data.period_start ? Date.parse(data.period_start) : undefined;
  const end = data.period_end ? Date.parse(data.period_end) : undefined;
  if ((start !== undefined || end !== undefined) && (start === undefined || end === undefined || start < 0 || end <= start))
    return { observations: [], reviewRequired: true };
  const effectiveAt = data.created_at ? Date.parse(data.created_at) : undefined;
  if (effectiveAt !== undefined && (effectiveAt < 0 || effectiveAt > Date.now() + 300_000)) return { observations: [], reviewRequired: true };
  const handled = ["charge.success", "refund.pending", "refund.processing", "refund.needs-attention", "refund.failed", "refund.processed",
    "charge.dispute.create", "charge.dispute.remind", "charge.dispute.resolve", "invoice.payment_failed", "subscription.create",
    "subscription.not_renew", "subscription.disable", "invoice.create", "invoice.update"];
  if (!handled.includes(event.event) && data.id && /^[a-z][a-z0-9_.-]{1,127}$/.test(event.event)) {
    return { observations: [], reviewRequired: true, webhookIntake: { kind: "unsupported", scope, webhookVersion: version, effectiveAt: effectiveAt ?? Date.now() } };
  }
  if (!ref) return { observations: [], reviewRequired: true };
  const meta = { webhookVersion: version, ...(effectiveAt !== undefined ? { effectiveAt } : {}),
    ...(start !== undefined && end !== undefined ? { billingPeriod: { start, end } } : {}) };
  const identity = { ...scope, reference: ref };
  if (event.event === "charge.success" && data.id && data.reference)
    return result(observation(identity, "payment", "verified_webhook", "pending", { transaction: data.id }, meta));
  if (["refund.pending", "refund.processing", "refund.needs-attention", "refund.failed", "refund.processed"].includes(event.event) && data.id && data.reference)
    return { ...result(observation(identity, "refund", "verified_webhook", "pending",
      { refund: data.id, ...(transaction?.id ? { charge: transaction.id } : {}) }, meta)),
      lifecycle: { kind: "refund", state: event.event === "refund.needs-attention" ? "needs_attention" : "observed", refundId: data.id } };
  const disputeState = event.event === "charge.dispute.create" ? "created" :
    event.event === "charge.dispute.remind" ? "reminder" : event.event === "charge.dispute.resolve" ? "resolved" : undefined;
  if (disputeState && data.id && transaction?.id)
    return { ...result(observation(identity, "adjustment", "verified_webhook", "pending", { adjustment: data.id, charge: transaction.id }, meta)),
      lifecycle: { kind: "dispute", state: disputeState, disputeId: data.id } };
  if (subscription && event.event === "invoice.payment_failed" && data.invoice_code) {
    const evidence = observation(identity, "subscription", "verified_webhook", "rejected", { subscription, invoice: data.invoice_code, ...(transaction?.id ? { transaction: transaction.id } : {}) }, meta);
    return { observations: [evidence], billingFacts: [failedRenewal(evidence, data.invoice_code, subscription)] };
  }
  if (subscription && ["subscription.create", "subscription.not_renew", "subscription.disable", "invoice.create", "invoice.update"].includes(event.event)) {
    const state = event.event === "subscription.not_renew" ? "future_nonrenewal" :
      event.event === "subscription.disable" ? "disabled" : event.event === "subscription.create" ? "deferred_or_created" : undefined;
    const evidence = result(observation(identity, "subscription", "verified_webhook", "pending",
      { subscription, ...(data.invoice_code ? { invoice: data.invoice_code } : {}), ...(transaction?.id ? { transaction: transaction.id } : {}) }, meta));
    return state ? { ...evidence, lifecycle: { kind: "subscription", state, subscriptionId: subscription,
      ...(data.next_payment_date ? { nextPaymentAt: Date.parse(data.next_payment_date) } : {}) } } : evidence;
  }
  return { observations: [], reviewRequired: true };
}
