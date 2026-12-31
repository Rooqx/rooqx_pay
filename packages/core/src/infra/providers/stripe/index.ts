import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { RooqxError } from "../../../foundation/errors";
import { CURRENCY_EXPONENTS, createCanonicalMoney } from "../../../foundation/money";
import type { SupportedCurrency } from "../../../foundation/money";
import { correlateObservation, MAX_PROVIDER_BYTES, parseProviderJson, failedRenewal, stripeTrialFact, unknownStatusDigest } from "../contract";
import type { BillingFact, Capability, Observation, ObservationExpectation, ProviderAdapter, ProviderRequest, ProviderResult, ProviderScope, RequestFor } from "../contract";
import { createProviderHttpClient } from "../http-client";
import type { HttpCredential } from "../http-client";
import { decodeProviderAmount, encodeProviderAmount } from "../money";
import { isStripeRequestKey, routeProvider, validateProviderReference } from "../router";
import * as schemas from "./schemas";

// Verified 2026-12-21 against https://docs.stripe.com/refunds and https://docs.stripe.com/api/refunds/object
// GET /v1/refunds/:id, test US card USD. No new merchant capability or live qualification.
/** Supported v1 API snapshot; events are pinned independently to the Basil endpoint schema. */
export const STRIPE_API_VERSION = "2025-03-31.basil";
export const STRIPE_WEBHOOK_VERSION = "2025-03-31.basil";

/** Trusted coordinator terms, never supplied by a browser or derived from a webhook. */
export interface StripeTerms {
  readonly successUrl?: string;
  readonly cancelUrl?: string;
  readonly productName?: string;
  /** Previously authorized Stripe Customer ID, carried unchanged on checkout and later verification; omit only for an unbound checkout. */
  readonly customerId?: string;
  readonly priceId?: string;
  readonly priceAmount?: ProviderRequest["amount"];
  readonly priceRevision?: string;
  readonly itemId?: string;
  readonly trialEnd?: number;
  readonly priorTrialEnd?: number;
  readonly cursor?: string;
  readonly interval?: "day" | "week" | "month" | "year";
  readonly productId?: string;
}
/** A persisted, authorized request and its absolute deadline in epoch milliseconds.
 * firstDispatch must be granted atomically by the durable coordinator only once.
 */
export interface StripeAuthorization {
  readonly request: ProviderRequest;
  readonly deadlineMs: number;
  readonly signal?: AbortSignal;
  readonly firstDispatch?: boolean;
  readonly terms?: StripeTerms;
}
/** Direct-account configuration; capabilities must come from independent merchant qualification.
 * Credential and signing resolvers are separate, scoped and must enforce version revocation.
 */
export interface StripeOptions {
  readonly scope: ProviderScope;
  readonly capabilities: readonly Capability[];
  readonly credential: HttpCredential;
  readonly webhookVersion: string;
  readonly readWebhookSecret: () => string;
  /** Optional eligible retiring signing version; deadline is epoch milliseconds. */
  readonly previousWebhookSecret?: { readonly readSecret: () => string; readonly validUntil: number };
  readonly authorize: (request: ProviderRequest) => StripeAuthorization | undefined;
  readonly credentialCheck?: RequestFor<"verifyCredentials">;
  readonly startsEnabled?: boolean;
  readonly adjustmentExpectation?: (chargeId: string) => ObservationExpectation | undefined;
  readonly webhookExpectation?: (reference: string, resource: Observation["resource"]) => ObservationExpectation | undefined;
}

