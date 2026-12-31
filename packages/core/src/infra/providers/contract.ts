import { z } from "zod";
import { createHash } from "node:crypto";
import { RooqxError } from "../../foundation/errors";
import type { Environment, ProviderId } from "../../foundation/errors";
import { CURRENCY_EXPONENTS, MAX_PG_BIGINT } from "../../foundation/money";
import type { CanonicalMoney } from "../../foundation/money";

/** Maximum decoded response bytes accepted by the shared boundary (1 MiB). */
export const MAX_PROVIDER_BYTES = 1_048_576;

/** Numeric JSON lexeme, never a JavaScript number. Use explicit endpoint schemas to interpret it. */
export class JsonNumericToken {
  constructor(readonly text: string) {}
}

function invalid(): RooqxError<"VALIDATION_ERROR"> {
  return new RooqxError("VALIDATION_ERROR");
}

/** Parse bounded JSON without ever passing numeric tokens to JSON.parse or Number. */
export function parseProviderJson<T>(raw: string, schema: z.ZodType<T>): T {
  try {
    if (raw.length > MAX_PROVIDER_BYTES || Buffer.byteLength(raw) > MAX_PROVIDER_BYTES) throw invalid();
    let i = 0;
    let nodes = 0;
    const whitespace = () => { while (/[ \t\r\n]/.test(raw[i] ?? "")) i++; };
    const string = (): string => {
      const start = i++;
      while (i < raw.length) {
        const ch = raw[i++];
        if (ch === "\\") i++;
        else if (ch === '"') return JSON.parse(raw.slice(start, i)) as string;
      }
      throw invalid();
    };
    const value = (depth: number): unknown => {
      if (depth > 64 || ++nodes > 100_000) throw invalid();
      whitespace();
      const ch = raw[i];
      if (ch === '"') return string();
      if (ch === "{" || ch === "[") {
        i++;
        const obj: Record<string, unknown> = Object.create(null);
        const arr: unknown[] = [];
        const close = ch === "{" ? "}" : "]";
        whitespace();
        if (raw[i] === close) { i++; return ch === "{" ? obj : arr; }
        while (true) {
          whitespace();
          if (ch === "{") {
            if (raw[i] !== '"') throw invalid();
            const key = string();
            // Duplicate keys can hide contradictory financial evidence from schema validation.
            if (Object.hasOwn(obj, key) || ["__proto__", "constructor", "prototype"].includes(key)) throw invalid();
            whitespace();
            if (raw[i++] !== ":") throw invalid();
            obj[key] = value(depth + 1);
          } else arr.push(value(depth + 1));
          whitespace();
          const delimiter = raw[i++];
          if (delimiter === close) return ch === "{" ? obj : arr;
          if (delimiter !== ",") throw invalid();
        }
      }
      for (const [literal, result] of [["true", true], ["false", false], ["null", null]] as const) {
        if (raw.startsWith(literal, i)) { i += literal.length; return result; }
      }
      const number = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
      number.lastIndex = i;
      const token = number.exec(raw)?.[0];
      if (token === undefined || token.length > 128) throw invalid();
      i += token.length;
      return new JsonNumericToken(token);
    };
    const parsed = value(0);
    whitespace();
    if (i !== raw.length) throw invalid();
    return schema.parse(parsed);
  } catch {
    // Zod errors can contain personal data and raw provider fields.
    throw invalid();
  }
}

/** Unsigned numeric IDs and opaque string IDs remain exact, including leading zeros in strings. */
export const opaqueId = z.union([
  z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_:-]{0,127}$/),
  z.instanceof(JsonNumericToken).transform(t => t.text).pipe(z.string().regex(/^(0|[1-9][0-9]*)$/))
]);

/** Decimal lexemes for endpoint-specific amount conversion; exponent notation is not money. */
export const decimalToken = z.union([z.string(), z.instanceof(JsonNumericToken).transform(t => t.text)])
  .pipe(z.string().max(64).regex(/^(0|[1-9][0-9]*)(\.[0-9]+)?$/));

