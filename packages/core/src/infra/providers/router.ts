import { RooqxError } from "../../foundation/errors";
import type { ProviderId, Environment } from "../../foundation/errors";
import type { ValidatedRooqxConfig } from "../../foundation/config";
import { assertPositivePrincipalMinor, createCanonicalMoney } from "../../foundation/money";
import { generateReference } from "../../foundation/reference";
import type { ReferencePurpose } from "../../foundation/reference";
import type { Capability, OperationIdentity, ProviderRequest, ProviderScope, ProviderEndpoint } from "./contract";
import { encodeProviderAmount } from "./money";

/** Configured merchant with explicitly verified capabilities; disabled starts do not block old reads. */
export interface ProviderRoute {
  readonly scope: ProviderScope;
  readonly startsEnabled: boolean;
  readonly capabilities: readonly Capability[];
}

/** Trusted financial intent before account selection; a persisted identity pins recovery. */
export type RouteIntent = Omit<ProviderRequest, keyof OperationIdentity> & {
  readonly environment: Environment;
  readonly reference: string;
  readonly override?: ProviderId;
  readonly pinned?: OperationIdentity;
};

/** Route decision is issued only by the router, before transport may dispatch. */
export interface RouteDecision {
  readonly request: ProviderRequest;
  readonly endpoints: readonly ProviderEndpoint[];
  readonly warning?: "ambiguous_overlap";
}

const decisions = new WeakSet<RouteDecision>();
const starts = new Set(["initializeCheckout", "syncPlan", "createRefund", "extendTrial"]);
const paystackCheckoutMinimum = { NGN: 5000n, USD: 200n, GHS: 10n, ZAR: 100n, KES: 300n, XOF: 1n } as const;

/** Validate generated or persisted references without replacing them during recovery. */
export function validateProviderReference(reference: string, purpose?: ReferencePurpose): string {
  if (!/^[a-z0-9]{2,12}-(pay|ref)-[a-f0-9]{32}$/.test(reference) ||
      (purpose !== undefined && !reference.includes(purpose === "payment" ? "-pay-" : "-ref-"))) {
    throw new RooqxError("VALIDATION_ERROR");
  }
  return reference;
}

/** Allocate only for a new operation; caller persists under uniqueness before dispatch. */
export function allocateProviderReference(purpose: ReferencePurpose, prefix?: string): string {
  return validateProviderReference(generateReference(purpose, prefix === undefined ? undefined : { prefix }), purpose);
}

/** Reject any fabricated route decision before network I/O. */
export function assertRouteDecision(decision: RouteDecision): void {
  if (!decisions.has(decision)) throw new RooqxError("UNSUPPORTED_CAPABILITY");
}

function matchingCapabilities(route: ProviderRoute, intent: RouteIntent): readonly Capability[] {
  return route.capabilities.filter(c => c.operation === intent.operation && c.apiVersion === route.scope.apiVersion &&
    c.region === intent.region && c.method === intent.method && c.currency === intent.amount.currency &&
    intent.amount.amountMinor >= c.minMinor && intent.amount.amountMinor <= c.maxMinor && c.endpoints.length > 0);
}

function eligible(route: ProviderRoute, intent: RouteIntent): boolean {
  const { scope } = route;
  if (scope.environment !== intent.environment || !scope.merchantRef || !scope.apiVersion ||
      (scope.provider === "flutterwave" && scope.apiVersion !== "v3") ||
      (starts.has(intent.operation) && !route.startsEnabled)) return false;
  if (scope.provider === "paystack" && intent.operation === "initializeCheckout") {
    const minimum = paystackCheckoutMinimum[intent.amount.currency as keyof typeof paystackCheckoutMinimum];
    if (minimum === undefined || intent.amount.amountMinor < minimum) return false;
  }
  if (intent.nativeTrial && scope.provider !== "stripe") return false;
  if (scope.provider === "flutterwave" && (intent.plan || intent.operation === "syncPlan") && intent.method !== "card") return false;
  if (scope.provider !== "stripe" && intent.operation === "extendTrial") return false;
  if (scope.provider === "paystack" && intent.plan && intent.method !== "card" &&
      !(intent.method === "direct_debit" && intent.region === "NG")) return false;
  if (matchingCapabilities(route, intent).length === 0) return false;
  try {
    if (starts.has(intent.operation) || intent.operation === "retryRefund") encodeProviderAmount(scope.provider,
      intent.operation === "createRefund" || intent.operation === "retryRefund" ? "refund" : intent.operation === "syncPlan" ? "plan" : "checkout", intent.amount);
  } catch { return false; }
  return true;
}

/** Stripe v1 permits up to 255 characters. Keep keys opaque, visible ASCII and unchanged on the wire. */
export function isStripeRequestKey(key: unknown): key is string {
  return typeof key === "string" && /^[!-~]{1,255}$/.test(key);
}