function invalid(): never { throw new RooqxError("VALIDATION_ERROR"); }
function unsupported(): never { throw new RooqxError("UNSUPPORTED_CAPABILITY"); }
function id(value: string | undefined, prefix: string): string {
  if (!value || !new RegExp("^" + prefix + "[A-Za-z0-9_]{1,120}$").test(value)) return invalid();
  return value;
}
function scopeEqual(a: ProviderScope, b: ProviderScope): boolean {
  return a.provider === b.provider && a.merchantRef === b.merchantRef && a.environment === b.environment && a.apiVersion === b.apiVersion;
}
/** Expanded invoice evidence must stay in the same environment as its signed delivery. */
function invoiceModeMatches(invoice: z.infer<typeof schemas.invoice>, livemode: boolean): boolean {
  return invoice.livemode === livemode &&
    !invoice.lines?.data.some(line => line.livemode !== undefined && line.livemode !== livemode) &&
    !invoice.payments?.data.some(payment => payment.livemode !== livemode);
}
function money(currency: string, digits: string, endpoint: "checkout" | "refund" | "plan" = "checkout") {
  const c = currency.toUpperCase() as SupportedCurrency;
  if (!Object.hasOwn(CURRENCY_EXPONENTS, c)) return invalid();
  return decodeProviderAmount("stripe", endpoint, c, digits);
}
function url(value: string | undefined, hosted = false): string {
  try {
    const u = new URL(value ?? "");
    if (u.protocol !== "https:" || u.username || u.password || (hosted && u.origin !== "https://checkout.stripe.com")) return invalid();
    return value!;
  } catch { return invalid(); }
}
type Wire = { method: "GET" | "POST" | "DELETE"; path: string; body?: string };
function meta(p: URLSearchParams, prefix: string, r: ProviderRequest) {
  p.set(prefix + "[reference]", r.reference);
  if (!r.operationId || !/^[A-Za-z0-9][A-Za-z0-9_:.\-]{0,127}$/.test(r.operationId)) return invalid();
  p.set(prefix + "[operation_id]", r.operationId);
  if (r.plan) { if (!/^[A-Za-z0-9][A-Za-z0-9_:.\-]{0,127}$/.test(r.plan.revision)) return invalid(); p.set(prefix + "[plan_revision]", r.plan.revision); }
}
/** Deterministically compile the exact mutation body that the coordinator must persist and hash. */
function wire(r: ProviderRequest, t: StripeTerms): Wire {
  const p = new URLSearchParams();
  switch (r.operation) {
    case "verifyCredentials": return { method: "GET", path: "/v1/account" };
    case "createRefund":
      p.set("charge", id(r.originalChargeId, "ch_"));
      p.set("amount", encodeProviderAmount("stripe", "refund", r.amount));
      meta(p, "metadata", r);
      return { method: "POST", path: "/v1/refunds", body: p.toString() };
    case "getRefund": return { method: "GET", path: "/v1/refunds/" + id(r.resourceId, "re_") };
    case "initializeCheckout": {
      p.set("mode", r.plan ? "subscription" : "payment");
      p.set("success_url", url(t.successUrl)); p.set("cancel_url", url(t.cancelUrl));
      p.set("client_reference_id", r.reference); p.set("payment_method_types[0]", "card");
      p.set("line_items[0][quantity]", "1");
      if (t.customerId !== undefined) p.set("customer", id(t.customerId, "cus_"));
      if (r.plan) {
        if (!isDeepStrictEqual(t.priceAmount, r.amount) || t.priceRevision !== r.plan.revision) return unsupported();
        p.set("line_items[0][price]", id(t.priceId, "price_"));
        if (r.nativeTrial) {
          if (!t.customerId || !Number.isSafeInteger(t.trialEnd) || t.trialEnd! % 1000 !== 0) return invalid();
          p.set("subscription_data[trial_end]", String(t.trialEnd! / 1000));
        }
      } else {
        if (r.nativeTrial || !t.productName || t.productName.length > 100) return invalid();
        p.set("line_items[0][price_data][currency]", r.amount.currency.toLowerCase());
        p.set("line_items[0][price_data][unit_amount]", encodeProviderAmount("stripe", "checkout", r.amount));
        p.set("line_items[0][price_data][product_data][name]", t.productName);
      }
      meta(p, "metadata", r);
      meta(p, r.plan ? "subscription_data[metadata]" : "payment_intent_data[metadata]", r);
      return { method: "POST", path: "/v1/checkout/sessions", body: p.toString() };
    }
    case "verifyPayment": {
      if (t.customerId !== undefined) id(t.customerId, "cus_");
      if (r.resourceId?.startsWith("cs_")) return { method: "GET", path: "/v1/checkout/sessions/" + id(r.resourceId, "cs_") + "?expand%5B%5D=payment_intent.latest_charge.balance_transaction" };
      return { method: "GET", path: "/v1/payment_intents/" + id(r.resourceId, "pi_") + "?expand%5B%5D=latest_charge.balance_transaction" };
    }
    case "syncPlan":
      p.set("product", id(t.productId, "prod_"));
      p.set("currency", r.amount.currency.toLowerCase());
      p.set("unit_amount", encodeProviderAmount("stripe", "plan", r.amount));
      if (!t.interval || !["day", "week", "month", "year"].includes(t.interval) || !r.plan) return invalid();
      p.set("recurring[interval]", t.interval); meta(p, "metadata", r);
      return { method: "POST", path: "/v1/prices", body: p.toString() };
    case "getSubscription": return { method: "GET", path: "/v1/subscriptions/" + id(r.subscriptionId, "sub_") + "?expand%5B%5D=latest_invoice.payments" };
    case "extendTrial":
      if (!Number.isSafeInteger(t.trialEnd) || !Number.isSafeInteger(t.priorTrialEnd) || t.trialEnd! % 1000 !== 0 ||
          t.trialEnd! <= t.priorTrialEnd! || !t.customerId || !t.itemId || !t.priceId || !r.plan) return invalid();
      p.set("trial_end", String(t.trialEnd! / 1000)); p.set("proration_behavior", "none");
      return { method: "POST", path: "/v1/subscriptions/" + id(r.subscriptionId, "sub_"), body: p.toString() };
    case "listAdjustments":
      p.set("charge", id(r.originalChargeId, "ch_")); p.set("limit", "100");
      if (t.cursor) p.set("starting_after", id(t.cursor, "du_"));
      return { method: "GET", path: "/v1/disputes?" + p.toString() };
    case "cancelSubscription":
      if (!t.customerId || !t.itemId || !t.priceId || !r.plan) return invalid();
      id(t.customerId, "cus_"); id(t.itemId, "si_"); id(t.priceId, "price_");
      // Schedule the stop instead of deleting paid coverage or creating a prorated refund.
      p.set("cancel_at_period_end", "true");
      return { method: "POST", path: "/v1/subscriptions/" + id(r.subscriptionId, "sub_"), body: p.toString() };
    default: return unsupported();
  }
}