/** Supported internal operation families; capability manifests grant combinations individually. */
export type ProviderOperation = "initializeCheckout" | "verifyPayment" | "createRefund" | "getRefund" |
  "retryRefund" | "listBanks" | "syncPlan" | "getSubscription" | "cancelSubscription" | "extendTrial" |
  "listAdjustments" | "parseAndVerifyWebhook" | "verifyCredentials";

/** Canonical methods; adapters translate to provider-specific channel names. */
export type PaymentMethod = "card" | "bank_transfer" | "direct_debit" | "mobile_money";
/** Certainty and processing state of an observation, independent of business effects. */
export type ObservationOutcome = "verified_reversal" | "verified_success" | "pending" | "action_required" | "rejected" | "unknown" | "mismatch";

/** Account and environment are part of every provider operation, not inferred from a resource ID. */
export interface ProviderScope {
  readonly provider: ProviderId;
  readonly merchantRef: string;
  readonly environment: Environment;
  readonly apiVersion: string;
}

/** Stable correlation persisted before dispatch. Recovery must use this same identity. */
export interface OperationIdentity extends ProviderScope {
  readonly reference: string;
}

/** Versioned facts, not settlement commands. Unknown provider status never implies rejection. */
export interface Observation extends OperationIdentity {
  readonly schemaVersion: 1;
  readonly source: "api_read" | "mutation_reply" | "verified_webhook";
  readonly observedAt: number;
  readonly effectiveAt: number;
  readonly ids: Readonly<Record<string, string>>;
  readonly resource: "payment" | "refund" | "subscription" | "plan" | "adjustment";
  readonly outcome: ObservationOutcome;
  /** Individual posted return of refund funds, authenticated by the provider reader. */
  readonly refundReturnId?: string;
  readonly nextAction: "none" | "verify" | "customer_action" | "review";
  readonly reason: "confirmed" | "processing" | "customer_action" | "declined" | "unknown_status" | "incompatible_schema" | "scope_mismatch" | "amount_mismatch";
  readonly amount?: CanonicalMoney;
  readonly fee?: CanonicalMoney;
  readonly billingPeriod?: { readonly start: number; readonly end: number };
  readonly webhookVersion?: string;
  readonly unknownStatusDigest?: string;
}

/** Separate collection, trial and renewal observations; no zero invoice is payment proof. */
export type BillingFact =
  | { readonly kind: "payment"; readonly evidence: Observation }
  | { readonly kind: "trial"; readonly evidence: Observation; readonly customerId: string; readonly subscriptionId: string; readonly itemId: string; readonly planRevision: string; readonly trialEnd: number }
  | { readonly kind: "renewal"; readonly evidence: Observation; readonly invoiceId: string; readonly subscriptionId: string; readonly collection: "paid" | "failed" | "pending" };

/** Signing policy is separate from API credentials; current header always takes precedence. */
export type PaystackSigningPolicy = { readonly mode: "current"; readonly previousValidUntil?: number } |
  { readonly mode: "legacy_api_secret"; readonly acknowledgedUnmigratedEndpoint: true };

/** HTTP endpoints admitted by a capability, using whole-segment :id placeholders. */
export interface ProviderEndpoint {
  readonly method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
  readonly path: string;
}

/** Internal capability manifest: only explicitly verified operation combinations are eligible. */
export interface Capability {
  readonly operation: ProviderOperation;
  readonly region: string;
  readonly method: PaymentMethod;
  readonly currency: CanonicalMoney["currency"];
  readonly minMinor: bigint;
  readonly maxMinor: bigint;
  readonly apiVersion: string;
  readonly endpoints: readonly ProviderEndpoint[];
}

