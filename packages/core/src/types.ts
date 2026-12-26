/** Public DTO type boundary. Import types only; no runtime dependencies. */
export type ProviderId = "stripe" | "paystack" | "flutterwave";
export type Environment = "test" | "live";

/**
 * Outcome certainty for a failed or interrupted operation.
 * Callers must never issue a fresh financial send unless the failure proves no effect was applied
 * and the operation itself is explicitly marked retryable.
 */
export type ErrorOutcome = "not_applied" | "in_progress" | "unknown";

/**
 * Safe next action a caller or host application may take after an error.
 * Exhaustive consumers switch on `code` or `nextAction` rather than parsing English prose.
 */
export type ErrorNextAction =
  | "resolve_conflict"
  | "wait_or_check_status"
  | "fix_input"
  | "retry_same_operation"
  | "reconcile_operation";

/**
 * Fixed allowlist of optional non-sensitive context attached to a safe error representation.
 */
export interface SafeErrorContext {
  readonly provider?: ProviderId;
  readonly environment?: Environment;
}

/**
 * Per-code allowlisted error contract binding each code to its safe recovery semantics.
 * Contradictory combinations (such as `OUTCOME_UNKNOWN` with `retryable: true`) are unrepresentable.
 */
export interface SafeErrorByCode {
  readonly IDEMPOTENCY_CONFLICT: SafeErrorContext & {
    readonly code: "IDEMPOTENCY_CONFLICT";
    readonly message: string;
    readonly outcome: "not_applied";
    readonly retryable: false;
    readonly nextAction: "resolve_conflict";
  };
  readonly IDEMPOTENCY_IN_PROGRESS: SafeErrorContext & {
    readonly code: "IDEMPOTENCY_IN_PROGRESS";
    readonly message: string;
    readonly outcome: "in_progress";
    readonly retryable: false;
    readonly nextAction: "wait_or_check_status";
  };
  readonly SESSION_EXPIRED: SafeErrorContext & {
    readonly code: "SESSION_EXPIRED";
    readonly message: string;
    readonly outcome: "unknown";
    readonly retryable: false;
    readonly nextAction: "wait_or_check_status";
  };
  readonly IDEMPOTENCY_KEY_REQUIRED: SafeErrorContext & {
    readonly code: "IDEMPOTENCY_KEY_REQUIRED";
    readonly message: string;
    readonly outcome: "not_applied";
    readonly retryable: false;
    readonly nextAction: "fix_input";
  };
  readonly VALIDATION_ERROR: SafeErrorContext & {
    readonly code: "VALIDATION_ERROR";
    readonly message: string;
    readonly outcome: "not_applied";
    readonly retryable: false;
    readonly nextAction: "fix_input";
  };
  readonly UNSUPPORTED_CAPABILITY: SafeErrorContext & {
    readonly code: "UNSUPPORTED_CAPABILITY";
    readonly message: string;
    readonly outcome: "not_applied";
    readonly retryable: false;
    readonly nextAction: "fix_input";
  };
  readonly TRANSACTION_ROLLBACK: SafeErrorContext & {
    readonly code: "TRANSACTION_ROLLBACK";
    readonly message: string;
    readonly outcome: "not_applied";
    readonly retryable: true;
    readonly nextAction: "retry_same_operation";
  };
  readonly OUTCOME_UNKNOWN: SafeErrorContext & {
    readonly code: "OUTCOME_UNKNOWN";
    readonly message: string;
    readonly outcome: "unknown";
    readonly retryable: false;
    readonly nextAction: "reconcile_operation";
  };
  readonly INTERNAL_ERROR: SafeErrorContext & {
    readonly code: "INTERNAL_ERROR";
    readonly message: string;
    readonly outcome: "unknown";
    readonly retryable: false;
    readonly nextAction: "reconcile_operation";
  };
}

/**
 * Stable machine-readable error codes shared across foundation primitives, core, and dashboard DTOs.
 */