/** Select explicit override, currency, fallback or configured order. Pinned recovery never fails over. */
export function routeProvider(routes: readonly ProviderRoute[], routing: ValidatedRooqxConfig["routing"], intent: RouteIntent): RouteDecision {
  assertPositivePrincipalMinor(intent.amount.amountMinor);
  const purpose = intent.operation === "initializeCheckout" || intent.operation === "verifyPayment" ? "payment" :
    intent.operation === "createRefund" || intent.operation === "retryRefund" || intent.operation === "getRefund" ? "refund" : undefined;
  validateProviderReference(intent.reference, purpose);
  if ((intent.operation === "createRefund" && !intent.originalChargeId) ||
      (["cancelSubscription", "getSubscription", "extendTrial"].includes(intent.operation) && !intent.subscriptionId) ||
      (intent.operation === "syncPlan" && !intent.plan)) throw new RooqxError("VALIDATION_ERROR");
  if (intent.plan && (intent.plan.amount.kind !== "canonical_money" || !intent.plan.revision || intent.plan.amount.currency !== intent.amount.currency ||
      intent.plan.amount.amountMinor !== intent.amount.amountMinor)) throw new RooqxError("VALIDATION_ERROR");
  createCanonicalMoney(intent.amount.amountMinor, intent.amount.currency);
  if (intent.amount.kind !== "canonical_money") throw new RooqxError("VALIDATION_ERROR");
  if (new Set(routes.map(r => r.scope.provider)).size !== routes.length) throw new RooqxError("UNSUPPORTED_CAPABILITY");
  const candidates = routes.filter(r => eligible(r, intent));
  let selected: ProviderRoute | undefined;
  let warning: RouteDecision["warning"];
  if (intent.pinned) {
    // Recovery routes are read-only here. Any proven Stripe replay must be an explicit coordinator policy.
    if (starts.has(intent.operation) || ["retryRefund", "cancelSubscription"].includes(intent.operation)) {
      throw new RooqxError("OUTCOME_UNKNOWN");
    }
    const p = intent.pinned;
    // A lost reply may hide a financial effect. Only the original account and reference can recover it.
    selected = candidates.find(r => r.scope.provider === p.provider && r.scope.merchantRef === p.merchantRef &&
      r.scope.environment === p.environment && r.scope.apiVersion === p.apiVersion &&
      p.reference === intent.reference && (intent.override === undefined || intent.override === p.provider));
  } else if (intent.override !== undefined) {
    selected = candidates.find(r => r.scope.provider === intent.override);
  } else {
    selected = candidates.find(r => r.scope.provider === routing.byCurrency[intent.amount.currency]) ??
      candidates.find(r => r.scope.provider === routing.fallback);
    if (!selected) {
      selected = candidates[0];
      if (candidates.length > 1) warning = "ambiguous_overlap";
    }
  }
  if (!selected) throw new RooqxError("UNSUPPORTED_CAPABILITY");
  // Route-only selection may precede persistence, but a supplied Stripe key must already be valid.
  if (selected.scope.provider === "stripe" && intent.providerRequestKey !== undefined &&
      !isStripeRequestKey(intent.providerRequestKey)) throw new RooqxError("VALIDATION_ERROR");
  const { operation, region, method, amount, reference, plan, nativeTrial, originalChargeId, subscriptionId, resourceId, operationId, requestDigest, providerRequestKey } = intent;
  const request: ProviderRequest = Object.freeze({ ...selected.scope, operation, region, method, reference,
    amount: Object.freeze({ ...amount }), ...(plan ? { plan: Object.freeze({ ...plan, amount: Object.freeze({ ...plan.amount }) }) } : {}),
    ...(nativeTrial === undefined ? {} : { nativeTrial }),
    ...(originalChargeId === undefined ? {} : { originalChargeId }), ...(subscriptionId === undefined ? {} : { subscriptionId }),
    ...(resourceId === undefined ? {} : { resourceId }), ...(operationId === undefined ? {} : { operationId }),
    ...(requestDigest === undefined ? {} : { requestDigest }), ...(providerRequestKey === undefined ? {} : { providerRequestKey }) });
  // Freeze the admitted endpoints alongside the selected terms, so transport cannot send a different operation.
  const endpoints = Object.freeze(matchingCapabilities(selected, intent).flatMap(c => c.endpoints.map(e => Object.freeze({ ...e }))));
  const decision = Object.freeze({ request, endpoints, ...(warning ? { warning } : {}) });
  decisions.add(decision);
  return decision;
}

/** A persisted Stripe send record. The coordinator owns durable timestamps and reconciliation. */
export interface StripeDispatchRecord extends OperationIdentity {
  readonly operation: "initializeCheckout" | "createRefund";
  readonly endpoint: string;
  readonly requestDigest: string;
  readonly providerRequestKey: string;
  readonly firstDispatchMs: number;
}

/** Test whether an explicit Stripe replay can be considered, never send or generate a new key.
 * Requires reconciliation first and conservative margin below the 24-hour key lifetime.
 */
export function canConsiderStripeReplay(original: StripeDispatchRecord, proposed: StripeDispatchRecord,
  nowMs: number, marginMs: number, reconciled: boolean): boolean {
  return reconciled && original.provider === "stripe" && proposed.provider === "stripe" &&
    original.merchantRef === proposed.merchantRef && original.environment === proposed.environment &&
    original.apiVersion === proposed.apiVersion && original.reference === proposed.reference &&
    original.operation === proposed.operation && original.endpoint === proposed.endpoint &&
    isStripeRequestKey(original.providerRequestKey) && original.providerRequestKey === proposed.providerRequestKey &&
    /^[a-f0-9]{64}$/.test(original.requestDigest) && original.requestDigest === proposed.requestDigest &&
    Number.isSafeInteger(original.firstDispatchMs) && original.firstDispatchMs >= 0 &&
    original.firstDispatchMs === proposed.firstDispatchMs && Number.isSafeInteger(nowMs) && nowMs >= original.firstDispatchMs &&
    Number.isSafeInteger(marginMs) && marginMs >= 15_000 &&
    nowMs - original.firstDispatchMs + marginMs < 86_400_000;
}