/** Common request fields; adapter-specific wire fields stay within each adapter. */
export interface ProviderRequest extends OperationIdentity {
  readonly operation: ProviderOperation;
  readonly region: string;
  readonly method: PaymentMethod;
  readonly amount: CanonicalMoney;
  readonly plan?: { readonly revision: string; readonly amount: CanonicalMoney };
  readonly nativeTrial?: boolean;
  readonly originalChargeId?: string;
  readonly subscriptionId?: string;
  readonly resourceId?: string;
  readonly requestDigest?: string;
  readonly providerRequestKey?: string;
  readonly operationId?: string;
}

/** Result from an adapter operation: observations may require lookup rather than settlement. */
/** Verified intake classification is separate from the adapter's financial/local-correlation result.
 * Only a fully scoped, authenticated unsupported envelope may be retained without a lookup hint.
 */
export type WebhookIntake =
  | { readonly kind: "lookup" }
  | { readonly kind: "unsupported"; readonly scope: ProviderScope; readonly webhookVersion: string; readonly effectiveAt: number };

export interface ProviderResult {
  readonly webhookIntake?: WebhookIntake;
  readonly observations: readonly Observation[];
  readonly billingFacts?: readonly BillingFact[];
  readonly hostedUrl?: string;
  /** Expiry-bound initiation evidence, not a capture or permission to release a URL. Absent on legacy replies and reads. */
  readonly checkoutInitiation?: Readonly<{sessionId:string; expiresAt:number}>;
  readonly cursor?: string;
  readonly reviewRequired?: true;
}

/** Operation-specific request discriminant prevents accidental use of another operation. */
export type RequestFor<T extends ProviderOperation> = ProviderRequest & { readonly operation: T };

/** Internal adapter surface. No persistence or settlement authority is granted here. */
export interface ProviderAdapter {
  readonly scope: ProviderScope;
  readonly capabilities: readonly Capability[];
  verifyCredentials(): Promise<ProviderScope>;
  initializeCheckout(request: RequestFor<"initializeCheckout">): Promise<ProviderResult>;
  verifyPayment(request: RequestFor<"verifyPayment">): Promise<ProviderResult>;
  createRefund(request: RequestFor<"createRefund">): Promise<ProviderResult>;
  getRefund(request: RequestFor<"getRefund">): Promise<ProviderResult>;
  retryRefund?(request: RequestFor<"retryRefund">): Promise<ProviderResult>;
  listBanks?(request: RequestFor<"listBanks">): Promise<ProviderResult>;
  syncPlan(request: RequestFor<"syncPlan">): Promise<ProviderResult>;
  getSubscription(request: RequestFor<"getSubscription">): Promise<ProviderResult>;
  cancelSubscription(request: RequestFor<"cancelSubscription">): Promise<ProviderResult>;
  extendTrial?(request: RequestFor<"extendTrial">): Promise<ProviderResult>;
  listAdjustments?(request: RequestFor<"listAdjustments">): Promise<ProviderResult>;
  parseAndVerifyWebhook(raw: Uint8Array, headers: Headers): Promise<ProviderResult>;
}


const idString = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_:.\-]{0,127}$/);
const instant = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const moneySchema = z.object({
  kind: z.literal("canonical_money"), amountMinor: z.bigint().min(0n).max(MAX_PG_BIGINT),
  currency: z.enum(Object.keys(CURRENCY_EXPONENTS) as [CanonicalMoney["currency"], ...CanonicalMoney["currency"][]])
}).strict();
const resourceIdKey = z.enum(["payment", "charge", "intent", "session", "subscription", "item", "invoice", "refund", "plan", "adjustment", "customer", "event", "transaction"]);
const observationSchema = z.object({
  schemaVersion: z.literal(1),
  provider: z.enum(["stripe", "paystack", "flutterwave"]),
  merchantRef: idString, environment: z.enum(["test", "live"]), apiVersion: idString,
  reference: idString, source: z.enum(["api_read", "mutation_reply", "verified_webhook"]),
  observedAt: instant, effectiveAt: instant, ids: z.partialRecord(resourceIdKey, idString),
  resource: z.enum(["payment", "refund", "subscription", "plan", "adjustment"]),
  refundReturnId: z.string().regex(/^txn_[a-zA-Z0-9]+$/).max(255).optional(),
  outcome: z.enum(["verified_reversal", "verified_success", "pending", "action_required", "rejected", "unknown", "mismatch"]),
  nextAction: z.enum(["none", "verify", "customer_action", "review"]),
  reason: z.enum(["confirmed", "processing", "customer_action", "declined", "unknown_status", "incompatible_schema", "scope_mismatch", "amount_mismatch"]),
  amount: moneySchema.optional(), fee: moneySchema.optional(),
  billingPeriod: z.object({ start: instant, end: instant }).refine(p => p.end > p.start).optional(),
  webhookVersion: idString.optional(), unknownStatusDigest: z.string().regex(/^[a-f0-9]{64}$/).optional()
}).strict();