export type RooqxErrorCode = keyof SafeErrorByCode;

/**
 * Allowlisted, serializable error representation safe for logs, API responses, and diagnostics.
 */
export type SafeError<TCode extends RooqxErrorCode = RooqxErrorCode> =
  SafeErrorByCode[TCode];

/** Exact whole minor units; the currency table admits only these ISO codes. */
export type Currency = "EUR"|"GBP"|"GHS"|"ISK"|"JPY"|"KES"|"KWD"|"NGN"|"UGX"|"USD"|"XOF"|"ZAR";
export type CustomerSource = { customerId:string; customer?:never } |
  { customerId?:never; customer:{externalId:string; email:string} };
export interface CommandIdentity { idempotencyKey?:string; idempotencyHeader?:string }
export interface OrderLine {
  lineId:string; sku?:string; productRef?:string; quantity:number;
  unitAmountMinor:number; discountMinor:number; taxMinor:number;
}
export interface SimpleOrderReference {
  reference:string; revision:number; reservationExpiresAt?:Date;
  lineItems?:never; shippingMinor?:never; shippingTaxMinor?:never;
}
export type OrderReference = SimpleOrderReference |
  {reference:string;revision:number;reservationExpiresAt?:Date;lineItems:readonly OrderLine[];shippingMinor:number;shippingTaxMinor:number};
type CheckoutCommon = CustomerSource & CommandIdentity & {
  provider?:ProviderId; presentation?:"hosted_page"|"redirect"|"custom";
  successUrl:string; cancelUrl:string; metadata?:Readonly<{correlationId?:string}>;
};
export type CheckoutInput = CheckoutCommon & (
  | {mode:"payment"; order:OrderReference; amountMinor:number; currency:Currency; features?:readonly string[]; packId?:never; creditAmount?:never; planId?:never; trialDays?:never}
  | {mode:"credits"; order:SimpleOrderReference; features?:never; packId:string; amountMinor?:never; currency?:never; creditAmount?:never; planId?:never; trialDays?:never}
  | {mode:"credits"; order:SimpleOrderReference; features?:never; packId?:never; amountMinor:number; currency:Currency; creditAmount:number; planId?:never; trialDays?:never}
  | {mode:"subscription"; order:SimpleOrderReference; features?:never; planId:string; trialDays?:number; packId?:never; amountMinor?:never; currency?:never; creditAmount?:never}
);
export interface CheckoutCreated {
  sessionId:string; checkoutUrl:string; provider:ProviderId;
  /** Merchant order reference; a provider attempt reference is assigned at protected start. */
  reference:string;
  /** Present only for an authorized server-side redirect initiation. Pending is not payment proof. */
  start?:CheckoutStartResult;
}
export type CheckoutStartResult = {state:"redirect";url:string}|{state:"pending"};
/** Browser-safe presentation. Never use this state to fulfill an order. */
export interface CheckoutPresentation {
  state:"ready"|"pending"|"completed"|"expired"|"cancelled";
  amountMinor:string;currency:Currency;brand:string;
  creditUnits?:string;items?:readonly {label:string;quantity:number;unitAmountMinor:string;discountMinor:string;taxMinor:string}[];
  shippingMinor?:string;shippingTaxMinor?:string;
  /** Submit only this proof by POST to this exact same-origin path. */
  form?:{action:string;proof:string};
}
/** Lookup keys from the scoped core session, not supplied by the browser. */
export interface CheckoutApprovalLookup {
  projectId:string;environment:Environment;customerId:string;orderReference:string;orderRevision:number;sessionId:string;
}
/** Current host-owned, independently persisted quote and reservation. The host
 * must fence replacement, cancellation and reservation changes while in use. */