/** Hash exact scoped wire terms before persistence; never include secrets in the digest. */
export function stripeRequestDigest(r: ProviderRequest, terms: StripeTerms = {}): string {
  const w = wire(r, terms);
  return createHash("sha256").update(JSON.stringify([r.provider, r.merchantRef, r.environment, r.apiVersion, r.reference,
    r.operationId, r.operation, r.region, r.method, r.amount.currency, r.amount.amountMinor.toString(), r.providerRequestKey, w.method, w.path, w.body, ...(["cancelSubscription", "extendTrial"].includes(r.operation) ? [terms.customerId, terms.itemId, terms.priceId, r.plan?.revision, terms.priorTrialEnd] : [])])).digest("hex");
}
const states = {
  verified_success: { outcome: "verified_success", nextAction: "none", reason: "confirmed" },
  pending: { outcome: "pending", nextAction: "verify", reason: "processing" },
  action_required: { outcome: "action_required", nextAction: "customer_action", reason: "customer_action" },
  rejected: { outcome: "rejected", nextAction: "none", reason: "declined" },
  unknown: { outcome: "unknown", nextAction: "review", reason: "unknown_status" },
  mismatch: { outcome: "mismatch", nextAction: "review", reason: "scope_mismatch" }
} as const;
type State = keyof typeof states;
function status(s: string, success: string): State {
  if (s === success) return "verified_success";
  if (["pending", "processing", "requires_capture", "open", "incomplete", "paused", "past_due", "unpaid", "trialing"].includes(s)) return "pending";
  if (["requires_action", "requires_payment_method", "requires_confirmation"].includes(s)) return "action_required";
  if (["failed", "canceled", "incomplete_expired"].includes(s)) return "rejected";
  return "unknown";
}
function observation(r: ProviderScope & { reference: string }, resource: Observation["resource"], source: Observation["source"], effectiveAt: number, ids: Observation["ids"], state: State, rawStatus?: string): Observation {
  return { provider: r.provider, merchantRef: r.merchantRef, environment: r.environment, apiVersion: r.apiVersion, reference: r.reference,
    schemaVersion: 1, source, observedAt: Date.now(), effectiveAt, resource, ids, ...states[state],
    ...(state === "unknown" && rawStatus ? { unknownStatusDigest: unknownStatusDigest(rawStatus) } : {}) };
}
function matches(r: ProviderRequest, data: { livemode?: boolean | undefined; metadata: { reference?: string | undefined; operation_id?: string | undefined } }): boolean {
  return (data.livemode === undefined || data.livemode === (r.environment === "live")) && data.metadata.reference === r.reference &&
    !!r.operationId && data.metadata.operation_id === r.operationId;
}
function expectation(r: ProviderRequest, resource: Observation["resource"], ids: ObservationExpectation["ids"] = {}): ObservationExpectation {
  return { ...r, resource, ids };
}
function result(o: Observation): ProviderResult {
  return { observations: [o], ...(o.nextAction === "review" ? { reviewRequired: true } : {}) };
}

/** A signed dispute snapshot for review, not an instruction to reverse funds. */
export interface StripeDisputeFact {
  readonly evidence: Observation;
  readonly status: "warning_needs_response" | "warning_under_review" | "warning_closed" | "needs_response" | "under_review" | "won" | "lost" | "unknown";
  readonly dueBy: number | null;
}
/** Stripe's extra dispute facts retain information not yet represented by the shared result. */
export interface StripeResult extends ProviderResult {
  readonly disputes?: readonly StripeDisputeFact[];
  readonly delivery?: { readonly eventId: string; readonly effectiveAt: number; readonly webhookVersion: string; readonly merchantRef: string; readonly environment: ProviderScope["environment"] };
}
/** Build a direct-account Stripe adapter. No persistence, settlement or automatic mutation replay.
 * Unsupported combinations and unqualified credentials fail closed.
 */