/** Preserve an unknown enum's fingerprint for correlation without copying untrusted provider text into diagnostics. */
export function unknownStatusDigest(status: string): string {
  return createHash("sha256").update(status).digest("hex");
}

/** Trusted expected resource and known provider bindings for observations not tied to a route.
 * For financial success supply approved principal and currency. Refunds also need the original charge;
 * Flutterwave requires a known refund ID or uniquely reconciled ID established by the adapter.
 */
export interface ObservationExpectation extends OperationIdentity {
  readonly resource: Observation["resource"];
  readonly amount?: CanonicalMoney;
  readonly ids?: Readonly<Partial<Record<z.infer<typeof resourceIdKey>, string>>>;
}

// Identity-only callers can report uncertainty, but success requires a trusted resource expectation.
type CorrelationTarget = OperationIdentity & Partial<Pick<ProviderRequest,
  "operation" | "amount" | "resourceId" | "originalChargeId" | "subscriptionId"> & ObservationExpectation>;

function operationResource(operation: ProviderOperation | undefined): Observation["resource"] | undefined {
  switch (operation) {
    case "initializeCheckout": case "verifyPayment": return "payment";
    case "createRefund": case "getRefund": case "retryRefund": return "refund";
    case "getSubscription": case "cancelSubscription": case "extendTrial": return "subscription";
    case "syncPlan": return "plan";
    case "listAdjustments": return "adjustment";
    default: return undefined;
  }
}

function equalMoney(a: CanonicalMoney, b: CanonicalMoney): boolean {
  return a.kind === b.kind && a.amountMinor === b.amountMinor && a.currency === b.currency;
}

function validState(evidence: Observation): boolean {
  const action = { verified_reversal: "none", verified_success: "none", pending: "verify", action_required: "customer_action",
    rejected: "none", unknown: "review", mismatch: "review" } as const;
  const reason = { verified_reversal: "confirmed", verified_success: "confirmed", pending: "processing", action_required: "customer_action",
    rejected: "declined", unknown: "unknown_status", mismatch: "scope_mismatch" } as const;
  return evidence.nextAction === action[evidence.outcome] && (evidence.reason === reason[evidence.outcome] ||
    (evidence.outcome === "mismatch" && (evidence.reason === "incompatible_schema" || evidence.reason === "amount_mismatch")));
}

function hasPaymentId(observation: Observation): boolean {
  // A Stripe Checkout Session alone is not proof of collected money.
  return !!(observation.ids.payment || (observation.provider === "stripe"
    ? observation.ids.intent || observation.ids.charge : observation.ids.transaction));
}

/** Validate normalized facts against trusted routed terms or an explicit expectation.
 * The optional amount argument must agree with the routed/explicit amount when both are present.
 * Incomplete or contradictory evidence is quarantined, with no untrusted IDs or money returned.
 */