export interface CheckoutApproval extends CheckoutApprovalLookup {
  actorId:string;commandKey:string;mode:"payment"|"credits";
  amountMinor:string;currency:Currency;terms:unknown;reservationExpiresAt:Date|null;
  account:ProviderAccount;successUrl:string;cancelUrl:string;
  presentation:"hosted_page"|"custom"|"redirect";
}
/** Test-only first-send qualification from the installation owner, not from
 * a checkout request. Does not qualify any live or sandbox rail. */
export interface SyntheticCheckoutQualification {
  account:ProviderAccount;credentialVersion:number;credentialSource:"environment"|"vault";
  /** Independent credential evidence from the synthetic installation owner. */
  credentialEvidence:{binding:ProviderAccount&{projectId:string;environment:"test"};purpose:"api";version:number;source:"environment"|"vault";status:"verified"};
  method:"card"|"bank_transfer"|"direct_debit"|"mobile_money";region:string;apiVersion:string;
  currency:Currency;minMinor:string;maxMinor:string;validUntil:string;origins:readonly string[];
  endpoints:readonly {method:"GET"|"POST"|"PUT"|"DELETE"|"PATCH";path:string}[];
}
/** Narrow, committed first-send envelope. No customer contact, bearer URL,
 * form proof, feature grants or merchant credentials are passed here. */
export interface SyntheticCheckoutSend {
  projectId:string;environment:"test";account:ProviderAccount;credentialVersion:number;
  reference:string;amountMinor:string;currency:Currency;requestHash:string;
  method:SyntheticCheckoutQualification["method"];region:string;apiVersion:string;
  successUrl:string;cancelUrl:string;deadline:Date;
}
export interface SyntheticCheckoutResponse {
  remoteSessionId:string;remoteIntentId?:string;remoteItemId?:string;url:string;expiresAt:Date;
}
/** Explicit server installation boundary; disabled by default. Use only with
 * synthetic transport and an independent durable nonce journal. No raw DB
 * authority is exposed. The host must hold its persisted approval lock until
 * use resolves and must not retry use. Never construct from request data. */
export interface CheckoutStartBinding {
  kind:"synthetic-checkout-v1";projectId:string;environment:"test";installationId:string;readinessNonce:string;
  brand:string;qualification:SyntheticCheckoutQualification;
  withApproval(lookup:Readonly<CheckoutApprovalLookup>,use:(approval:CheckoutApproval|null)=>Promise<void>):Promise<void>;
  send(request:Readonly<SyntheticCheckoutSend>,signal:AbortSignal):Promise<SyntheticCheckoutResponse>;
  reserveNonce(keyFingerprint:string,nonce:Uint8Array):Promise<boolean>;
  isTempKeyActive():boolean;
}
export interface Receipt {
  id:string; projectId:string; environment:Environment; customerId:string;
  orderReference:string; orderRevision:number; paymentId:string; amountMinor:number; currency:Currency;
  issuedAt:Date;
}
export type SessionInput = {customerId:string; sessionId:string; orderReference:string; orderRevision:number};
export interface CheckoutSession {
  sessionId:string; state:"pending"|"completed"|"expired"|"cancelled"; receipt:Receipt|null;
}
export interface CustomerInput {customerId:string}
export type CreditMutation = CustomerInput & CommandIdentity & {units:number; reason:string};
export type CreditGrant = CreditMutation & {expiresAt?:Date};
export interface CreditBalance {available:number; expired:number; held:number}
export interface CreditEntry {groupId:string; sequence:string; units:number; reason:string; kind:string; at:Date}
export interface PageInput {cursor?:string; limit?:number}
export interface Page<T> {items:readonly T[]; nextCursor:string|null}
export type TrialStartInput = CustomerInput & CommandIdentity & {planId:string} &
  ({days:number; end?:never}|{end:Date; days?:never}|{days?:never;end?:never});
