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
/** Requests the independently installed checkout owner via its provisioned
 * local mTLS endpoint. This selector is not a grant or transport configuration. */
export interface InstalledCheckoutSelector {
  kind:"installed-stripe-checkout-v1";projectId:string;environment:"test";installationId:string;readinessNonce:string;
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
/** One server-enforced administration action shared by all HTTP mounts. */
export type AdminAction = "session"|"login"|"reauthenticate"|"logout"|"revokeSessions"|
  "customers"|"payments"|"subscriptions"|"balances"|"entitlements"|"timeline"|"backlog"|"health"|"credentials"|
  "refund"|"cancelSubscription"|"extendTrial"|"replayHook"|"adjustCredits"|"exceptionalRefund"|
  "retryBankDetails"|"resolveCase"|"exportData"|"validateCredential"|"replaceCredential"|"rotateCredential"|"revokeCredential";
export type AdminRole = "viewer"|"operator"|"owner";
/** Detached, scoped action details for the host's own authorization decision. */
export interface AdminAuthorizationContext {
  action:AdminAction; projectId:string; environment:Environment; input:Readonly<Record<string,unknown>>;
}
/** Only opaque, non-personal actor identifiers are permitted; the host verifies
 * its own session and current policy. Unix milliseconds for recent authentication. */
export interface AdminAuthority {
  authorized:true; actorId?:string; role?:AdminRole;
  permissions?:readonly AdminAction[];
  limits?:{refundMinor?:Partial<Record<Currency,string>>;trialEndBefore?:number};
  reauthenticatedAt?:number;
}
/** Trusted server transport metadata, not a parsed browser/proxy header.
 * Only a host that has verified the socket and configured proxy chain may supply this. */
export interface AdminNetwork {
  clientIp:string; host:string; secure:boolean;
}
/** Independently verified credential metadata; no secret material or raw provider response. */
export interface AdminCredentialEvidence {
  projectId:string;environment:Environment;accountId:string;provider:ProviderId;merchantRef:string;
  purpose:"api"|"signing";version:number;source:"environment"|"vault";status:"verified"|"revoked"|"unknown";
}
export interface AdminCredentialQuery {
  projectId:string;environment:Environment;accountId:string;provider:ProviderId;merchantRef:string;
  purpose:"api"|"signing";version?:number;
}
/** Configuration for the single server administration surface.
 * Embedded writes require a dedicated random 32-byte CSRF key and fresh host authorization.
 * Standalone reads ROOQX_ADMIN_SECRET from the environment; increment secretVersion on replacement.
 * A network resolver is only needed when the framework does not supply a trusted direct Node socket. */
export type AdminConfig = {mode:"disabled"}|{mode:"local_preview"}|
  {mode:"embedded";authorize(request:Request,context:AdminAuthorizationContext):unknown;csrfKey?:Uint8Array;
    credentialEvidence?(query:AdminCredentialQuery):Promise<readonly AdminCredentialEvidence[]>}|
  {mode:"standalone";secretVersion?:number;network?(request:Request):AdminNetwork|null;
    credentialEvidence?(query:AdminCredentialQuery):Promise<readonly AdminCredentialEvidence[]>};
/** Integer-string amounts and bounded cursor pages are safe for JSON consumers. */
export interface AdminPage<T> {items:T[];nextCursor:string|null}
export interface AdminSessionView {role:AdminRole;environment:Environment;csrf:string|null;expiresAt:string|null}
export interface AdminCommand {commandId:string;reason:"customer_request"|"duplicate"|"correction"|"operator_review"|"compromise"|"rotation"|"privacy_request"}
/** Admin JSON requests. All IDs are opaque UUIDv7; money is exact integer minor units.
 * No scope, actor, provider credential, destination or permission comes from these inputs. */
export interface AdminPageInput {cursor?:string;limit?:number}
export interface AdminCustomerPageInput extends AdminPageInput {id?:string;customerId?:string}
export interface AdminInputMap {
  session:Record<string,never>;login:{secret:string};reauthenticate:{secret:string};logout:Record<string,never>;revokeSessions:AdminCommand;
  customers:AdminPageInput&{id?:string};payments:AdminCustomerPageInput;subscriptions:AdminCustomerPageInput;
  balances:{customerId:string};entitlements:{customerId:string};
  timeline:AdminPageInput&{customerId:string;resourceId:string;kind:"payment"|"subscription"};
  backlog:Record<string,never>;health:Record<string,never>;credentials:AdminPageInput&{accountId?:string};
  refund:AdminCommand&{customerId:string;paymentId:string;amountMinor:string};
  exceptionalRefund:AdminInputMap["refund"]&{reverseUnits?:boolean};
  cancelSubscription:AdminCommand&{customerId:string;subscriptionId:string};
  extendTrial:AdminInputMap["cancelSubscription"]&{end:string};
  replayHook:AdminCommand&{deliveryKey:string};
  adjustCredits:AdminCommand&{customerId:string;direction:"up"|"down";units:string;expiresAt?:string};
  retryBankDetails:AdminCommand&{customerId:string;paymentId:string;refundId:string};
  resolveCase:AdminCommand&{customerId:string;paymentId:string;caseId:string;revision:string;disposition:"accepted_no_fulfillment"|"reviewed_no_change";evidenceRef:string};
  exportData:AdminCommand&{customerId:string;requestId:string};
  validateCredential:AdminCommand&{accountId:string;purpose:"api"|"signing";version?:number;customerId?:string;paymentId?:string};
  replaceCredential:AdminCommand&{accountId:string;purpose:"api"|"signing";version:number};
  rotateCredential:AdminInputMap["replaceCredential"];revokeCredential:AdminInputMap["replaceCredential"];
}
/** Minimal response contracts: no provider IDs, opaque bearer, personal fields or evidence payloads. */
export interface AdminCustomerView {id:string;createdAt:string;scrubbed:boolean}
export interface AdminPaymentView {id:string;customerId:string;amountMinor:string;currency:string;status:string;refundStatus:string;disputeStatus:string;createdAt:string;capturedAt:string|null}
export interface AdminSubscriptionView {id:string;customerId:string;state:string;trialEnd:string|null;paidThrough:string|null;cancelAt:string|null;autoRenew:boolean;revokedAt:string|null}
export interface AdminCredentialView {id:string;accountId:string;provider:ProviderId;purpose:string;source:"environment"|"vault";version:number;activatedAt:string|null;validUntil:string|null;revokedAt:string|null;disabled:boolean;hint:string}
export interface AdminResultMap {
  session:AdminSessionView;login:AdminSessionView;reauthenticate:AdminSessionView;logout:{status:"revoked"};revokeSessions:{status:"revoked"|"replayed"};
  customers:AdminPage<AdminCustomerView>;payments:AdminPage<AdminPaymentView>;subscriptions:AdminPage<AdminSubscriptionView>;
  balances:{available:string;expired:string;held:string};entitlements:{features:string[];capped:boolean;spendableCredits:string};
  timeline:AdminPage<{id:string;kind:string;observedAt:string}>;backlog:{kind:string;count:number;capped:boolean}[];
  health:{ready:true;lastSuccessfulJobAt:string|null};credentials:AdminPage<AdminCredentialView>;
  refund:{id:string;paymentId:string;amountMinor:string;currency:string;status:string};exceptionalRefund:AdminResultMap["refund"];
  cancelSubscription:{id:string;status:"completed"|"not_applied"};extendTrial:AdminResultMap["cancelSubscription"];
  replayHook:AdminResultMap["cancelSubscription"];resolveCase:AdminResultMap["cancelSubscription"];
  adjustCredits:{groupId:string;status:"completed"};
  validateCredential:{accountId:string;purpose:"api"|"signing";version:number;source:"environment"|"vault";hint:string;status:"eligible"};
  retryBankDetails:never;exportData:never;replaceCredential:never;rotateCredential:never;revokeCredential:never;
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
  admin?:AdminConfig;
  checkout?:{pullVerifyOnStatus?:boolean};
  /** Explicit test-only protected checkout installation. Omission disables start and presentation. */
  checkoutStart?:CheckoutStartBinding;
  /** Distinct offline owner selector; never combine with local synthetic start. */
  installedCheckout?:InstalledCheckoutSelector;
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
  /** Same server authorization and HTTP action map as the mounted admin routes. */
  adminHandler():HttpHandler;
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