export function correlateObservation(observation: Observation, expected: CorrelationTarget, expectedWebhookVersion?: string, expectedAmount?: CanonicalMoney): Observation {
  const parsed = observationSchema.safeParse(observation);
  const routedResource = operationResource(expected.operation);
  const resource = routedResource ?? expected.resource;
  const principal = expected.amount ?? expectedAmount;
  const financial = parsed.success && (observation.resource === "payment" || observation.resource === "refund");
  const success = parsed.success && observation.outcome === "verified_success";
  const scopeMatches = parsed.success && observation.provider === expected.provider &&
    observation.merchantRef === expected.merchantRef && observation.environment === expected.environment &&
    observation.apiVersion === expected.apiVersion && observation.reference === expected.reference;
  const amountMatches = !(expected.amount && expectedAmount && !equalMoney(expected.amount, expectedAmount)) &&
    (principal === undefined
      ? !(financial && success)
      : moneySchema.safeParse(principal).success && (!financial || !success || principal.amountMinor > 0n) &&
        (parsed.success && (observation.amount === undefined ? !(financial && success) : equalMoney(observation.amount, principal))));
  const knownIds = { ...expected.ids };
  let bindingsMatch = z.partialRecord(resourceIdKey, idString).safeParse(knownIds).success;
  // A routed primary resource ID uses the normalized resource role. More specific IDs belong in ids.
  for (const [role, id] of [[resource, expected.resourceId], ["charge", expected.originalChargeId],
    ["subscription", expected.subscriptionId]] as const) {
    if (id === undefined) continue;
    if (!role || !idString.safeParse(id).success || (knownIds[role] !== undefined && knownIds[role] !== id)) {
      bindingsMatch = false;
      continue;
    }
    knownIds[role] = id;
  }
  bindingsMatch &&= parsed.success && Object.entries(knownIds).every(([role, id]) => observation.ids[role] === id);
  // Charge + amount alone cannot identify an individual Flutterwave refund.
  const refundProven = parsed.success && !!(observation.ids.refund && knownIds.charge && observation.ids.charge === knownIds.charge &&
    (observation.provider !== "flutterwave" || knownIds.refund));
  // Only a scoped read of an already identified refund can establish a return of funds.
  const returnMatches = parsed.success && (observation.outcome === "verified_reversal"
    ? observation.provider === "stripe" && observation.source === "api_read" &&
      observation.resource === "refund" && resource === "refund" && !!observation.refundReturnId &&
      !!knownIds.refund && !!knownIds.charge && !!observation.amount && !!principal && principal.amountMinor > 0n
    : observation.refundReturnId === undefined);
  const compatible = parsed.success && returnMatches && validState(observation) &&
    !(routedResource && expected.resource && routedResource !== expected.resource) &&
    !(expected.operation !== undefined && routedResource === undefined && financial && success) &&
    (resource === undefined ? !success : resource === observation.resource) &&
    (observation.source !== "verified_webhook" || (expectedWebhookVersion !== undefined && observation.webhookVersion === expectedWebhookVersion)) &&
    // Flutterwave v3 webhooks only trigger verification; a terminal claim could release reserved funds.
    !(observation.provider === "flutterwave" && observation.source === "verified_webhook" && (success || observation.outcome === "rejected")) &&
    (!success || (observation.resource === "payment" ? hasPaymentId(observation) :
      observation.resource === "refund" ? refundProven : !!observation.ids[observation.resource]));
  if (!scopeMatches || !compatible || !amountMatches || !bindingsMatch || observation.outcome === "mismatch") {
    // Use the expected resource instead of the untrusted resource kind, even if the latter parsed.
    return { provider: expected.provider, merchantRef: expected.merchantRef, environment: expected.environment,
      apiVersion: expected.apiVersion, reference: expected.reference, schemaVersion: 1,
      source: parsed.success ? observation.source : "api_read", resource: resource ?? "payment",
      observedAt: parsed.success ? observation.observedAt : 0, effectiveAt: parsed.success ? observation.observedAt : 0,
      ids: {}, outcome: "mismatch", nextAction: "review", reason: parsed.success && (!scopeMatches || !bindingsMatch) ? "scope_mismatch" :
        parsed.success && !amountMatches ? "amount_mismatch" : parsed.success && observation.outcome === "mismatch" && validState(observation) ? observation.reason : "incompatible_schema" };
  }
  return observation;
}