export type SubscriptionInput = CustomerInput & {subscriptionId:string};
export type TrialExtensionInput = SubscriptionInput & CommandIdentity & {end:Date;reason:string};
export type CancelInput = SubscriptionInput & CommandIdentity & {reason:string; mode?:"period_end"|"immediate"};
export interface Subscription {
  subscriptionId:string; state:"incomplete"|"trialing"|"active"|"past_due"|"paused"|"canceled"|"expired";
  planKey:string; hasAccess:boolean; autoRenew:boolean; trialEnd:Date|null; paidThrough:Date|null; cancelAt:Date|null;
  coverageKind:"paid"|"grace"|"trial"|"none";
}
export type RefundInput = CustomerInput & CommandIdentity & {
  paymentId:string; reason:string; amountMinor?:number; revokeCredits?:boolean;
} & ({items?:never;shippingMinor?:never;shippingTaxMinor?:never}|
 {items:readonly {lineId:string;quantity:number}[];shippingMinor?:number;shippingTaxMinor?:number});
export interface RefundResult {
  id:string; paymentId:string; amountMinor:number; currency:Currency;
  status:"pending"|"sending"|"processing"|"uncertain"|"needs_attention"|"succeeded"|"failed"|"reversed";
}
export interface PlanConfig {
  amountMinor:number; currency:Currency; interval:"day"|"week"|"month"|"year"; entitlements:readonly string[]; trialDays?:number;
}
export interface PackConfig {
  amountMinor:number; currency:Currency; creditAmount:number; expiresInDays?:number; reversalPolicy?:"proportional"|"retain";
}
/** Previously verified account in the installed database, not a client-selectable credential. */
export interface ProviderAccount {provider:ProviderId; accountId:string; merchantRef:string}
export interface AuthorityRequest {
  operation:string; projectId:string; environment:Environment; identity:Readonly<CustomerSource>;
  /** Validated request snapshot. The server must compare it to authorized persisted business intent. */
  intent:unknown;
}
export interface AuthorityResult {actorId:string; projectId:string; environment:Environment; identity:CustomerSource}
/** Redacted summary of the installed common recovery service, not financial evidence. */
export interface RecoverySummary {
  processed:number; healed:number; skipped:number; remaining:number|null; durationMs:number; partialFailures:number;
}
/** Trusted installation binding. Construct only from the already installed scoped
 * recovery service, with its independent transport, restore and cleanup authority.
 * The SDK neither creates that authority nor owns the bound service's lifecycle. */