export function stripe(options?: StripeOptions): ProviderAdapter & { parseAndVerifyWebhook(raw: Uint8Array, headers: Headers): Promise<StripeResult>; listAdjustments(request: RequestFor<"listAdjustments">): Promise<StripeResult> } {
  if (!options || !options.scope || !options.credential || !options.credential.scope || !Array.isArray(options.capabilities) || typeof options.authorize !== "function" || typeof options.readWebhookSecret !== "function" || !scopeEqual(options.scope, options.credential.scope) || options.scope.provider !== "stripe" ||
      options.scope.apiVersion !== STRIPE_API_VERSION || options.webhookVersion !== STRIPE_WEBHOOK_VERSION ||
      !["test", "live"].includes(options.scope.environment) || !/^acct_[A-Za-z0-9_]+$/.test(options.scope.merchantRef)) return unsupported();
  const scope = Object.freeze({ ...options.scope });
  const qualified: readonly Capability[] = options.capabilities;
  const capabilities = Object.freeze(qualified.filter(c => c.apiVersion === STRIPE_API_VERSION && c.method === "card" &&
    ["initializeCheckout", "verifyPayment", "createRefund", "getRefund", "syncPlan", "getSubscription", "cancelSubscription", "extendTrial", "listAdjustments", "verifyCredentials"].includes(c.operation))
    .map(c => Object.freeze({ ...c, endpoints: Object.freeze(c.endpoints.map(e => Object.freeze({ ...e }))) })));
  const send = createProviderHttpClient();
  const dispatched = new Set<string>();
  const credential: HttpCredential = { scope, readSecret() {
    const secret = options.credential.readSecret();
    if (!new RegExp("^(sk|rk)_" + scope.environment + "_[A-Za-z0-9_]+$").test(secret)) return invalid();
    return secret;
  } };
  function prepare(r: ProviderRequest, operation: ProviderRequest["operation"]) {
    if (r.operation !== operation) return unsupported();
    if (!scopeEqual(r, scope)) return unsupported();
    const authorized = options!.authorize(r);
    if (!authorized || !isDeepStrictEqual(r, authorized.request)) return unsupported();
    const t = { ...authorized.terms };
    const decision = routeProvider([{ scope, capabilities, startsEnabled: options!.startsEnabled !== false }], { byCurrency: {} },
      { ...r, override: "stripe" });
    if (r.operation === "extendTrial" && (t.priorTrialEnd ?? 0) <= Date.now()) return invalid();
    if (((r.nativeTrial && r.operation === "initializeCheckout") || r.operation === "extendTrial") && (t.trialEnd ?? 0) <= Date.now()) return invalid();
    const w = wire(decision.request, t);
    if (w.method !== "GET") {
      if (!isStripeRequestKey(r.providerRequestKey) || !r.operationId || stripeRequestDigest(decision.request, t) !== r.requestDigest) throw new RooqxError("IDEMPOTENCY_CONFLICT");
      if (!authorized.firstDispatch || dispatched.has(r.reference) || dispatched.has(r.providerRequestKey)) throw new RooqxError("OUTCOME_UNKNOWN");
      // The local guard supplements, never replaces, the durable claim across process crashes.
      dispatched.add(r.reference); dispatched.add(r.providerRequestKey);
    }
    return { t, w, decision, deadlineMs: authorized.deadlineMs,signal:authorized.signal };
  }
  async function read<T>(p: ReturnType<typeof prepare>, schema: z.ZodType<T>, w = p.w): Promise<T> {
    return send({ decision: p.decision, credential, ...w, schema, deadlineMs: p.deadlineMs,
      ...(p.signal?{signal:p.signal}:{}),
      ...(w.body === undefined ? {} : { contentType: "application/x-www-form-urlencoded" as const }) });
  }
  function refundEvidence(r: ProviderRequest, d: z.infer<typeof schemas.refund>, source: Observation["source"]): ProviderResult {
    const s = matches(r, d) && d.charge === r.originalChargeId && (!r.resourceId || d.id === r.resourceId) ? status(d.status, "succeeded") : "mismatch";
    const o = observation(r, "refund", source, d.created, { refund: d.id, charge: d.charge, ...(d.payment_intent ? { intent: d.payment_intent } : {}) }, s, d.status);
    // Stripe's failure balance transaction identifies funds returned to the merchant.
    // A failed status, a cancellation or a charge-level reversal alone is insufficient.
    const failure = d.failure_balance_transaction;
    const returned = source === "api_read" && r.operation === "getRefund" && r.resourceId === d.id &&
      s === "rejected" && d.status === "failed" && failure != null
      ? {outcome:"verified_reversal" as const, reason:"confirmed" as const,
        refundReturnId:typeof failure === "string" ? failure : failure.id} : {};
    return result(correlateObservation({ ...o, ...returned, amount: money(d.currency, d.amount, "refund") }, expectation(r, "refund", { charge: id(r.originalChargeId, "ch_"), ...(r.resourceId ? { refund: r.resourceId } : {}) })));
  }
  function paymentCustomerMatches(d: z.infer<typeof schemas.intent>, expectedCustomer: string | undefined): boolean {
    // A linked intent/charge cannot prove collection for another authorized customer, even if metadata and money match.
    const c = typeof d.latest_charge === "object" ? d.latest_charge : null;
    return expectedCustomer === undefined || (d.customer === expectedCustomer && (!c || c.customer === expectedCustomer));
  }
  function paymentEvidence(r: ProviderRequest, d: z.infer<typeof schemas.intent>, expectedCustomer: string | undefined, sessionId?: string): ProviderResult {
    const c = typeof d.latest_charge === "object" ? d.latest_charge : null;
    let s = paymentCustomerMatches(d, expectedCustomer) && matches(r, d) && (!r.resourceId || r.resourceId === (sessionId ?? d.id)) ? status(d.status, "succeeded") : "mismatch";
    if (s === "verified_success" && !c) s = "pending";
    else if (s === "verified_success" && c && (!matches(r, c) || c.payment_intent !== d.id || !c.paid || !c.captured || c.status !== "succeeded" ||
        c.currency !== d.currency || c.amount !== d.amount || c.amount_captured !== d.amount || d.amount_received !== d.amount)) s = "mismatch";
    const ids = { payment: sessionId ?? d.id, intent: d.id, ...(sessionId ? { session: sessionId } : {}), ...(c ? { charge: c.id } : {}), ...(d.customer ? { customer: d.customer } : {}) };
    const o = observation(r, "payment", "api_read", d.created, ids, s, d.status);
    const fee = typeof c?.balance_transaction === "object" ? c.balance_transaction : null;
    // Settlement fees have their own currency; never convert or net them against presentment.
    const feeMoney = fee ? (fee.fee === "0" ? createCanonicalMoney(0n, fee.currency.toUpperCase() as SupportedCurrency) : money(fee.currency, fee.fee)) : undefined;
    const ev = correlateObservation({ ...o, amount: money(d.currency, d.amount), ...(feeMoney ? { fee: feeMoney } : {}) }, expectation(r, "payment"));
    return { ...result(ev), ...(ev.outcome === "verified_success" ? { billingFacts: [{ kind: "payment", evidence: ev }] } : {}) };
  }
  function sessionEvidence(r: ProviderRequest, d: z.infer<typeof schemas.session>, expectedCustomer: string | undefined, source: Observation["source"]): ProviderResult {
    // Stripe can prefill saved payment details for a bound customer. Never release a URL or accept payment evidence for a different one.
    // A genuinely unbound checkout may have no customer yet or acquire one during confirmation.
    const expandedIntent = typeof d.payment_intent === "object" ? d.payment_intent : null;
    const valid = (expectedCustomer === undefined || d.customer === expectedCustomer) &&
      (!expandedIntent || paymentCustomerMatches(expandedIntent, expectedCustomer)) && matches(r, d) && (d.mode !== "payment" || (d.amount_total !== null && d.amount_total !== "0" && d.currency !== null)) && d.client_reference_id === r.reference && d.mode === (r.plan ? "subscription" : "payment") &&
      (!r.resourceId || d.id === r.resourceId);
    const ids = { payment: d.id, session: d.id, ...(d.payment_intent ? { intent: typeof d.payment_intent === "string" ? d.payment_intent : d.payment_intent.id } : {}),
      ...(d.subscription ? { subscription: d.subscription } : {}), ...(d.invoice ? { invoice: d.invoice } : {}), ...(d.customer ? { customer: d.customer } : {}) };
    const principal = d.amount_total && d.currency && d.amount_total !== "0" ? money(d.currency, d.amount_total) : undefined;
    const o = correlateObservation({ ...observation(r, "payment", source, d.created, ids, valid ? "pending" : "mismatch"),
      ...(principal ? { amount: principal } : {}) }, expectation(r, "payment"));
    if (o.outcome !== "mismatch" && valid && source === "api_read" && d.mode === "payment" && d.payment_status === "paid" && expandedIntent)
      return paymentEvidence(r, expandedIntent, expectedCustomer, d.id);
    const hostedUrl = source === "mutation_reply" && o.outcome !== "mismatch" && d.url ? url(d.url, true) : undefined;
    // Keep the legacy URL result compatible. A future deployed owner must require this
    // separate scoped expiry evidence, not infer a lifetime from local session expiry.
    const checkoutInitiation = hostedUrl && !r.plan && r.environment === "test" &&
      r.region === "US" && r.method === "card" && r.amount.currency === "USD" &&
      d.mode === "payment" && d.livemode === false && d.status === "open" && d.payment_status === "unpaid" &&
      expectedCustomer !== undefined && d.customer === expectedCustomer &&
      /^cs_[A-Za-z0-9_]{1,120}$/.test(d.id) && o.outcome === "pending" &&
      d.expires_at !== undefined && d.expires_at > d.created && d.expires_at > Date.now()
      ? {sessionId:d.id,expiresAt:d.expires_at} : undefined;
    return { ...result(o), ...(hostedUrl ? { hostedUrl } : {}), ...(checkoutInitiation ? { checkoutInitiation } : {}) };
  }
  function subscriptionEvidence(r: ProviderRequest, d: z.infer<typeof schemas.subscription>, t: StripeTerms, source: Observation["source"]): ProviderResult {
    const item = d.items.data[0];
    const valid = matches(r, d) && d.id === r.subscriptionId && d.customer === t.customerId && !d.items.has_more && d.items.data.length === 1 &&
      item && item.id === t.itemId && item.subscription === d.id && item.quantity === "1" && item.price.id === t.priceId &&
      item.price.livemode === d.livemode && item.price.metadata.plan_revision === r.plan?.revision &&
      item.price.currency === r.amount.currency.toLowerCase() && item.price.unit_amount === encodeProviderAmount("stripe", "plan", r.amount) &&
      item.current_period_end > item.current_period_start;
    const ids = { subscription: d.id, customer: d.customer, ...(item ? { item: item.id, plan: item.price.id } : {}),
      ...(d.latest_invoice ? { invoice: typeof d.latest_invoice === "string" ? d.latest_invoice : d.latest_invoice.id } : {}) };
    const state = !valid ? "mismatch" : r.operation === "cancelSubscription" ? (d.cancel_at_period_end || d.status === "canceled" ? "verified_success" : "pending") :
      d.status === "trialing" && d.trial_end === t.trialEnd && d.trial_end! > Date.now() ? "verified_success" :
      r.operation === "extendTrial" ? "mismatch" : status(d.status, "active");
    const o = correlateObservation({ ...observation(r, "subscription", source, d.created, ids, state, d.status),
      ...(valid ? { billingPeriod: { start: item.current_period_start, end: item.current_period_end } } : {}) }, expectation(r, "subscription"));
    const facts: BillingFact[] = [];
    if (valid && typeof d.latest_invoice === "object" && d.latest_invoice && d.latest_invoice.status === "paid" && d.latest_invoice.amount_due === "0" && d.latest_invoice.amount_paid === "0" && d.latest_invoice.customer === d.customer && d.latest_invoice.livemode === d.livemode && d.latest_invoice.parent?.subscription_details?.subscription === d.id && source === "api_read" && d.status === "trialing" && d.trial_end !== null && t.trialEnd === d.trial_end && o.outcome === "verified_success" && r.plan && t.itemId && t.customerId) {
      facts.push(stripeTrialFact(o, { customerId: d.customer, subscriptionId: d.id, itemIds: [item.id], planRevision: r.plan.revision, status: d.status, trialEnd: d.trial_end },
        { customerId: t.customerId, subscriptionId: r.subscriptionId!, itemId: t.itemId, planRevision: r.plan.revision, trialEnd: t.trialEnd }));
    }
    // An active subscription or zero-value paid invoice cannot establish collected principal.
    const inv = typeof d.latest_invoice === "object" ? d.latest_invoice : null;
    if (valid && inv && inv.customer === d.customer && inv.livemode === d.livemode && inv.parent?.subscription_details?.subscription === d.id &&
        inv.currency === r.amount.currency.toLowerCase() && inv.billing_reason === "subscription_cycle") {
      const rejected = inv.status === "uncollectible" || inv.status === "void";
      const e = observation(r, "subscription", source, inv.created, { ...ids, invoice: inv.id }, rejected ? "rejected" : "pending");
      facts.push({ kind: "renewal", evidence: e, invoiceId: inv.id, subscriptionId: d.id, collection: rejected ? "failed" : "pending" });
    }
    return { ...result(o), billingFacts: facts };
  }
  async function mutation<T>(r: ProviderRequest, operation: ProviderRequest["operation"], schema: z.ZodType<T>, normalize: (d: T, p: ReturnType<typeof prepare>) => ProviderResult): Promise<ProviderResult> {
    const p = prepare(r, operation);
    const d = await read(p, schema);
    try { return normalize(d, p); }
    catch { throw new RooqxError("OUTCOME_UNKNOWN"); }
  }
  return {
    scope, capabilities,
    async verifyCredentials() {
      if (!options.credentialCheck) return unsupported();
      const p = prepare(options.credentialCheck, "verifyCredentials");
      const d = await read(p, schemas.account);
      if (d.id !== scope.merchantRef || d.country !== p.decision.request.region || !d.charges_enabled) return unsupported();
      // Account identity is not proof of per-method permissions or currency eligibility.
      return scope;
    },
    async initializeCheckout(r) { return mutation(r, "initializeCheckout", schemas.session, (d, p) => sessionEvidence(p.decision.request, d, p.t.customerId, "mutation_reply")); },
    async verifyPayment(r) {
      const p = prepare(r, "verifyPayment");
      return p.decision.request.resourceId?.startsWith("cs_") ? sessionEvidence(p.decision.request, await read(p, schemas.session), p.t.customerId, "api_read") :
        paymentEvidence(p.decision.request, await read(p, schemas.intent), p.t.customerId);
    },
    async createRefund(r) { return mutation(r, "createRefund", schemas.refund, (d, p) => refundEvidence(p.decision.request, d, "mutation_reply")); },
    async getRefund(r) { const p = prepare(r, "getRefund"); return refundEvidence(p.decision.request, await read(p, schemas.refund), "api_read"); },
    async syncPlan(r) {
      return mutation(r, "syncPlan", schemas.price, (d, p) => {
        r = p.decision.request as RequestFor<"syncPlan">;
        const valid = matches(r, d) && d.active && d.product === p.t.productId && d.recurring.interval === p.t.interval &&
          d.recurring.interval_count === "1" && d.metadata.plan_revision === r.plan?.revision;
        return result(correlateObservation({ ...observation(r, "plan", "mutation_reply", Date.now(), { plan: d.id }, valid ? "verified_success" : "mismatch"),
          amount: money(d.currency, d.unit_amount, "plan") }, expectation(r, "plan")));
      });
    },
    async getSubscription(r) {
      const p = prepare(r, "getSubscription");
      r = p.decision.request as RequestFor<"getSubscription">;
      const d = await read(p, schemas.subscription);
      const initial = subscriptionEvidence(r, d, p.t, "api_read");
      const inv = typeof d.latest_invoice === "object" ? d.latest_invoice : null;
      const renewal = initial.billingFacts?.find(f => f.kind === "renewal");
      const subscriptionObservation = initial.observations[0];
      const firstInvoice = inv?.billing_reason === "subscription_create";
      const item = d.items.data[0];
      const line = inv?.lines?.data[0];
      const payment = inv?.payments?.data[0];
      // Only one fully paid, exact recurring line and one payment can prove this v1 renewal.
      if ((!renewal && !firstInvoice) || !subscriptionObservation || subscriptionObservation.outcome === "mismatch" ||
          !inv || inv.customer !== d.customer || inv.livemode !== d.livemode || inv.parent?.subscription_details?.subscription !== d.id ||
          inv.parent.subscription_details.metadata.reference !== r.reference || inv.currency !== r.amount.currency.toLowerCase() ||
          !item || !line || !payment || inv.status !== "paid" || inv.amount_paid !== inv.amount_due ||
          inv.amount_paid !== encodeProviderAmount("stripe", "checkout", r.amount) || inv.lines?.has_more || inv.lines?.data.length !== 1 ||
          line.parent.subscription_item_details.subscription_item !== item.id || line.parent.subscription_item_details.proration ||
          line.invoice !== inv.id || line.livemode !== inv.livemode || line.quantity !== "1" || line.pricing?.price_details.price !== item.price.id ||
          line.pricing.price_details.product !== item.price.product ||
          line.period.start !== item.current_period_start || line.period.end !== item.current_period_end || line.amount !== inv.amount_paid ||
          line.currency !== inv.currency || inv.payments?.has_more || inv.payments?.data.length !== 1 || payment.status !== "paid" ||
          payment.invoice !== inv.id || payment.livemode !== inv.livemode || payment.currency !== inv.currency || payment.amount_requested !== inv.amount_due ||
          payment.status_transitions.paid_at === null || payment.amount_paid !== inv.amount_paid || payment.payment.type !== "payment_intent" || !payment.payment.payment_intent) return initial;
      const intentId = id(payment.payment.payment_intent, "pi_");
      // The InvoicePayment provides the authoritative link; metadata does not automatically propagate to invoice intents.
      const pi = await read(p, schemas.intent, { method: "GET", path: "/v1/payment_intents/" + intentId + "?expand%5B%5D=latest_charge" });
      const c = typeof pi.latest_charge === "object" ? pi.latest_charge : null;
      if (pi.id !== intentId || pi.livemode !== d.livemode || pi.status !== "succeeded" || pi.currency !== inv.currency ||
          pi.amount !== inv.amount_paid || pi.amount_received !== inv.amount_paid || !c || c.payment_intent !== pi.id ||
          c.livemode !== d.livemode || !c.paid || !c.captured || c.status !== "succeeded" || c.amount !== pi.amount ||
          c.amount_captured !== pi.amount || c.currency !== pi.currency) return { ...initial, reviewRequired: true };
      const ids = { ...subscriptionObservation.ids, invoice: inv.id, intent: pi.id, charge: c.id };
      const evidence = correlateObservation({ ...observation(r, "payment", "api_read", payment.status_transitions.paid_at, ids, "verified_success"), amount: r.amount,
        billingPeriod: { start: line.period.start, end: line.period.end } },
        { provider: r.provider, merchantRef: r.merchantRef, environment: r.environment, apiVersion: r.apiVersion, reference: r.reference,
          resource: "payment", amount: r.amount, ids: { subscription: d.id, invoice: inv.id, item: item.id } });
      if (evidence.outcome !== "verified_success") return { ...initial, reviewRequired: true };
      return { observations: [...initial.observations, evidence], billingFacts: [{ kind: "payment", evidence },
        ...(renewal ? [{ kind: "renewal" as const, evidence, invoiceId: inv.id, subscriptionId: d.id, collection: "paid" as const }] : [])] };
    },
    async cancelSubscription(r) { return mutation(r, "cancelSubscription", schemas.subscription, (d, p) => subscriptionEvidence(p.decision.request, d, p.t, "mutation_reply")); },
    async extendTrial(r) { return mutation(r, "extendTrial", schemas.subscription, (d, p) => subscriptionEvidence(p.decision.request, d, p.t, "mutation_reply")); },
    async retryRefund() { return unsupported(); },
    async listBanks() { return unsupported(); },
    async listAdjustments(r) {
      const p = prepare(r, "listAdjustments");
      r = p.decision.request as RequestFor<"listAdjustments">;
      const page = await read(p, z.object({ object: z.literal("list"), has_more: z.boolean(), data: z.array(schemas.dispute).max(100) }));
      const disputes: StripeDisputeFact[] = [];
      for (const d of page.data) {
        const amount = money(d.currency, d.amount);
        if (d.livemode !== (scope.environment === "live") || d.charge !== r.originalChargeId || amount.currency !== r.amount.currency ||
            amount.amountMinor > r.amount.amountMinor) return { observations: [], reviewRequired: true };
        const ids = { adjustment: d.id, charge: d.charge, ...(d.payment_intent ? { intent: d.payment_intent } : {}) };
        const evidence = correlateObservation({ ...observation(r, "adjustment", "api_read", d.created, ids, "pending"), amount },
          { provider: r.provider, merchantRef: r.merchantRef, environment: r.environment, apiVersion: r.apiVersion, reference: r.reference,
            resource: "adjustment", amount, ids: { charge: r.originalChargeId } });
        const known = z.enum(["warning_needs_response", "warning_under_review", "warning_closed", "needs_response", "under_review", "won", "lost"]).safeParse(d.status);
        disputes.push({ evidence, status: known.success ? known.data : "unknown", dueBy: d.evidence_details.due_by });
      }
      const cursor = page.has_more ? page.data.at(-1)?.id : undefined;
      return { observations: disputes.map(d => d.evidence), disputes, ...(cursor ? { cursor } : {}), ...(disputes.length || page.has_more ? { reviewRequired: true } : {}) };
    },
    async parseAndVerifyWebhook(raw, headers) {
      if (raw.byteLength > MAX_PROVIDER_BYTES) return invalid();
      const signature = headers.get("Stripe-Signature") ?? "";
      const fields = signature.split(",");
      const times = fields.filter(f => f.startsWith("t=")).map(f => f.slice(2));
      const macs = fields.filter(f => f.startsWith("v1=")).map(f => f.slice(3));
      if (signature.length > 4096 || times.length !== 1 || !/^\d{1,12}$/.test(times[0]!) || !macs.length ||
          macs.some(m => !/^[0-9a-f]{64}$/.test(m)) || Math.abs(Date.now() - Number(times[0]) * 1000) > 300_000) return invalid();
      const secrets: string[] = [];
      try {
        secrets.push(options.readWebhookSecret());
        const previous = options.previousWebhookSecret;
        if (previous && Number.isSafeInteger(previous.validUntil) && previous.validUntil > Date.now()) secrets.push(previous.readSecret());
      } catch { return invalid(); }
      if (secrets.some(s => !s)) return invalid();
      let matched = false;
      for (const secret of secrets) {
        const mac = createHmac("sha256", secret).update(times[0]! + ".").update(raw).digest();
        for (const supplied of macs) matched = timingSafeEqual(mac, Buffer.from(supplied, "hex")) || matched;
      }
      if (!matched) return invalid();
      let e: z.infer<typeof schemas.event>;
      try { e = parseProviderJson(new TextDecoder("utf-8", { fatal: true }).decode(raw), schemas.event); }
      catch { return invalid(); }
      if (e.livemode !== (scope.environment === "live") || (e.account !== undefined && e.account !== scope.merchantRef) ||
          e.api_version !== options.webhookVersion) return invalid();
      const delivery = { eventId: e.id, effectiveAt: e.created, webhookVersion: options.webhookVersion, merchantRef: scope.merchantRef, environment: scope.environment };
      // Retain a scoped delivery identity even if the resource cannot yet be correlated.
      const finish = (r: StripeResult): StripeResult => ({ ...r, delivery });
      // This endpoint is dedicated to the direct account; Stripe omits account for ordinary account events.
      // Signed delivery is evidence, not permission to mutate. Correlate to a trusted local reference.
      const obj = e.data.object;
      const shape = z.object({ object: z.string(), id: schemas.event.shape.id, metadata: schemas.metadata.optional(), livemode: z.boolean().optional() }).safeParse(obj);
      if (!shape.success || (shape.data.livemode !== undefined && shape.data.livemode !== e.livemode)) return finish({ observations: [], reviewRequired: true });
      const d = shape.data;
      let resource: Observation["resource"];
      let ids: Record<string, string> = { event: e.id };
      let reference = d.metadata?.reference;
      switch (d.object) {
        case "checkout.session": {
          const x = schemas.session.safeParse(obj);
          if (!x.success || !e.type.startsWith("checkout.session.") || x.data.livemode !== e.livemode) return finish({ observations: [], reviewRequired: true });
          if (reference && x.data.client_reference_id && reference !== x.data.client_reference_id) return finish({ observations: [], reviewRequired: true });
          if (typeof x.data.payment_intent === "object" && x.data.payment_intent &&
              (x.data.payment_intent.livemode !== e.livemode || (typeof x.data.payment_intent.latest_charge === "object" &&
                x.data.payment_intent.latest_charge && x.data.payment_intent.latest_charge.livemode !== e.livemode)))
            return finish({ observations: [], reviewRequired: true });
          resource = "payment"; ids = { ...ids, session: d.id };
          if (x.data.payment_intent) ids.intent = typeof x.data.payment_intent === "string" ? x.data.payment_intent : x.data.payment_intent.id;
          if (x.data.subscription) ids.subscription = x.data.subscription;
          if (x.data.invoice) ids.invoice = x.data.invoice;
          break;
        }
        case "payment_intent": {
          const x = schemas.intent.safeParse(obj);
          if (!x.success || !e.type.startsWith("payment_intent.") || x.data.livemode !== e.livemode) return finish({ observations: [], reviewRequired: true });
          if (typeof x.data.latest_charge === "object" && x.data.latest_charge && x.data.latest_charge.livemode !== e.livemode)
            return finish({ observations: [], reviewRequired: true });
          resource = "payment"; ids.intent = d.id;
          if (x.data.latest_charge) ids.charge = typeof x.data.latest_charge === "string" ? x.data.latest_charge : x.data.latest_charge.id;
          break;
        }
        case "charge": {
          const x = schemas.charge.safeParse(obj);
          if (!x.success || !e.type.startsWith("charge.") || x.data.livemode !== e.livemode) return finish({ observations: [], reviewRequired: true });
          resource = "payment"; ids.charge = d.id; ids.intent = x.data.payment_intent; break;
        }
        case "refund": {
          const x = schemas.refund.safeParse(obj);
          if (!x.success || !e.type.startsWith("refund.") || (x.data.livemode !== undefined && x.data.livemode !== e.livemode)) return finish({ observations: [], reviewRequired: true });
          resource = "refund"; ids.refund = d.id; ids.charge = x.data.charge; break;
        }
        case "subscription": {
          const x = schemas.subscription.safeParse(obj);
          if (!x.success || !e.type.startsWith("customer.subscription.") || x.data.livemode !== e.livemode) return finish({ observations: [], reviewRequired: true });
          if (x.data.items.data.some(item => item.price.livemode !== e.livemode) ||
              (typeof x.data.latest_invoice === "object" && x.data.latest_invoice && !invoiceModeMatches(x.data.latest_invoice, e.livemode)))
            return finish({ observations: [], reviewRequired: true });
          resource = "subscription"; ids.subscription = d.id; ids.customer = x.data.customer;
          if (!x.data.items.has_more && x.data.items.data.length === 1) ids.item = x.data.items.data[0]!.id;
          break;
        }
        case "invoice": {
          const x = schemas.invoice.safeParse(obj);
          if (!x.success || !e.type.startsWith("invoice.") || !invoiceModeMatches(x.data, e.livemode) || !x.data.parent?.subscription_details) return finish({ observations: [], reviewRequired: true });
          resource = "subscription"; ids.invoice = d.id; ids.subscription = x.data.parent.subscription_details.subscription;
          reference = x.data.parent.subscription_details.metadata.reference;
          break;
        }
        case "dispute": {
          const x = schemas.dispute.safeParse(obj);
          if (!x.success || !e.type.startsWith("charge.dispute.") || x.data.livemode !== e.livemode) return finish({ observations: [], reviewRequired: true });
          resource = "adjustment"; ids.adjustment = d.id; ids.charge = x.data.charge;
          const expected = options.adjustmentExpectation?.(x.data.charge);
          if (!expected || !scopeEqual(expected, scope) || expected.resource !== "adjustment" || expected.ids?.charge !== x.data.charge ||
              (expected.ids.adjustment !== undefined && expected.ids.adjustment !== d.id)) return finish({ observations: [], reviewRequired: true });
          const amount = money(x.data.currency, x.data.amount);
          if (!expected.amount || expected.amount.currency !== amount.currency || amount.amountMinor > expected.amount.amountMinor) return finish({ observations: [], reviewRequired: true });
          const evidence = correlateObservation({ ...observation(expected, resource, "verified_webhook", e.created, ids, "pending"), amount, webhookVersion: options.webhookVersion },
            { ...expected, amount, ids: { charge: x.data.charge, ...(expected.ids.adjustment ? { adjustment: expected.ids.adjustment } : {}) } }, options.webhookVersion);
          if (evidence.outcome === "mismatch") return finish(result(evidence));
          const known = z.enum(["warning_needs_response", "warning_under_review", "warning_closed", "needs_response", "under_review", "won", "lost"]).safeParse(x.data.status);
          return finish({ observations: [evidence], reviewRequired: true, disputes: [{ evidence, status: known.success ? known.data : "unknown", dueBy: x.data.evidence_details.due_by }] });
        }
        default:
          // Only a positively scoped, structurally valid unsupported object can be
          // retained without lookup IDs. Never promote an ambiguous empty result.
          if (d.livemode !== e.livemode || !/^[a-z][a-z0-9_]*$/.test(d.object) ||
              !e.type.startsWith(d.object + ".") || !/^[a-z][a-z0-9_.]{1,127}$/.test(e.type))
            return finish({ observations: [], reviewRequired: true });
          return finish({ observations: [], reviewRequired: true,
            webhookIntake: { kind: "unsupported", scope, webhookVersion: options.webhookVersion, effectiveAt: e.created } });
      }
      if (!reference) return finish({ observations: [], reviewRequired: true });
      try { validateProviderReference(reference); } catch { return finish({ observations: [], reviewRequired: true }); }
      const expected = options.webhookExpectation?.(reference, resource);
      if (!expected) {
        // Signature and provider scope are already checked. An orphan is lookup
        // work, not a verified financial fact; the host must bind it on a later read.
        return finish({ observations: [{ ...observation({ ...scope, reference }, resource, "verified_webhook", e.created, ids, "pending"),
          webhookVersion: options.webhookVersion }], reviewRequired: true, webhookIntake: { kind: "lookup" } });
      }
      if (!scopeEqual(expected, scope) || expected.reference !== reference || expected.resource !== resource) return finish({ observations: [], reviewRequired: true });
      const invoice = d.object === "invoice" ? schemas.invoice.safeParse(obj) : undefined;
      const failure = invoice?.success && e.type === "invoice.payment_failed" && expected.ids?.invoice === ids.invoice &&
        expected.ids?.subscription === ids.subscription && !!expected.amount && invoice.data.currency === expected.amount.currency.toLowerCase() &&
        invoice.data.amount_due === encodeProviderAmount("stripe", "checkout", expected.amount) && invoice.data.billing_reason === "subscription_cycle";
      const action = invoice?.success && e.type === "invoice.payment_action_required";
      const o = correlateObservation({ ...observation(expected, resource, "verified_webhook", e.created, ids, failure ? "rejected" : action ? "action_required" : "pending"), webhookVersion: options.webhookVersion },
        expected, options.webhookVersion);
      if (failure && o.outcome === "rejected" && ids.invoice && ids.subscription) return finish({ observations: [o], billingFacts: [failedRenewal(o, ids.invoice, ids.subscription)] });
      return finish(result(o));
    }
  };
}