/** Select signing scheme before verification; a present current header never falls back to legacy. */
export function paystackSigningScheme(policy: PaystackSigningPolicy, currentHeaderPresent: boolean): "current" | "legacy" | "reject" {
  if (currentHeaderPresent) return "current";
  return policy.mode === "legacy_api_secret" && policy.acknowledgedUnmigratedEndpoint ? "legacy" : "reject";
}

/** A failed renewal is not proof of lost prior paid coverage or a scheduled retry. */
export function failedRenewal(evidence: Observation, invoiceId: string, subscriptionId: string): BillingFact {
  if (!observationSchema.safeParse(evidence).success || !validState(evidence) || evidence.outcome !== "rejected" ||
      (evidence.resource !== "payment" && evidence.resource !== "subscription") ||
      (evidence.source !== "api_read" && !(evidence.provider !== "flutterwave" && evidence.source === "verified_webhook" && evidence.webhookVersion)) ||
      !idString.safeParse(invoiceId).success || !idString.safeParse(subscriptionId).success ||
      evidence.ids.invoice !== invoiceId || evidence.ids.subscription !== subscriptionId) throw invalid();
  return { kind: "renewal", evidence, invoiceId, subscriptionId, collection: "failed" };
}

/** Require matching, finite trial facts from a verified subscription, not a zero-dollar invoice. */
export function stripeTrialFact(evidence: Observation, actual: { customerId: string; subscriptionId: string; itemIds: readonly string[];
  planRevision: string; status: string; trialEnd: number }, intended: { customerId: string; subscriptionId: string; itemId: string; planRevision: string; trialEnd: number }): BillingFact {
  if (!observationSchema.safeParse(evidence).success || !validState(evidence) || evidence.provider !== "stripe" || evidence.resource !== "subscription" || evidence.source !== "api_read" ||
    evidence.outcome !== "verified_success" || actual.status !== "trialing" || actual.customerId !== intended.customerId ||
    actual.subscriptionId !== intended.subscriptionId || evidence.ids.subscription !== intended.subscriptionId ||
    evidence.ids.customer !== intended.customerId || evidence.ids.item !== intended.itemId ||
    ![intended.customerId, intended.subscriptionId, intended.itemId, intended.planRevision].every(id => idString.safeParse(id).success) ||
    actual.itemIds.length !== 1 || actual.itemIds[0] !== intended.itemId ||
    actual.planRevision !== intended.planRevision || actual.trialEnd !== intended.trialEnd ||
    !instant.safeParse(actual.trialEnd).success || actual.trialEnd <= evidence.observedAt) throw invalid();
  return { kind: "trial", evidence, customerId: intended.customerId, subscriptionId: intended.subscriptionId,
    itemId: intended.itemId, planRevision: intended.planRevision, trialEnd: intended.trialEnd };
}

/** Internal Stage 2 synthetic one-shot dispatch only; no live adapter or public API uses this contract. */
export type ConversionSend = Readonly<{
  attemptId:string;paymentId:string;commandId:string;reference:string;requestKey:string;
  projectId:string;environment:"test";accountId:string;merchantRef:string;remoteCustomerId:string;
  credentialVersion:number;providerPlanId:string;amountMinor:string;currency:string;
  route:Readonly<{method:"card";region:string;apiVersion:string}>;trialEnd:string;captureBy:string;activationCeiling:string;dispatchBy:string;
  noRecurringDebits:true;
}>;

/** Only an injected synthetic capability can be configured. No adapter, URL, credential bytes or retry. */
export interface SyntheticConversionProvider {
  readonly kind:"synthetic-trial-conversion-v1";
  readonly noFutureDebits:true;
  readonly qualification:Readonly<{projectId:string;accountId:string;merchantRef:string;credentialVersion:number;
    method:"card";region:string;apiVersion:string}>;
  send(input:ConversionSend):Promise<void>;
}