export interface RecoveryBinding {
  projectId:string; environment:Environment; installationId:string; readinessNonce:string;
  reconcile(signal:AbortSignal):Promise<RecoverySummary>;
}
/** Host-only configuration. No SDK method or callback belongs in a browser bundle. */
export interface PayConfig {
  environment:Environment; deployment?:"local"|"deployed"; database?:string|{query(...args:never[]):unknown;connect():unknown};
  schema?:string; referencePrefix?:string; appOrigin?:string; allowedDestinations?:readonly string[];
  projectId:string;
  /** Verify authenticated ownership and exact business terms on every call, including retries. */
  authorize(request:AuthorityRequest):Promise<AuthorityResult|null>|AuthorityResult|null;
  /** Server lookup confirms the exact external identity and contact; email alone is never identity. */
  resolveCustomer?(externalId:string):Promise<{externalId:string;email:string}|null>|{externalId:string;email:string}|null;
  providers?:readonly ProviderAccount[];
  /** Configured qualified adapter from a provider subpath; only raw verified intake is mounted.
   * The host must enforce distributed admission and bind it to the registered account. */
  webhooks?:readonly {provider:ProviderId;adapter:object;admit(request:Request):Promise<boolean>}[];
  routing?:{byCurrency?:Partial<Record<Currency,ProviderId>>;fallback?:ProviderId};
  plans?:Readonly<Record<string,PlanConfig>>;
  /** Pin each eligible plan to the verified installed immutable revision, not the latest row. */
  planRevisions?:Readonly<Record<string,string>>; packs?:Readonly<Record<string,PackConfig>>;
  vault?:{enabled:boolean}; security?:{checkoutSigningKey?:string|Uint8Array;tempDataEncryptionKey?:string|Uint8Array};
  cron?:{enabled:boolean}; vercelCron?:{enabled:boolean};
  /** Required when either scheduler is enabled; must match the exact current installation epoch. */
  recovery?:RecoveryBinding;
  admin?:{mode:"disabled"}|{mode:"embedded";authorize(request:unknown):unknown};
  checkout?:{pullVerifyOnStatus?:boolean};
  /** Explicit test-only protected checkout installation. Omission disables start and presentation. */
  checkoutStart?:CheckoutStartBinding;
  /** Dedicated, independent, 32-byte status admission key and trusted socket/proxy address. */
  status?:{rateKey:Uint8Array;clientIp(request:Request):string};
  hooks?:{onPaymentSucceeded?(receipt:Receipt):Promise<void>|void};
  /** Deployment must supply current installed privacy readiness, not an unverified restored scope. */
  privacy:{installationId:string;readinessNonce:string};
}
export type HttpHandler = (request:Request)=>Promise<Response>;
/** The Hono host supplies its own installed router; no framework runtime is bundled. */
export interface HonoMount {on(methods:string[],path:string,handler:(context:{req:{raw:Request}})=>Promise<Response>):unknown}
export interface Pay {
  checkout:{
    /** Prepare one authorized order revision. No charge occurs until protected start. */
    create(input:CheckoutInput):Promise<CheckoutCreated>;
    /** Read the capability-scoped summary and short-lived form proof for custom presentation. */
    presentation(token:string):Promise<CheckoutPresentation>;
    /** A server-only, ownership-checked receipt read; never use browser status to fulfill. */
    getSession(input:SessionInput):Promise<CheckoutSession>;
  };
  credits:{
    /** Grant positive non-purchase units once per command; core alone grants purchased units. */
    grant(input:CreditGrant):Promise<{groupId:string}>;
    /** Deduct atomically; insufficient funds reject without a partial debit. */
    deduct(input:CreditMutation):Promise<{groupId:string}>;
    getBalance(customerId:string):Promise<CreditBalance>;
    getHistory(input:CustomerInput & PageInput):Promise<Page<CreditEntry>>;
  };
  subscriptions:{
    startTrial(input:TrialStartInput):Promise<{subscriptionId:string}>;
    extendTrial(input:TrialExtensionInput):Promise<{status:"pending"|"completed"|"review"}>;
    get(input:SubscriptionInput):Promise<Subscription>;
    list(input:CustomerInput & PageInput):Promise<Page<Subscription>>;
    cancel(input:CancelInput):Promise<{status:"pending"|"completed"|"review"}>;
  };
  entitlements:{
    check(customerId:string,featureKey:string):Promise<boolean>;
    list(customerId:string):Promise<{features:readonly string[];spendableCredits:number}>;
  };
  refunds:{
    /** Reserve exact refundable capacity; pending does not mean provider success. */
    create(input:RefundInput):Promise<RefundResult>;
    get(input:CustomerInput & {paymentId:string;refundId:string}):Promise<RefundResult>;
    list(input:CustomerInput & {paymentId:string} & PageInput):Promise<Page<RefundResult>>;
  };
  nextHandler():Record<"GET"|"POST"|"PATCH"|"DELETE",HttpHandler>;
  honoHandler<T extends HonoMount>(app:T):T;
  nodeHandler():(req:unknown,res:unknown,next?:()=>void)=>void;
  /** Separate scheduled GET endpoint; never alias the protected POST route. */
  scheduledHandler():HttpHandler;
  /** Poll committed SDK receipt deliveries only; host must atomically deduplicate by receipt ID. */
  deliverHooks(signal?:AbortSignal):Promise<{delivered:number;failed:number;deadLetter:number}>;
  /** Idempotent shutdown; an injected pool remains the host's responsibility. */
  close():Promise<void>;
}