/** Authenticated synthetic first-invoice graph. Each edge is independently read by the
 * qualified transport; neither invoice metadata nor an initialization ACK is proof. */
export interface ConversionCaptureGraph {
  kind:"captured_first_invoice";
  scope:{projectId:string;environment:"test";accountId:string;merchantRef:string;provider:"stripe";apiVersion:string};
  session:{id:string;reference:string;requestKey:string;customerId:string;subscriptionId:string};
  subscription:{id:string;customerId:string;itemId:string;noFutureDebits:true};
  item:{id:string;subscriptionId:string;providerPlanId:string;quantity:1};
  invoice:{id:string;subscriptionId:string;customerId:string;itemId:string;intentId:string;reason:"subscription_create";paid:true;prorated:false;amountMinor:string;currency:string;periodStart:string;periodEnd:string};
  intent:{id:string;invoiceId:string;customerId:string;chargeId:string};
  charge:{id:string;intentId:string;customerId:string;captured:true;amountMinor:string;currency:string;capturedAt:string};
}
/** The same independently authenticated money graph, but coverage is not yet proven.
 * Supplied dates are hints only; no billing interval may be created from this variant. */
export type ConversionCapturePendingCoverage = Omit<ConversionCaptureGraph,"kind"|"invoice"> & {
  kind:"captured_first_invoice_pending_coverage";
  invoice:Omit<ConversionCaptureGraph["invoice"],"periodStart"|"periodEnd"> & {periodStart?:string;periodEnd?:string};
};
export type ConversionCaptureProof = ConversionCaptureGraph|ConversionCapturePendingCoverage;
/** Independently authenticated terminal first-collection failure, not an ACK,
 * a status notification, an action-required intent, or a reference-only miss.
 * An irrevocably void first invoice and canceled intent establish zero funds
 * for this observation. Later independently authenticated money still wins
 * the financial correction path; no retry/dispatch authority is conveyed. */
export type ConversionNoncaptureFailure = {
  kind:"verified_noncapture_failure";attemptId:string;
  scope:ConversionCaptureGraph["scope"];session:ConversionCaptureGraph["session"];
  subscription:ConversionCaptureGraph["subscription"];item:ConversionCaptureGraph["item"];
  invoice:Omit<ConversionCaptureGraph["invoice"],"paid"|"periodStart"|"periodEnd"> &
    {paid:false;state:"void";amountPaidMinor:"0"};
  intent:Omit<ConversionCaptureGraph["intent"],"chargeId"> &
    {chargeId:null;status:"canceled";amountReceivedMinor:"0"};
  terminalAt:string;
};
export type ConversionReadProof = ConversionCaptureProof|ConversionNoncaptureFailure;
export interface ConversionReadCredential {
  binding:{projectId:string;environment:"test";accountId:string;provider:"stripe";merchantRef:string};
  purpose:"api";version:number;source:"environment"|"vault";status:"verified";verifiedAt:string;expiresAt:string;
}
export interface ConversionReadRequest {
  projectId:string;environment:"test";accountId:string;merchantRef:string;reference:string;requestKey:string;
  attemptId:string;remoteCustomerId:string;providerPlanId:string;amountMinor:string;currency:string;
  route:Readonly<{method:"card";region:string;apiVersion:string}>;
  dispatchCredentialVersion:number;
}
export interface SyntheticConversionReader {
  readonly kind:"synthetic-trial-conversion-read-v1";
  readonly noFutureDebits:true;
  readonly credential:ConversionReadCredential;
  readonly qualification:ConversionReadRequest["route"];
  read(request:Readonly<ConversionReadRequest>,hint:Readonly<Record<string,string>>|undefined,budget:{deadline:number;signal:AbortSignal}):
    Promise<ConversionReadProof|{kind:"pending"|"review"}>;
}
