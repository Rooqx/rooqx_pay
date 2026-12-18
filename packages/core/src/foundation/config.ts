import crypto from "node:crypto";
import util, { types } from "node:util";
import { z } from "zod";
import type { Environment, ProviderId } from "../types";
import { RooqxError } from "./errors";
import {
  assertPositivePrincipalMinor,
  isSupportedCurrency,
  safeNumberToMinorUnits,
  type SupportedCurrency
} from "./money";
import { DEFAULT_REFERENCE_PREFIX, validateReferencePrefix } from "./reference";

/** Default PostgreSQL schema used when `options.schema` is omitted. */
export const DEFAULT_DATABASE_SCHEMA = "rooqx_pay" as const;

/** Default correlation reference prefix re-exported from `./reference`. */
export { DEFAULT_REFERENCE_PREFIX };

/** Maximum permitted overlap duration for time-limited credential/webhook rotation (30 days). */
export const MAX_OVERLAP_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

const MAX_PG_INT32 = 2_147_483_647;
const MAX_DATABASE_URL_LENGTH = 2048;
const MAX_ORIGIN_LENGTH = 256;
const MAX_DESTINATION_LENGTH = 512;
const MAX_SECRET_LENGTH = 512;
const MIN_OPERATOR_SECRET_BYTES = 32;
const MIN_WEBHOOK_SECRET_LENGTH = 16;
const MIN_DISTINCT_SECRET_CHARS = 8;

const SCHEMA_IDENTIFIER_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;
const DATABASE_NAME_PATTERN = /^[a-zA-Z0-9._-]{1,63}$/;
const PLAN_OR_PACK_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const ENTITLEMENT_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;
const MERCHANT_REF_PATTERN = /^[\x21-\x7e]{1,128}$/;
const CANONICAL_UUID_V4_V7_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const POSITIVE_INT_STRING_PATTERN = /^[1-9][0-9]*$/;
const STRICT_BASE64_32_BYTES_PATTERN = /^[A-Za-z0-9+/]{43}=$/;
const ASCII_CONTROL_OR_WHITESPACE_PATTERN = /[\s\u0000-\u001f\u007f]/;
const ENCODED_TRAVERSAL_PATTERN = /%(?:2e|2f|5c)/i;
const FORBIDDEN_CONTAINER_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const RESERVED_SCHEMAS = new Set(["public", "information_schema"]);

// Capture built-in Date.prototype.getTime so overridden `.getTime` methods on inputs never execute.
const nativeDateGetTime = Date.prototype.getTime;
const MALFORMED_PERCENT_ESCAPE_PATTERN = /%(?![0-9a-fA-F]{2})/;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const nativeTypedArrayBuffer = Object.getOwnPropertyDescriptor(typedArrayPrototype, "buffer")!
  .get as (this: ArrayBufferView) => ArrayBufferLike;
const nativeTypedArrayByteOffset = Object.getOwnPropertyDescriptor(
  typedArrayPrototype,
  "byteOffset"
)!.get as (this: ArrayBufferView) => number;
const nativeTypedArrayByteLength = Object.getOwnPropertyDescriptor(
  typedArrayPrototype,
  "byteLength"
)!.get as (this: ArrayBufferView) => number;
const nativeArrayBufferDetached = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  "detached"
)?.get as ((this: ArrayBuffer) => boolean) | undefined;
const nativeUint8Set = Uint8Array.prototype.set;

/**
 * Exhaustive list of environment variable names inspected by {@link parseConfig}.
 * Unrelated host environment variables are ignored so host runtime keys do not fail startup.
 */
export const RECOGNIZED_ENV_VARS = Object.freeze([
  "DATABASE_URL",
  "NODE_ENV",
  "VERCEL",
  "STRIPE_SECRET_KEY",
  "STRIPE_SECRET_KEY_PREVIOUS",
  "STRIPE_WEBHOOK_SECRET",
  "STRIPE_WEBHOOK_SECRET_PREVIOUS",
  "PAYSTACK_SECRET_KEY",
  "PAYSTACK_SECRET_KEY_PREVIOUS",
  "PAYSTACK_WEBHOOK_SECRET",
  "PAYSTACK_WEBHOOK_SECRET_PREVIOUS",
  "FLUTTERWAVE_SECRET_KEY",
  "FLUTTERWAVE_SECRET_KEY_PREVIOUS",
  "FLUTTERWAVE_WEBHOOK_SECRET",
  "FLUTTERWAVE_WEBHOOK_SECRET_PREVIOUS",
  "ENCRYPTION_KEYS",
  "ENCRYPTION_KEY",
  "ENCRYPTION_KEY_PREVIOUS",
  "RQXP_CRON_SECRET",
  "CRON_SECRET",
  "ROOQX_ADMIN_SECRET",
  "REDIS_URL"
] as const);

/** Union of recognized environment variable keys. */
export type RecognizedEnvVar = (typeof RECOGNIZED_ENV_VARS)[number];

/** Environment dictionary accepted explicitly by configuration parsers (never reads `process.env`). */
export type EnvInput = Readonly<Record<string, string | undefined>>;

/** Deployment posture governing TLS/origin strictness and local-only preview guards. */
export type DeploymentPosture = "deployed" | "local";

/** Source from which a provider credential is resolved. */
export type CredentialSource = "environment" | "vault";

/** Trusted evidence method that established a merchant binding. */
export type MerchantVerificationMethod = "provider_api_read" | "operator_attested_binding";

/** Minimal structural contract for an externally managed PostgreSQL pool handle. */
export interface DatabasePoolLike {
  query(...args: unknown[]): unknown;
}

/** Minimal structural contract for an externally managed queue adapter handle. */
export interface QueueAdapterLike {
  enqueue?(...args: unknown[]): unknown;
  add?(...args: unknown[]): unknown;
}

declare const secretHandleBrand: unique symbol;

/**
 * Opaque redacted handle for secret strings or 32-byte key material.
 * Incidental serialization (`JSON.stringify`, `String()`, `util.inspect`) always yields `"[REDACTED]"`.
 * Callers must unwrap via {@link readSecretString} or {@link readSecretBytes} only at authorized boundaries.
 */
export interface SecretHandle {
  readonly [secretHandleBrand]: true;
  toJSON(): "[REDACTED]";
  toString(): "[REDACTED]";
  valueOf(): "[REDACTED]";
}

declare const databasePoolHandleBrand: unique symbol;

/**
 * Opaque redacted handle wrapping a caller-injected {@link DatabasePoolLike} without invoking,
 * mutating, freezing, or traversing its properties during serialization or `util.inspect`.
 */
export interface DatabasePoolHandle {
  readonly [databasePoolHandleBrand]: true;
  toJSON(): "[REDACTED]";
  toString(): "[REDACTED]";
  valueOf(): "[REDACTED]";
}

declare const queueAdapterHandleBrand: unique symbol;

/**
 * Opaque redacted handle wrapping a caller-injected {@link QueueAdapterLike} without invoking,
 * mutating, freezing, or traversing its properties during serialization or `util.inspect`.
 */
export interface QueueAdapterHandle {
  readonly [queueAdapterHandleBrand]: true;
  toJSON(): "[REDACTED]";
  toString(): "[REDACTED]";
  valueOf(): "[REDACTED]";
}

declare const callbackHandleBrand: unique symbol;

/**
 * Opaque redacted handle wrapping a caller-supplied callback function so attached properties or
 * custom hooks on the function object never execute or leak during serialization or `util.inspect`.
 */
export interface CallbackHandle<TFn extends (...args: never[]) => unknown> {
  readonly [callbackHandleBrand]: TFn;
  toJSON(): "[REDACTED]";
  toString(): "[REDACTED]";
  valueOf(): "[REDACTED]";
}

type StoredSecret =
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "bytes"; readonly value: Uint8Array };

const secretStore = new WeakMap<object, StoredSecret>();
const poolHandleStore = new WeakMap<object, DatabasePoolLike>();
const queueAdapterHandleStore = new WeakMap<object, QueueAdapterLike>();
const callbackHandleStore = new WeakMap<object, (...args: never[]) => unknown>();

declare const verifiedScopeProofBrand: unique symbol;

/**
 * Opaque trusted proof linking a verified merchant identity and mode to the exact credential
 * (secret or vault secret reference) selected at startup.
 *
 * Callers cannot satisfy this boundary with raw strings, key prefixes, or plain `{ verified: true }` objects.
 * Only merchant verification (`RQXP-2A..2D`) or audited operator approval (`RQXP-1D`) may mint instances
 * via {@link createVerifiedProviderScopeProof}.
 */
export interface VerifiedProviderScopeProof {
  readonly [verifiedScopeProofBrand]: true;
}

interface VerifiedProviderScopeRecord {
  readonly provider: ProviderId;
  readonly environment: Environment;
  readonly merchantRef: string;
  readonly credentialVersion: number;
  readonly credentialSource: CredentialSource;
  readonly method: MerchantVerificationMethod;
  readonly verifiedAtMs: number;
  readonly bindingMac: Buffer;
  readonly approvedBy?: string;
  readonly evidenceRef?: string;
}

const verifiedScopeProofStore = new WeakMap<object, VerifiedProviderScopeRecord>();
const validatedConfigDestinationsStore = new WeakMap<object, ReadonlySet<string>>();

let proofBindingKey: Uint8Array | undefined;

function getProofBindingKey(): Uint8Array {
  if (proofBindingKey === undefined) {
    proofBindingKey = crypto.randomBytes(32);
  }
  return proofBindingKey;
}

function computeCredentialBindingMac(
  provider: ProviderId,
  environment: Environment,
  credentialSource: CredentialSource,
  material: string
): Buffer {
  return crypto
    .createHmac("sha256", getProofBindingKey())
    .update(JSON.stringify([provider, environment, credentialSource, material]), "utf8")
    .digest();
}

/** Input accepted by {@link createVerifiedProviderScopeProof}. */
export type VerifiedProviderScopeEvidenceInput = {
  readonly provider: ProviderId;
  readonly environment: Environment;
  readonly merchantRef: string;
  readonly credentialVersion: number;
  readonly verifiedAt: Date;
} & (
  | {
      readonly credentialSource: "environment";
      readonly credentialSecret: string;
      readonly vaultSecretRef?: never;
    }
  | {
      readonly credentialSource: "vault";
      readonly vaultSecretRef: string;
      readonly credentialSecret?: never;
    }
) &
  (
    | {
        readonly method: "provider_api_read";
      }
    | {
        readonly method: "operator_attested_binding";
        readonly approvedBy: string;
        readonly evidenceRef: string;
      }
  );

/** Controlled time-limited overlap window for webhook signing secret rotation. */
export interface WebhookOverlapInput {
  readonly validUntil: Date;
  readonly revokedAt?: Date | undefined;
}

/** Controlled time-limited overlap metadata for a previous same-account API credential. */
export interface PreviousApiCredentialInput {
  readonly version: number;
  readonly validUntil: Date;
  readonly scopeProof: VerifiedProviderScopeProof;
  readonly eligible: true;
  readonly vaultSecretRef?: string | undefined;
  readonly revokedAt?: Date | undefined;
  readonly autoFallbackOnAuthFailure?: false | undefined;
}

interface BaseProviderConfigInput {
  readonly credentialSource?: CredentialSource | undefined;
  readonly credentialVersion?: number | undefined;
  readonly vaultSecretRef?: string | undefined;
  readonly scopeProof: VerifiedProviderScopeProof;
  readonly webhookOverlap?: WebhookOverlapInput | undefined;
  readonly previousApiCredential?: PreviousApiCredentialInput | undefined;
}

/** Stripe provider configuration entry. */
export interface StripeProviderConfigInput extends BaseProviderConfigInput {
  readonly provider: "stripe";
}

/** Paystack provider configuration entry requiring explicit opt-in for legacy endpoint signing. */
export interface PaystackProviderConfigInput extends BaseProviderConfigInput {
  readonly provider: "paystack";
  readonly webhookSigningMode?: "current" | "legacy_api_secret" | undefined;
  readonly acknowledgedUnmigratedEndpoint?: boolean | undefined;
}

/** Flutterwave v3 provider configuration entry (v4 is rejected with `UNSUPPORTED_CAPABILITY`). */
export interface FlutterwaveProviderConfigInput extends BaseProviderConfigInput {
  readonly provider: "flutterwave";
  readonly apiVersion?: "v3" | (string & {}) | undefined;
}

/** Discriminated provider configuration input. */
export type ProviderConfigInput =
  | StripeProviderConfigInput
  | PaystackProviderConfigInput
  | FlutterwaveProviderConfigInput;

/** Subscription plan definition input (currency amounts are whole safe minor-unit integers). */
export interface PlanConfigInput {
  readonly amountMinor: number;
  readonly currency: SupportedCurrency;
  readonly interval: "day" | "week" | "month" | "year";
  readonly entitlements: readonly string[];
  readonly trialDays?: number | undefined;
}

/** Credit pack definition input (amounts and credit units are positive safe integers). */
export interface PackConfigInput {
  readonly amountMinor: number;
  readonly currency: SupportedCurrency;
  readonly creditAmount: number;
  readonly expiresInDays?: number | undefined;
  readonly reversalPolicy?: "proportional" | "retain" | undefined;
}

/** Deterministic provider routing preferences. */
export interface RoutingConfigInput {
  readonly byCurrency?: Partial<Record<SupportedCurrency, ProviderId>> | undefined;
  readonly fallback?: ProviderId | undefined;
}

/** Lifecycle hook callbacks preserved without invocation by configuration parsing. */
export interface LifecycleHooksInput {
  readonly onPaymentSucceeded?: ((event: unknown) => unknown) | undefined;
  readonly onPaymentFailed?: ((event: unknown) => unknown) | undefined;
  readonly onRefundSucceeded?: ((event: unknown) => unknown) | undefined;
  readonly onRefundFailed?: ((event: unknown) => unknown) | undefined;
  readonly onSubscriptionActivated?: ((event: unknown) => unknown) | undefined;
  readonly onSubscriptionRenewed?: ((event: unknown) => unknown) | undefined;
  readonly onSubscriptionCanceled?: ((event: unknown) => unknown) | undefined;
  readonly onDisputeOpened?: ((event: unknown) => unknown) | undefined;
  readonly onDisputeResolved?: ((event: unknown) => unknown) | undefined;
}

/** Wrapped lifecycle hook callback handles preserved without exposing callable properties to serialization. */
export interface ValidatedLifecycleHooks {
  readonly onPaymentSucceeded?: CallbackHandle<(event: unknown) => unknown>;
  readonly onPaymentFailed?: CallbackHandle<(event: unknown) => unknown>;
  readonly onRefundSucceeded?: CallbackHandle<(event: unknown) => unknown>;
  readonly onRefundFailed?: CallbackHandle<(event: unknown) => unknown>;
  readonly onSubscriptionActivated?: CallbackHandle<(event: unknown) => unknown>;
  readonly onSubscriptionRenewed?: CallbackHandle<(event: unknown) => unknown>;
  readonly onSubscriptionCanceled?: CallbackHandle<(event: unknown) => unknown>;
  readonly onDisputeOpened?: CallbackHandle<(event: unknown) => unknown>;
  readonly onDisputeResolved?: CallbackHandle<(event: unknown) => unknown>;
}

/** Admin mode configuration input. Defaults to `{ mode: "disabled" }`. */
export type AdminConfigInput =
  | { readonly mode: "disabled" }
  | { readonly mode: "embedded"; readonly authorize: (request: unknown) => unknown }
  | { readonly mode: "standalone" }
  | { readonly mode: "local_preview" };

/** Queue configuration input. Defaults to `{ mode: "postgres" }`. */
export type QueueConfigInput =
  | { readonly mode: "postgres" }
  | { readonly mode: "bullmq"; readonly adapter?: QueueAdapterLike | undefined }
  | { readonly mode: "qstash" };

/** Optional dedicated application security keys separate from provider, vault, cron, and admin secrets. */
export interface SecurityKeysInput {
  readonly checkoutSigningKey?: string | Uint8Array | undefined;
  readonly tempDataEncryptionKey?: string | Uint8Array | undefined;
}

/** Top-level input accepted by {@link parseConfig}. */
export interface RooqxConfigInput {
  readonly environment: Environment;
  readonly deployment?: DeploymentPosture | undefined;
  readonly database?: string | DatabasePoolLike | undefined;
  readonly schema?: string | undefined;
  readonly referencePrefix?: string | undefined;
  readonly appOrigin?: string | undefined;
  readonly allowedDestinations?: readonly string[] | undefined;
  readonly providers?: readonly ProviderConfigInput[] | undefined;
  readonly vault?: { readonly enabled: boolean } | undefined;
  readonly cron?: { readonly enabled: boolean } | undefined;
  readonly vercelCron?: { readonly enabled: boolean } | undefined;
  readonly admin?: AdminConfigInput | undefined;
  readonly queue?: QueueConfigInput | undefined;
  readonly security?: SecurityKeysInput | undefined;
  readonly checkout?: { readonly pullVerifyOnStatus?: boolean | undefined } | undefined;
  readonly plans?: Readonly<Record<string, PlanConfigInput>> | undefined;
  readonly packs?: Readonly<Record<string, PackConfigInput>> | undefined;
  readonly routing?: RoutingConfigInput | undefined;
  readonly resolveCustomer?: ((externalId: string) => unknown) | undefined;
  readonly hooks?: LifecycleHooksInput | undefined;
}

/** Validated database target separating injected external pools from internally owned connection strings. */
export type ValidatedDatabaseConfig =
  | {
      readonly kind: "url";
      readonly host: string;
      readonly port: number;
      readonly databaseName: string;
      readonly tlsVerified: boolean;
      readonly connectionUrl: SecretHandle;
      readonly owned: true;
    }
  | {
      readonly kind: "pool";
      readonly pool: DatabasePoolHandle;
      readonly owned: false;
    };

/**
 * Validated verified merchant identity distinct from credential secrets and versions.
 * `verifiedAt` returns a fresh defensive `Date` copy on every read.
 */
export interface ValidatedMerchantIdentity {
  readonly merchantRef: string;
  readonly method: MerchantVerificationMethod;
  readonly verifiedAt: Date;
  readonly approvedBy?: string;
  readonly evidenceRef?: string;
}

/**
 * Validated API credential metadata and optional redacted secret handle (`undefined` when vault-backed).
 *
 * Caller obligation: `previous.validUntil` returns a fresh defensive `Date` copy on each access, and
 * `previous.eligible` reflects startup checks at `evaluatedAt` only. Runtime callers must recheck
 * current wall-clock time against `validUntil` and authoritative revocation state before every use.
 */
export interface ValidatedApiCredentialConfig {
  readonly version: number;
  readonly source: CredentialSource;
  readonly vaultSecretRef?: string;
  readonly secret?: SecretHandle;
  readonly previous?: {
    readonly version: number;
    readonly validUntil: Date;
    readonly eligible: true;
    readonly autoFallbackOnAuthFailure: false;
    readonly vaultSecretRef?: string;
    readonly secret?: SecretHandle;
  };
}

/**
 * Validated webhook signing posture and optional time-bounded overlap handle.
 *
 * Caller obligation: `overlap.validUntil` returns a fresh defensive `Date` copy on each access.
 * Runtime callers must recheck current wall-clock time against `validUntil` and revocation state
 * before accepting a previous webhook signing secret.
 */
export interface ValidatedWebhookSigningConfig {
  readonly mode: "current" | "legacy_api_secret";
  readonly acknowledgedUnmigratedEndpoint?: true;
  readonly secret?: SecretHandle;
  readonly overlap?: {
    readonly validUntil: Date;
    readonly secret?: SecretHandle;
  };
}

/** Validated provider configuration keeping merchant identity separate from credentials and signing. */
export interface ValidatedProviderConfig {
  readonly provider: ProviderId;
  readonly apiVersion?: "v3";
  readonly merchant: ValidatedMerchantIdentity;
  readonly apiCredential: ValidatedApiCredentialConfig;
  readonly webhookSigning: ValidatedWebhookSigningConfig;
}

/** Single parsed 32-byte AES-256-GCM master key entry in `ENCRYPTION_KEYS` / `ENCRYPTION_KEY`. */
export interface ValidatedVaultKeyEntry {
  readonly version: number;
  readonly key: SecretHandle;
}

/** Validated optional vault keyring configuration. */
export type ValidatedVaultConfig =
  | { readonly enabled: false }
  | {
      readonly enabled: true;
      readonly activeVersion: number;
      readonly keys: readonly ValidatedVaultKeyEntry[];
    };

/** Validated admin authorization configuration. */
export type ValidatedAdminConfig =
  | { readonly mode: "disabled" }
  | { readonly mode: "embedded"; readonly authorize: CallbackHandle<(request: unknown) => unknown> }
  | { readonly mode: "standalone"; readonly secret: SecretHandle }
  | { readonly mode: "local_preview"; readonly readOnly: true };

/** Validated queue configuration. */
export type ValidatedQueueConfig =
  | { readonly mode: "postgres" }
  | { readonly mode: "bullmq"; readonly source: "handle"; readonly adapter: QueueAdapterHandle }
  | {
      readonly mode: "bullmq";
      readonly source: "url";
      readonly host: string;
      readonly port: number;
      readonly tls: boolean;
      readonly redisUrl: SecretHandle;
    };

/** Validated subscription plan with exact `bigint` minor units. */
export interface ValidatedPlanConfig {
  readonly amountMinor: bigint;
  readonly currency: SupportedCurrency;
  readonly interval: "day" | "week" | "month" | "year";
  readonly entitlements: readonly string[];
  readonly trialDays?: number;
}

/** Validated credit pack with exact `bigint` minor units and credit units. */
export interface ValidatedPackConfig {
  readonly amountMinor: bigint;
  readonly currency: SupportedCurrency;
  readonly creditAmount: bigint;
  readonly expiresInDays?: number;
  readonly reversalPolicy: "proportional" | "retain";
}

/** Validated startup configuration returned by {@link parseConfig}. */
export interface ValidatedRooqxConfig {
  readonly environment: Environment;
  readonly deployment: DeploymentPosture;
  readonly database: ValidatedDatabaseConfig;
  readonly schema: string;
  readonly referencePrefix: string;
  readonly appOrigin?: string;
  readonly allowedDestinations: readonly string[];
  readonly providers: readonly ValidatedProviderConfig[];
  readonly vault: ValidatedVaultConfig;
  readonly cron: { readonly enabled: false } | { readonly enabled: true; readonly secret: SecretHandle };
  readonly vercelCron:
    | { readonly enabled: false }
    | { readonly enabled: true; readonly secret: SecretHandle };
  readonly admin: ValidatedAdminConfig;
  readonly queue: ValidatedQueueConfig;
  readonly security: {
    readonly checkoutSigningKey?: SecretHandle;
    readonly tempDataEncryptionKey?: SecretHandle;
  };
  readonly checkout: { readonly pullVerifyOnStatus: boolean };
  readonly plans: Readonly<Record<string, ValidatedPlanConfig>>;
  readonly packs: Readonly<Record<string, ValidatedPackConfig>>;
  readonly routing: {
    readonly byCurrency: Readonly<Partial<Record<SupportedCurrency, ProviderId>>>;
    readonly fallback?: ProviderId;
  };
  readonly resolveCustomer?: CallbackHandle<(externalId: string) => unknown>;
  readonly hooks: Readonly<ValidatedLifecycleHooks>;
}

function validationError(): RooqxError<"VALIDATION_ERROR"> {
  return new RooqxError("VALIDATION_ERROR");
}

function unsupportedError(): RooqxError<"UNSUPPORTED_CAPABILITY"> {
  return new RooqxError("UNSUPPORTED_CAPABILITY");
}

function createRedactedHandle<TBrand>(store: WeakMap<object, unknown>, value: unknown): TBrand {
  const handle = Object.create(null) as Record<PropertyKey, unknown>;
  const redact = (): "[REDACTED]" => "[REDACTED]";
  for (const key of ["toJSON", "toString", "valueOf"] as const) {
    Object.defineProperty(handle, key, {
      value: redact,
      enumerable: false,
      writable: false,
      configurable: false
    });
  }
  Object.defineProperty(handle, util.inspect.custom, {
    value: redact,
    enumerable: false,
    writable: false,
    configurable: false
  });
  Object.freeze(handle);
  store.set(handle, value);
  return handle as unknown as TBrand;
}

function readFromHandleStore<TValue>(store: WeakMap<object, TValue>, handle: unknown): TValue {
  if (typeof handle !== "object" || handle === null || types.isProxy(handle)) {
    throw validationError();
  }
  const stored = store.get(handle);
  if (stored === undefined) {
    throw validationError();
  }
  return stored;
}

function createSecretHandle(stored: StoredSecret): SecretHandle {
  return createRedactedHandle<SecretHandle>(secretStore as WeakMap<object, unknown>, stored);
}

/**
 * Unwraps a redacted string secret handle created by this module.
 * Rejects forged objects, proxies, and byte handles with `RooqxError("VALIDATION_ERROR")`.
 */
export function readSecretString(handle: SecretHandle): string {
  const stored = readFromHandleStore(secretStore, handle);
  if (stored.kind !== "string") {
    throw validationError();
  }
  return stored.value;
}

/**
 * Unwraps a fresh copy of a 32-byte key handle created by this module.
 * Returns a defensive copy so caller mutations cannot corrupt internal key state.
 */
export function readSecretBytes(handle: SecretHandle): Uint8Array {
  const stored = readFromHandleStore(secretStore, handle);
  if (stored.kind !== "bytes") {
    throw validationError();
  }
  return new Uint8Array(stored.value);
}

/**
 * Unwraps the caller-owned {@link DatabasePoolLike} from an opaque {@link DatabasePoolHandle}.
 * Rejects forged objects, proxies, and handles of other kinds with `RooqxError("VALIDATION_ERROR")`.
 */
export function readDatabasePool(handle: DatabasePoolHandle): DatabasePoolLike {
  return readFromHandleStore(poolHandleStore, handle);
}

/**
 * Unwraps the caller-owned {@link QueueAdapterLike} from an opaque {@link QueueAdapterHandle}.
 * Rejects forged objects, proxies, and handles of other kinds with `RooqxError("VALIDATION_ERROR")`.
 */
export function readQueueAdapter(handle: QueueAdapterHandle): QueueAdapterLike {
  return readFromHandleStore(queueAdapterHandleStore, handle);
}

/**
 * Unwraps a caller-supplied callback function from an opaque {@link CallbackHandle}.
 * Rejects forged objects, proxies, and handles of other kinds with `RooqxError("VALIDATION_ERROR")`.
 */
export function readCallback<TFn extends (...args: never[]) => unknown>(
  handle: CallbackHandle<TFn>
): TFn {
  return readFromHandleStore(callbackHandleStore, handle) as TFn;
}

function defineImmutableDateGetter(target: object, prop: string, timestampMs: number): void {
  Object.defineProperty(target, prop, {
    enumerable: true,
    configurable: false,
    get() {
      return new Date(timestampMs);
    }
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || types.isProxy(value) || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertSafeOwnDataProperties(target: object): void {
  // Reject non-string symbols or accessor descriptors before reading values so hostile getters never run.
  if (Object.getOwnPropertySymbols(target).length > 0) {
    throw validationError();
  }
  for (const key of Object.getOwnPropertyNames(target)) {
    if (FORBIDDEN_CONTAINER_KEYS.has(key)) {
      throw validationError();
    }
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      throw validationError();
    }
  }
}

function hasMethodOnObjectOrProto(target: object, methodName: string): boolean {
  let current: object | null = target;
  let depth = 0;
  while (current !== null && depth < 8) {
    if (types.isProxy(current)) {
      return false;
    }
    const descriptor = Object.getOwnPropertyDescriptor(current, methodName);
    if (descriptor !== undefined) {
      return "value" in descriptor && typeof descriptor.value === "function";
    }
    current = Object.getPrototypeOf(current);
    depth += 1;
  }
  return false;
}

function isOpaquePoolHandle(value: unknown): value is DatabasePoolLike {
  if (typeof value !== "object" || value === null || types.isProxy(value) || Array.isArray(value)) {
    return false;
  }
  // Reject wrapper objects such as `{ url, pool }` or `{ query, connectionString }` instead of treating them as pools.
  for (const conflictKey of ["url", "pool", "connectionString"]) {
    if (Object.getOwnPropertyDescriptor(value, conflictKey) !== undefined) {
      return false;
    }
  }
  return hasMethodOnObjectOrProto(value, "query");
}

function isOpaqueQueueAdapterHandle(value: unknown): value is QueueAdapterLike {
  if (typeof value !== "object" || value === null || types.isProxy(value) || Array.isArray(value)) {
    return false;
  }
  return hasMethodOnObjectOrProto(value, "enqueue") || hasMethodOnObjectOrProto(value, "add");
}

function isVerifiedProviderScopeProof(value: unknown): value is VerifiedProviderScopeProof {
  return (
    typeof value === "object" &&
    value !== null &&
    !types.isProxy(value) &&
    verifiedScopeProofStore.has(value)
  );
}

function readDateTimestampMs(value: unknown): number {
  if (
    typeof value !== "object" ||
    value === null ||
    types.isProxy(value) ||
    !types.isDate(value)
  ) {
    throw validationError();
  }
  let ms: number;
  try {
    ms = nativeDateGetTime.call(value);
  } catch {
    throw validationError();
  }
  if (typeof ms !== "number" || !Number.isFinite(ms)) {
    throw validationError();
  }
  return ms;
}

function cloneUint8ArraySafely(value: unknown): Uint8Array {
  if (
    typeof value !== "object" ||
    value === null ||
    types.isProxy(value) ||
    !types.isUint8Array(value)
  ) {
    throw validationError();
  }
  try {
    const buffer = nativeTypedArrayBuffer.call(value);
    if (
      types.isArrayBuffer(buffer) &&
      nativeArrayBufferDetached !== undefined &&
      nativeArrayBufferDetached.call(buffer)
    ) {
      throw validationError();
    }
    const byteOffset = nativeTypedArrayByteOffset.call(value);
    const byteLength = nativeTypedArrayByteLength.call(value);
    if (
      !Number.isInteger(byteOffset) ||
      !Number.isInteger(byteLength) ||
      byteOffset < 0 ||
      byteLength < 0 ||
      byteLength > MAX_SECRET_LENGTH
    ) {
      throw validationError();
    }
    const view = new Uint8Array(buffer, byteOffset, byteLength);
    const copy = new Uint8Array(byteLength);
    nativeUint8Set.call(copy, view);
    return copy;
  } catch (error) {
    if (error instanceof RooqxError) {
      throw error;
    }
    throw validationError();
  }
}

function snapshotConfigValue(
  value: unknown,
  path: readonly string[],
  seen: WeakSet<object>
): unknown {
  if (value === undefined || value === null) {
    return value;
  }
  if (types.isProxy(value)) {
    throw validationError();
  }
  if (typeof value !== "object") {
    return value;
  }

  // Preserve verified handles, binary buffers, real Dates, and caller-owned pool/adapter handles safely.
  if (verifiedScopeProofStore.has(value)) {
    return value;
  }
  if (types.isDate(value)) {
    return new Date(readDateTimestampMs(value));
  }
  if (types.isUint8Array(value)) {
    return cloneUint8ArraySafely(value);
  }
  if (path.length === 1 && path[0] === "database") {
    if (isOpaquePoolHandle(value)) {
      return value;
    }
    throw validationError();
  }
  if (path.length === 2 && path[0] === "queue" && path[1] === "adapter") {
    if (isOpaqueQueueAdapterHandle(value)) {
      return value;
    }
    throw validationError();
  }

  if (seen.has(value) || path.length > 10) {
    throw validationError();
  }
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      const result: unknown[] = [];
      for (let i = 0; i < value.length; i += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, i);
        if (descriptor === undefined || !("value" in descriptor)) {
          throw validationError();
        }
        result.push(snapshotConfigValue(descriptor.value, [...path, String(i)], seen));
      }
      return result;
    }

    if (!isPlainObject(value)) {
      throw validationError();
    }
    assertSafeOwnDataProperties(value);
    const clone: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !("value" in descriptor)) {
        throw validationError();
      }
      clone[key] = snapshotConfigValue(descriptor.value, [...path, key], seen);
    }
    return clone;
  } finally {
    seen.delete(value);
  }
}

function readRecognizedEnv(env: unknown): Record<RecognizedEnvVar, string | undefined> {
  if (env === undefined) {
    return {} as Record<RecognizedEnvVar, string | undefined>;
  }
  if (typeof env !== "object" || env === null || types.isProxy(env) || Array.isArray(env)) {
    throw validationError();
  }
  const snapshot = {} as Record<RecognizedEnvVar, string | undefined>;
  for (const key of RECOGNIZED_ENV_VARS) {
    const descriptor = Object.getOwnPropertyDescriptor(env, key);
    if (descriptor === undefined) {
      snapshot[key] = undefined;
      continue;
    }
    // Never invoke getters on recognized environment variables; reject non-string values.
    if (!("value" in descriptor)) {
      throw validationError();
    }
    if (descriptor.value !== undefined && typeof descriptor.value !== "string") {
      throw validationError();
    }
    snapshot[key] = descriptor.value;
  }
  return snapshot;
}

/**
 * Mints an opaque, unforgeable scope-verification proof tying a verified merchant identifier
 * (`merchantRef`) and `environment` (`test`/`live`) to the exact credential secret (for
 * `credentialSource: "environment"`) or vault record UUID (`vaultSecretRef` for `"vault"`).
 *
 * Caller obligation: invoke ONLY after real merchant verification (`RQXP-2A..2D`) or
 * audited operator approval (`RQXP-1D`). Never infer `environment` or `merchantRef`
 * from key prefixes or unverified caller flags.
 *
 * Throws `RooqxError("VALIDATION_ERROR")` on invalid inputs, proxies, invalid credentials,
 * or missing operator attestation fields.
 */
export function createVerifiedProviderScopeProof(
  input: VerifiedProviderScopeEvidenceInput
): VerifiedProviderScopeProof {
  if (!isPlainObject(input)) {
    throw validationError();
  }
  assertSafeOwnDataProperties(input);

  const validDateSchema = z.custom<Date>((value) => {
    try {
      readDateTimestampMs(value);
      return true;
    } catch {
      return false;
    }
  });

  const baseFields = {
    provider: z.enum(["stripe", "paystack", "flutterwave"]),
    environment: z.enum(["test", "live"]),
    merchantRef: z.string().regex(MERCHANT_REF_PATTERN),
    credentialVersion: z.number().int().min(1).max(MAX_PG_INT32),
    verifiedAt: validDateSchema
  };

  const envRead = z.strictObject({
    ...baseFields,
    credentialSource: z.literal("environment"),
    credentialSecret: z.string().min(1).max(MAX_SECRET_LENGTH),
    method: z.literal("provider_api_read")
  });
  const envAttested = z.strictObject({
    ...baseFields,
    credentialSource: z.literal("environment"),
    credentialSecret: z.string().min(1).max(MAX_SECRET_LENGTH),
    method: z.literal("operator_attested_binding"),
    approvedBy: z.string().regex(MERCHANT_REF_PATTERN),
    evidenceRef: z.string().regex(MERCHANT_REF_PATTERN)
  });
  const vaultRead = z.strictObject({
    ...baseFields,
    credentialSource: z.literal("vault"),
    vaultSecretRef: z.string().regex(CANONICAL_UUID_V4_V7_PATTERN),
    method: z.literal("provider_api_read")
  });
  const vaultAttested = z.strictObject({
    ...baseFields,
    credentialSource: z.literal("vault"),
    vaultSecretRef: z.string().regex(CANONICAL_UUID_V4_V7_PATTERN),
    method: z.literal("operator_attested_binding"),
    approvedBy: z.string().regex(MERCHANT_REF_PATTERN),
    evidenceRef: z.string().regex(MERCHANT_REF_PATTERN)
  });

  const schema = z.union([envRead, envAttested, vaultRead, vaultAttested]);
  const parsed = schema.safeParse(snapshotConfigValue(input, [], new WeakSet()));
  if (!parsed.success) {
    throw validationError();
  }

  const data = parsed.data;
  const verifiedAtMs = readDateTimestampMs(data.verifiedAt);

  let bindingMac: Buffer;
  if (data.credentialSource === "environment") {
    const validatedSecret = validateProviderApiSecret(
      data.provider,
      data.environment,
      data.credentialSecret
    );
    bindingMac = computeCredentialBindingMac(
      data.provider,
      data.environment,
      "environment",
      validatedSecret
    );
  } else {
    bindingMac = computeCredentialBindingMac(
      data.provider,
      data.environment,
      "vault",
      data.vaultSecretRef
    );
  }

  const handle = Object.freeze(Object.create(null)) as VerifiedProviderScopeProof;
  const record: VerifiedProviderScopeRecord =
    data.method === "operator_attested_binding"
      ? {
          provider: data.provider,
          environment: data.environment,
          merchantRef: data.merchantRef,
          credentialVersion: data.credentialVersion,
          credentialSource: data.credentialSource,
          method: "operator_attested_binding",
          verifiedAtMs,
          bindingMac,
          approvedBy: data.approvedBy,
          evidenceRef: data.evidenceRef
        }
      : {
          provider: data.provider,
          environment: data.environment,
          merchantRef: data.merchantRef,
          credentialVersion: data.credentialVersion,
          credentialSource: data.credentialSource,
          method: "provider_api_read",
          verifiedAtMs,
          bindingMac
        };
  verifiedScopeProofStore.set(handle, Object.freeze(record));
  return handle;
}

/**
 * Validates a PostgreSQL schema name verbatim (`^[a-z][a-z0-9_]{0,62}$`, 1–63 characters).
 * Rejects `"public"`, `"information_schema"`, and any `"pg_*"` system schema without normalization.
 */
export function validateDatabaseSchema(schema: string): string {
  if (
    typeof schema !== "string" ||
    !SCHEMA_IDENTIFIER_PATTERN.test(schema) ||
    RESERVED_SCHEMAS.has(schema) ||
    schema.startsWith("pg_")
  ) {
    throw validationError();
  }
  return schema;
}

function unbracketHostname(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function isExactLoopbackHost(hostname: string): boolean {
  const host = unbracketHostname(hostname.toLowerCase());
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function isLoopbackOrSubdomainLocalHost(hostname: string): boolean {
  const host = unbracketHostname(hostname.toLowerCase());
  return isExactLoopbackHost(host) || host.endsWith(".localhost");
}

function isUnspecifiedHost(hostname: string): boolean {
  const host = unbracketHostname(hostname.toLowerCase());
  return host === "" || host === "0.0.0.0" || host === "::";
}

/**
 * Validates an exact canonical origin (scheme + host + optional port, no path/query/userinfo/trailing slash).
 * Deployed origins require `https:` on the standard port with a non-loopback hostname; local-only test
 * callers may pass `{ allowLoopbackHttp: true }` to permit `http://` strictly on loopback hosts.
 */
export function validateApplicationOrigin(
  origin: string,
  options?: { readonly allowLoopbackHttp?: boolean }
): string {
  if (
    typeof origin !== "string" ||
    origin.length === 0 ||
    origin.length > MAX_ORIGIN_LENGTH ||
    ASCII_CONTROL_OR_WHITESPACE_PATTERN.test(origin) ||
    origin.includes("\\") ||
    origin.includes("@") ||
    origin.includes("?") ||
    origin.includes("#")
  ) {
    throw validationError();
  }

  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw validationError();
  }

  // Exact match against `parsed.origin` rejects trailing slashes, paths, and redundant default ports like `:443`.
  if (parsed.origin !== origin || isUnspecifiedHost(parsed.hostname)) {
    throw validationError();
  }

  if (parsed.protocol === "https:") {
    if (parsed.port !== "") {
      throw validationError();
    }
    if (options?.allowLoopbackHttp !== true && isLoopbackOrSubdomainLocalHost(parsed.hostname)) {
      throw validationError();
    }
    return parsed.origin;
  }

  if (
    parsed.protocol === "http:" &&
    options?.allowLoopbackHttp === true &&
    isExactLoopbackHost(parsed.hostname)
  ) {
    return parsed.origin;
  }

  throw validationError();
}

function canonicalizeDestinationEntry(entry: string, appOrigin: string | undefined): string {
  if (
    typeof entry !== "string" ||
    entry.length === 0 ||
    entry.length > MAX_DESTINATION_LENGTH ||
    ASCII_CONTROL_OR_WHITESPACE_PATTERN.test(entry) ||
    entry.includes("\\") ||
    entry.includes("@") ||
    entry.includes("?") ||
    entry.includes("#") ||
    entry.includes("*") ||
    ENCODED_TRAVERSAL_PATTERN.test(entry)
  ) {
    throw validationError();
  }

  if (appOrigin === undefined) {
    throw validationError();
  }

  if (entry.startsWith("/")) {
    if (entry.startsWith("//") || entry.includes("//")) {
      throw validationError();
    }
    let resolved: URL;
    try {
      resolved = new URL(entry, appOrigin);
    } catch {
      throw validationError();
    }
    // Reject unnormalized dot segments (`/a/../b`) or origin shifts by requiring verbatim pathname equality.
    if (resolved.origin !== appOrigin || resolved.pathname !== entry) {
      throw validationError();
    }
    return resolved.href;
  }

  let parsed: URL;
  try {
    parsed = new URL(entry);
  } catch {
    throw validationError();
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.origin !== appOrigin
  ) {
    throw validationError();
  }
  const pathSlice = entry.slice(parsed.origin.length);
  if (pathSlice.includes("//") || entry !== `${parsed.origin}${parsed.pathname}`) {
    throw validationError();
  }
  return entry;
}

/**
 * Checks whether `candidateUrl` matches one of the exact registered destinations on `config`
 * without normalizing dot-segments, userinfo, queries, fragments, or wildcard/prefix suffixes.
 */
export function isAllowedDestination(config: ValidatedRooqxConfig, candidateUrl: string): boolean {
  if (
    typeof config !== "object" ||
    config === null ||
    types.isProxy(config) ||
    typeof candidateUrl !== "string"
  ) {
    return false;
  }
  const allowedSet = validatedConfigDestinationsStore.get(config);
  if (allowedSet === undefined || allowedSet.size === 0) {
    return false;
  }
  const originDesc = Object.getOwnPropertyDescriptor(config, "appOrigin");
  const appOrigin =
    originDesc !== undefined && "value" in originDesc && typeof originDesc.value === "string"
      ? originDesc.value
      : undefined;
  try {
    const canonical = canonicalizeDestinationEntry(candidateUrl, appOrigin);
    return allowedSet.has(canonical);
  } catch {
    return false;
  }
}

/**
 * Enforces {@link isAllowedDestination} and returns the canonical destination URL verbatim.
 * Throws `RooqxError("VALIDATION_ERROR")` for unregistered, malformed, or deceptive targets.
 */
export function assertAllowedDestination(config: ValidatedRooqxConfig, candidateUrl: string): string {
  if (!isAllowedDestination(config, candidateUrl)) {
    throw validationError();
  }
  const appOrigin = config.appOrigin;
  return canonicalizeDestinationEntry(candidateUrl, appOrigin);
}

function decodeStrictBase64Key32(raw: string): Uint8Array {
  if (typeof raw !== "string" || !STRICT_BASE64_32_BYTES_PATTERN.test(raw)) {
    throw validationError();
  }
  const buf = Buffer.from(raw, "base64");
  // Re-encoding catches non-canonical padding bits in the 43rd base64 character.
  if (buf.length !== 32 || buf.toString("base64") !== raw || !buf.some((byte) => byte !== 0)) {
    buf.fill(0);
    throw validationError();
  }
  const copy = new Uint8Array(buf);
  buf.fill(0);
  return copy;
}

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/**
 * Parses vault master-key keyring configuration (`ENCRYPTION_KEYS` or `ENCRYPTION_KEY`) from an
 * explicit environment map without reading `process.env`.
 *
 * - `ENCRYPTION_KEYS`: comma-separated `<version>:<base64-32B>` pairs; preserves caller order so the
 *   first entry is `activeVersion` even when unsorted.
 * - `ENCRYPTION_KEY`: single canonical base64 32-byte key mapped to version `1`.
 * - Rejects `ENCRYPTION_KEY_PREVIOUS`, simultaneous formats, empty/duplicate versions, duplicate
 *   key material, and non-canonical or wrong-length base64 strings.
 */
export function parseEncryptionKeys(env: EnvInput): ValidatedVaultConfig {
  const safeEnv = readRecognizedEnv(env);

  if (safeEnv.ENCRYPTION_KEY_PREVIOUS !== undefined) {
    throw validationError();
  }
  if (safeEnv.ENCRYPTION_KEYS !== undefined && safeEnv.ENCRYPTION_KEY !== undefined) {
    throw validationError();
  }

  if (safeEnv.ENCRYPTION_KEYS === undefined && safeEnv.ENCRYPTION_KEY === undefined) {
    return Object.freeze({ enabled: false });
  }

  if (safeEnv.ENCRYPTION_KEY !== undefined) {
    const keyBytes = decodeStrictBase64Key32(safeEnv.ENCRYPTION_KEY);
    return Object.freeze({
      enabled: true,
      activeVersion: 1,
      keys: Object.freeze([
        Object.freeze({
          version: 1,
          key: createSecretHandle({ kind: "bytes", value: keyBytes })
        })
      ])
    });
  }

  const rawList = safeEnv.ENCRYPTION_KEYS!;
  if (
    rawList.length === 0 ||
    rawList.length > 8192 ||
    ASCII_CONTROL_OR_WHITESPACE_PATTERN.test(rawList)
  ) {
    throw validationError();
  }

  const entries = rawList.split(",");
  if (entries.length === 0 || entries.length > 64) {
    throw validationError();
  }

  const seenVersions = new Set<number>();
  const seenKeyDigests = new Set<string>();
  const parsedEntries: ValidatedVaultKeyEntry[] = [];

  for (const entry of entries) {
    const parts = entry.split(":");
    if (parts.length !== 2) {
      throw validationError();
    }
    const [versionStr, keyStr] = parts as [string, string];
    if (!POSITIVE_INT_STRING_PATTERN.test(versionStr)) {
      throw validationError();
    }
    const version = Number(versionStr);
    if (!Number.isSafeInteger(version) || version < 1 || version > MAX_PG_INT32) {
      throw validationError();
    }
    if (seenVersions.has(version)) {
      throw validationError();
    }

    const keyBytes = decodeStrictBase64Key32(keyStr);
    const digest = sha256Hex(keyBytes);
    if (seenKeyDigests.has(digest)) {
      keyBytes.fill(0);
      throw validationError();
    }

    seenVersions.add(version);
    seenKeyDigests.add(digest);
    parsedEntries.push(
      Object.freeze({
        version,
        key: createSecretHandle({ kind: "bytes", value: keyBytes })
      })
    );
  }

  return Object.freeze({
    enabled: true,
    activeVersion: parsedEntries[0]!.version,
    keys: Object.freeze(parsedEntries)
  });
}

function parseDatabaseUrl(rawUrl: string): ValidatedDatabaseConfig {
  if (
    rawUrl.length === 0 ||
    rawUrl.length > MAX_DATABASE_URL_LENGTH ||
    ASCII_CONTROL_OR_WHITESPACE_PATTERN.test(rawUrl) ||
    rawUrl.includes("\\") ||
    rawUrl.includes("#")
  ) {
    throw validationError();
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw validationError();
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw validationError();
  }
  if (isUnspecifiedHost(parsed.hostname)) {
    throw validationError();
  }

  // Extract the raw authority + path/query slice so hex/integer IP aliases, multiple `@`, and `%` in host/path/query are rejected.
  const schemeSep = rawUrl.indexOf("://");
  if (schemeSep < 0) {
    throw validationError();
  }
  const afterScheme = rawUrl.slice(schemeSep + 3);
  const firstSlash = afterScheme.indexOf("/");
  if (firstSlash <= 0) {
    throw validationError();
  }
  const authority = afterScheme.slice(0, firstSlash);
  const pathAndQuery = afterScheme.slice(firstSlash);
  const atIndex = authority.indexOf("@");
  if (atIndex !== authority.lastIndexOf("@")) {
    throw validationError();
  }
  if (atIndex >= 0) {
    const rawUserInfo = authority.slice(0, atIndex);
    if (
      parsed.username === "" ||
      MALFORMED_PERCENT_ESCAPE_PATTERN.test(rawUserInfo) ||
      MALFORMED_PERCENT_ESCAPE_PATTERN.test(parsed.username) ||
      MALFORMED_PERCENT_ESCAPE_PATTERN.test(parsed.password)
    ) {
      throw validationError();
    }
    const colonIndex = rawUserInfo.indexOf(":");
    const rawUsername = colonIndex >= 0 ? rawUserInfo.slice(0, colonIndex) : rawUserInfo;
    const rawPassword = colonIndex >= 0 ? rawUserInfo.slice(colonIndex + 1) : "";
    try {
      decodeURIComponent(rawUsername);
      decodeURIComponent(rawPassword);
      decodeURIComponent(parsed.username);
      decodeURIComponent(parsed.password);
    } catch {
      throw validationError();
    }
  }
  const rawHostPort = atIndex >= 0 ? authority.slice(atIndex + 1) : authority;
  if (rawHostPort.length === 0 || rawHostPort.includes("%") || pathAndQuery.includes("%")) {
    throw validationError();
  }

  // Ensure the raw host token matches WHATWG URL parsing verbatim (rejecting 0x7f000001 / 127.1 aliases).
  const expectedRawHostPort = parsed.port === "" ? parsed.hostname : `${parsed.hostname}:${parsed.port}`;
  if (rawHostPort.toLowerCase() !== expectedRawHostPort.toLowerCase()) {
    throw validationError();
  }

  const databaseName = parsed.pathname.slice(1);
  if (!parsed.pathname.startsWith("/") || !DATABASE_NAME_PATTERN.test(databaseName)) {
    throw validationError();
  }

  const port = parsed.port === "" ? 5432 : Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw validationError();
  }

  // Allow ONLY `sslmode=verify-full` or `sslmode=disable` verbatim; reject all driver query overrides (`host`, `hostaddr`, `port`, `dbname`, `ssl`, `uselibpqcompat`, etc.).
  let sslMode: "verify-full" | "disable" | undefined;
  if (rawUrl.includes("?")) {
    if (parsed.search === "?sslmode=verify-full") {
      sslMode = "verify-full";
    } else if (parsed.search === "?sslmode=disable") {
      sslMode = "disable";
    } else {
      throw validationError();
    }
    if (!rawUrl.endsWith(parsed.search)) {
      throw validationError();
    }
  }

  const isLoopback = isExactLoopbackHost(parsed.hostname);
  const tlsVerified = sslMode === "verify-full";

  // Remote databases require verified TLS (`sslmode=verify-full`) matching `pg` driver TLS verification.
  if (!isLoopback && !tlsVerified) {
    throw validationError();
  }

  // Materialize an omitted default port (`:5432`) explicitly in the protected connection URL while
  // preserving raw credentials, IPv6 brackets, database name, and TLS query verbatim, so `pg`
  // targets the validated port deterministically even when `PGPORT` is set in the host environment.
  const schemePrefix = rawUrl.slice(0, schemeSep + 3);
  const rawUserInfoPrefix = atIndex >= 0 ? authority.slice(0, atIndex + 1) : "";
  const explicitHostPort = parsed.port === "" ? `${rawHostPort}:${String(port)}` : rawHostPort;
  const effectiveConnectionUrl = `${schemePrefix}${rawUserInfoPrefix}${explicitHostPort}${pathAndQuery}`;

  return Object.freeze({
    kind: "url",
    host: unbracketHostname(parsed.hostname),
    port,
    databaseName,
    tlsVerified,
    connectionUrl: createSecretHandle({ kind: "string", value: effectiveConnectionUrl }),
    owned: true
  });
}

function validateStrongSecretString(raw: string | undefined, minLength: number): string {
  if (
    typeof raw !== "string" ||
    raw.length > MAX_SECRET_LENGTH ||
    ASCII_CONTROL_OR_WHITESPACE_PATTERN.test(raw) ||
    Buffer.byteLength(raw, "utf8") < minLength
  ) {
    throw validationError();
  }
  const distinctChars = new Set(raw);
  if (distinctChars.size < MIN_DISTINCT_SECRET_CHARS) {
    throw validationError();
  }
  return raw;
}

function validateSecurityMaterial(raw: string | Uint8Array): SecretHandle {
  if (typeof raw === "string") {
    validateStrongSecretString(raw, MIN_OPERATOR_SECRET_BYTES);
    return createSecretHandle({ kind: "string", value: raw });
  }
  if (types.isUint8Array(raw) && !types.isProxy(raw)) {
    const copied = cloneUint8ArraySafely(raw);
    if (
      copied.byteLength < MIN_OPERATOR_SECRET_BYTES ||
      copied.byteLength > MAX_SECRET_LENGTH ||
      !copied.some((byte) => byte !== 0)
    ) {
      throw validationError();
    }
    return createSecretHandle({ kind: "bytes", value: copied });
  }
  throw validationError();
}

function validateProviderApiSecret(
  provider: ProviderId,
  environment: Environment,
  raw: string | undefined
): string {
  const secret = validateStrongSecretString(raw, provider === "flutterwave" ? 20 : 16);
  if (provider === "stripe") {
    const allowedPrefixes = environment === "test" ? ["sk_test_", "rk_test_"] : ["sk_live_", "rk_live_"];
    if (!allowedPrefixes.some((prefix) => secret.startsWith(prefix))) {
      throw validationError();
    }
    return secret;
  }
  if (provider === "paystack") {
    const expectedPrefix = environment === "test" ? "sk_test_" : "sk_live_";
    if (!secret.startsWith(expectedPrefix)) {
      throw validationError();
    }
    return secret;
  }
  if (environment === "test") {
    if (!secret.startsWith("FLWSECK_TEST-")) {
      throw validationError();
    }
    return secret;
  }
  if (!secret.startsWith("FLWSECK-") || secret.startsWith("FLWSECK_TEST-")) {
    throw validationError();
  }
  return secret;
}

function validateProviderWebhookSecret(provider: ProviderId, raw: string | undefined): string {
  const secret = validateStrongSecretString(raw, MIN_WEBHOOK_SECRET_LENGTH);
  if (provider === "stripe") {
    if (!secret.startsWith("whsec_")) {
      throw validationError();
    }
    return secret;
  }
  if (provider === "paystack") {
    if (
      secret.startsWith("sk_test_") ||
      secret.startsWith("sk_live_") ||
      secret.startsWith("pk_test_") ||
      secret.startsWith("pk_live_")
    ) {
      throw validationError();
    }
    return secret;
  }
  if (secret.startsWith("FLWSECK") || secret.startsWith("FLWPUBK")) {
    throw validationError();
  }
  return secret;
}

function assertActiveOverlapWindowMs(
  overlap: { readonly validUntil: Date; readonly revokedAt?: Date | undefined },
  evaluatedAtMs: number
): number {
  const validUntilMs = readDateTimestampMs(overlap.validUntil);
  if (overlap.revokedAt !== undefined) {
    readDateTimestampMs(overlap.revokedAt);
    throw validationError();
  }
  const remainingMs = validUntilMs - evaluatedAtMs;
  if (remainingMs <= 0 || remainingMs > MAX_OVERLAP_WINDOW_MS) {
    throw validationError();
  }
  return validUntilMs;
}

function registerSecretUniqueness(
  seenHashes: Set<string>,
  handle: SecretHandle | undefined
): void {
  if (handle === undefined) {
    return;
  }
  const stored = secretStore.get(handle);
  if (stored === undefined) {
    throw validationError();
  }
  const bytes = stored.kind === "bytes" ? stored.value : Buffer.from(stored.value, "utf8");
  const digest = sha256Hex(bytes);
  if (seenHashes.has(digest)) {
    throw validationError();
  }
  seenHashes.add(digest);
  if (stored.kind === "bytes") {
    // Also guard against reusing a vault key's canonical base64 text as a cron/admin/webhook secret.
    const b64Digest = sha256Hex(Buffer.from(Buffer.from(stored.value).toString("base64"), "utf8"));
    if (seenHashes.has(b64Digest)) {
      throw validationError();
    }
    seenHashes.add(b64Digest);
  }
}

function parseRedisUrl(rawUrl: string | undefined): ValidatedQueueConfig {
  if (
    typeof rawUrl !== "string" ||
    rawUrl.length === 0 ||
    rawUrl.length > MAX_DATABASE_URL_LENGTH ||
    ASCII_CONTROL_OR_WHITESPACE_PATTERN.test(rawUrl) ||
    rawUrl.includes("\\") ||
    rawUrl.includes("#")
  ) {
    throw validationError();
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw validationError();
  }
  if (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:") {
    throw validationError();
  }
  if (isUnspecifiedHost(parsed.hostname)) {
    throw validationError();
  }
  const tls = parsed.protocol === "rediss:";
  if (!tls && !isExactLoopbackHost(parsed.hostname)) {
    throw validationError();
  }
  const port = parsed.port === "" ? 6379 : Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw validationError();
  }
  return Object.freeze({
    mode: "bullmq",
    source: "url",
    host: unbracketHostname(parsed.hostname),
    port,
    tls,
    redisUrl: createSecretHandle({ kind: "string", value: rawUrl })
  });
}

const providerEnvVarMap: Record<
  ProviderId,
  {
    readonly api: RecognizedEnvVar;
    readonly apiPrev: RecognizedEnvVar;
    readonly webhook: RecognizedEnvVar;
    readonly webhookPrev: RecognizedEnvVar;
  }
> = {
  stripe: {
    api: "STRIPE_SECRET_KEY",
    apiPrev: "STRIPE_SECRET_KEY_PREVIOUS",
    webhook: "STRIPE_WEBHOOK_SECRET",
    webhookPrev: "STRIPE_WEBHOOK_SECRET_PREVIOUS"
  },
  paystack: {
    api: "PAYSTACK_SECRET_KEY",
    apiPrev: "PAYSTACK_SECRET_KEY_PREVIOUS",
    webhook: "PAYSTACK_WEBHOOK_SECRET",
    webhookPrev: "PAYSTACK_WEBHOOK_SECRET_PREVIOUS"
  },
  flutterwave: {
    api: "FLUTTERWAVE_SECRET_KEY",
    apiPrev: "FLUTTERWAVE_SECRET_KEY_PREVIOUS",
    webhook: "FLUTTERWAVE_WEBHOOK_SECRET",
    webhookPrev: "FLUTTERWAVE_WEBHOOK_SECRET_PREVIOUS"
  }
};

const fnSchema = z.custom<(...args: unknown[]) => unknown>((v) => typeof v === "function");
const dateSchema = z.custom<Date>((value) => {
  try {
    readDateTimestampMs(value);
    return true;
  } catch {
    return false;
  }
});
const scopeProofSchema = z.custom<VerifiedProviderScopeProof>(isVerifiedProviderScopeProof);

const overlapInputSchema = z.strictObject({
  validUntil: dateSchema,
  revokedAt: dateSchema.optional()
});

const previousApiCredentialSchema = z.strictObject({
  version: z.number().int().min(1).max(MAX_PG_INT32),
  validUntil: dateSchema,
  scopeProof: scopeProofSchema,
  eligible: z.literal(true),
  vaultSecretRef: z.string().regex(CANONICAL_UUID_V4_V7_PATTERN).optional(),
  revokedAt: dateSchema.optional(),
  autoFallbackOnAuthFailure: z.literal(false).optional()
});

const baseProviderSchema = {
  credentialSource: z.enum(["environment", "vault"]).optional(),
  credentialVersion: z.number().int().min(1).max(MAX_PG_INT32).optional(),
  vaultSecretRef: z.string().regex(CANONICAL_UUID_V4_V7_PATTERN).optional(),
  scopeProof: scopeProofSchema,
  webhookOverlap: overlapInputSchema.optional(),
  previousApiCredential: previousApiCredentialSchema.optional()
};

const providerInputSchema = z.discriminatedUnion("provider", [
  z.strictObject({
    provider: z.literal("stripe"),
    ...baseProviderSchema
  }),
  z.strictObject({
    provider: z.literal("paystack"),
    ...baseProviderSchema,
    webhookSigningMode: z.enum(["current", "legacy_api_secret"]).optional(),
    acknowledgedUnmigratedEndpoint: z.boolean().optional()
  }),
  z.strictObject({
    provider: z.literal("flutterwave"),
    ...baseProviderSchema,
    apiVersion: z.string().min(1).max(16).optional()
  })
]);

const rootConfigSchema = z.strictObject({
  environment: z.enum(["test", "live"]),
  deployment: z.enum(["deployed", "local"]).optional(),
  database: z
    .union([
      z.string().min(1).max(MAX_DATABASE_URL_LENGTH),
      z.custom<DatabasePoolLike>(isOpaquePoolHandle)
    ])
    .optional(),
  schema: z.string().optional(),
  referencePrefix: z.string().optional(),
  appOrigin: z.string().optional(),
  allowedDestinations: z.array(z.string()).max(50).optional(),
  providers: z.array(providerInputSchema).max(3).optional(),
  vault: z.strictObject({ enabled: z.boolean() }).optional(),
  cron: z.strictObject({ enabled: z.boolean() }).optional(),
  vercelCron: z.strictObject({ enabled: z.boolean() }).optional(),
  admin: z
    .discriminatedUnion("mode", [
      z.strictObject({ mode: z.literal("disabled") }),
      z.strictObject({ mode: z.literal("embedded"), authorize: fnSchema }),
      z.strictObject({ mode: z.literal("standalone") }),
      z.strictObject({ mode: z.literal("local_preview") })
    ])
    .optional(),
  queue: z
    .discriminatedUnion("mode", [
      z.strictObject({ mode: z.literal("postgres") }),
      z.strictObject({
        mode: z.literal("bullmq"),
        adapter: z.custom<QueueAdapterLike>(isOpaqueQueueAdapterHandle).optional()
      }),
      z.strictObject({ mode: z.literal("qstash") })
    ])
    .optional(),
  security: z
    .strictObject({
      checkoutSigningKey: z
        .union([
          z.string(),
          z.custom<Uint8Array>((v) => types.isUint8Array(v) && !types.isProxy(v))
        ])
        .optional(),
      tempDataEncryptionKey: z
        .union([
          z.string(),
          z.custom<Uint8Array>((v) => types.isUint8Array(v) && !types.isProxy(v))
        ])
        .optional()
    })
    .optional(),
  checkout: z.strictObject({ pullVerifyOnStatus: z.boolean().optional() }).optional(),
  plans: z
    .record(
      z.string().regex(PLAN_OR_PACK_KEY_PATTERN),
      z.strictObject({
        amountMinor: z.number(),
        currency: z.string().refine(isSupportedCurrency),
        interval: z.enum(["day", "week", "month", "year"]),
        entitlements: z.array(z.string().regex(ENTITLEMENT_KEY_PATTERN)).min(1).max(64),
        trialDays: z.number().int().min(1).max(365).optional()
      })
    )
    .optional(),
  packs: z
    .record(
      z.string().regex(PLAN_OR_PACK_KEY_PATTERN),
      z.strictObject({
        amountMinor: z.number(),
        currency: z.string().refine(isSupportedCurrency),
        creditAmount: z.number(),
        expiresInDays: z.number().int().min(1).max(3650).optional(),
        reversalPolicy: z.enum(["proportional", "retain"]).optional()
      })
    )
    .optional(),
  routing: z
    .strictObject({
      byCurrency: z
        .record(z.string().refine(isSupportedCurrency), z.enum(["stripe", "paystack", "flutterwave"]))
        .optional(),
      fallback: z.enum(["stripe", "paystack", "flutterwave"]).optional()
    })
    .optional(),
  resolveCustomer: fnSchema.optional(),
  hooks: z
    .strictObject({
      onPaymentSucceeded: fnSchema.optional(),
      onPaymentFailed: fnSchema.optional(),
      onRefundSucceeded: fnSchema.optional(),
      onRefundFailed: fnSchema.optional(),
      onSubscriptionActivated: fnSchema.optional(),
      onSubscriptionRenewed: fnSchema.optional(),
      onSubscriptionCanceled: fnSchema.optional(),
      onDisputeOpened: fnSchema.optional(),
      onDisputeResolved: fnSchema.optional()
    })
    .optional()
});

/**
 * Parses and validates startup configuration from explicit application `options` and `env`.
 *
 * Defaults & posture:
 * - Never reads `process.env` implicitly (`env` defaults to `{}`).
 * - `deployment` defaults to `"deployed"`, requiring HTTPS `appOrigin` and exact `allowedDestinations`.
 * - `schema` defaults to `"rooqx_pay"`; `referencePrefix` defaults to `"rqx"`.
 * - `admin` defaults to `{ mode: "disabled" }`; `queue` defaults to `{ mode: "postgres" }`;
 *   `cron` and `vercelCron` default to `{ enabled: false }`; `checkout.pullVerifyOnStatus` defaults to `true`.
 *
 * Scope, immutability & downstream obligations:
 * - Requires a {@link VerifiedProviderScopeProof} cryptographically bound to the selected credential
 *   secret (or `vaultSecretRef`) and verified at or before `evaluatedAt`.
 * - Wraps caller-owned pool handles, queue adapters, callbacks, secrets, and timestamps so incidental
 *   serialization (`JSON.stringify`, `util.inspect`) or `Date` mutations cannot leak or alter validated state.
 * - Runtime owners must recheck rotation `validUntil` deadlines and revocation state at use time.
 * - Throws `RooqxError("VALIDATION_ERROR")` (or `UNSUPPORTED_CAPABILITY` for deferred features such as
 *   Flutterwave non-v3 or QStash) without propagating raw Zod issues, secrets, or foreign causes.
 */
export function parseConfig(
  options: RooqxConfigInput,
  env: EnvInput = {},
  evaluatedAt: Date = new Date()
): ValidatedRooqxConfig {
  const safeEvaluatedAtMs = readDateTimestampMs(evaluatedAt);
  const safeEnv = readRecognizedEnv(env);

  if (!isPlainObject(options)) {
    throw validationError();
  }
  const snapshotted = snapshotConfigValue(options, [], new WeakSet());
  const parsed = rootConfigSchema.safeParse(snapshotted);
  if (!parsed.success) {
    throw validationError();
  }

  const input = parsed.data;
  const environment = input.environment;
  const deployment: DeploymentPosture = input.deployment ?? "deployed";

  // Fail closed when local posture is combined with live mode or production/Vercel runtime markers.
  if (
    deployment === "local" &&
    (environment === "live" ||
      safeEnv.NODE_ENV === "production" ||
      safeEnv.VERCEL === "1" ||
      safeEnv.VERCEL === "true")
  ) {
    throw validationError();
  }

  // 1. Database (injected pool OR validated PostgreSQL URL, rejecting simultaneous conflicts).
  let database: ValidatedDatabaseConfig;
  if (input.database === undefined) {
    if (safeEnv.DATABASE_URL === undefined) {
      throw validationError();
    }
    database = parseDatabaseUrl(safeEnv.DATABASE_URL);
  } else if (typeof input.database === "string") {
    if (safeEnv.DATABASE_URL !== undefined && safeEnv.DATABASE_URL !== input.database) {
      throw validationError();
    }
    database = parseDatabaseUrl(input.database);
  } else {
    if (safeEnv.DATABASE_URL !== undefined) {
      throw validationError();
    }
    database = Object.freeze({
      kind: "pool",
      pool: createRedactedHandle<DatabasePoolHandle>(
        poolHandleStore as WeakMap<object, unknown>,
        input.database
      ),
      owned: false
    });
  }

  const schema =
    input.schema === undefined ? DEFAULT_DATABASE_SCHEMA : validateDatabaseSchema(input.schema);
  const referencePrefix =
    input.referencePrefix === undefined
      ? DEFAULT_REFERENCE_PREFIX
      : validateReferencePrefix(input.referencePrefix);

  // 2. Application origin and exact registered destinations.
  const requireDeployedOriginAndDestinations =
    deployment === "deployed" || environment === "live";
  if (requireDeployedOriginAndDestinations && input.appOrigin === undefined) {
    throw validationError();
  }

  const appOrigin =
    input.appOrigin === undefined
      ? undefined
      : validateApplicationOrigin(input.appOrigin, {
          allowLoopbackHttp: deployment === "local" && environment === "test"
        });

  if (requireDeployedOriginAndDestinations) {
    if (input.allowedDestinations === undefined || input.allowedDestinations.length === 0) {
      throw validationError();
    }
  } else if (
    input.allowedDestinations !== undefined &&
    input.allowedDestinations.length > 0 &&
    appOrigin === undefined
  ) {
    throw validationError();
  }

  const canonicalDestinations: string[] = [];
  const destinationSet = new Set<string>();
  if (input.allowedDestinations !== undefined) {
    for (const rawDest of input.allowedDestinations) {
      const canonical = canonicalizeDestinationEntry(rawDest, appOrigin);
      if (destinationSet.has(canonical)) {
        throw validationError();
      }
      destinationSet.add(canonical);
      canonicalDestinations.push(canonical);
    }
  }

  // 3. Optional vault keyring.
  const vault = parseEncryptionKeys(safeEnv);
  if (input.vault?.enabled === false && vault.enabled) {
    throw validationError();
  }
  if (input.vault?.enabled === true && !vault.enabled) {
    throw validationError();
  }

  const seenSecretHashes = new Set<string>();
  if (vault.enabled) {
    for (const entry of vault.keys) {
      registerSecretUniqueness(seenSecretHashes, entry.key);
    }
  }

  // 4. Providers, credential-bound scope proof, Paystack legacy opt-in, and bounded rotation overlap.
  const validatedProviders: ValidatedProviderConfig[] = [];
  const configuredProviderIds = new Set<ProviderId>();

  for (const entry of input.providers ?? []) {
    if (configuredProviderIds.has(entry.provider)) {
      throw validationError();
    }
    configuredProviderIds.add(entry.provider);

    if (entry.provider === "flutterwave" && entry.apiVersion !== undefined && entry.apiVersion !== "v3") {
      throw unsupportedError();
    }

    const credentialSource: CredentialSource = entry.credentialSource ?? "environment";
    const credentialVersion = entry.credentialVersion ?? 1;

    if (credentialSource === "vault" && !vault.enabled) {
      throw validationError();
    }

    const proof = verifiedScopeProofStore.get(entry.scopeProof);
    if (
      proof === undefined ||
      proof.provider !== entry.provider ||
      proof.environment !== environment ||
      proof.credentialVersion !== credentialVersion ||
      proof.credentialSource !== credentialSource ||
      proof.verifiedAtMs > safeEvaluatedAtMs
    ) {
      throw validationError();
    }

    const envKeys = providerEnvVarMap[entry.provider];
    const isPaystackLegacy =
      entry.provider === "paystack" && entry.webhookSigningMode === "legacy_api_secret";
    if (isPaystackLegacy && entry.acknowledgedUnmigratedEndpoint !== true) {
      throw validationError();
    }
    if (
      entry.provider === "paystack" &&
      entry.webhookSigningMode !== "legacy_api_secret" &&
      entry.acknowledgedUnmigratedEndpoint === true
    ) {
      throw validationError();
    }
    if (isPaystackLegacy && entry.webhookOverlap !== undefined) {
      throw validationError();
    }

    let apiSecretHandle: SecretHandle | undefined;
    let prevApiSecretHandle: SecretHandle | undefined;
    let webhookSecretHandle: SecretHandle | undefined;
    let prevWebhookSecretHandle: SecretHandle | undefined;
    let activeBindingMaterial: string;
    let prevBindingMaterial: string | undefined;

    if (credentialSource === "vault") {
      if (entry.vaultSecretRef === undefined) {
        throw validationError();
      }
      activeBindingMaterial = entry.vaultSecretRef;

      // Reject simultaneous environment secrets when a provider explicitly selects vault storage.
      if (
        safeEnv[envKeys.api] !== undefined ||
        safeEnv[envKeys.apiPrev] !== undefined ||
        safeEnv[envKeys.webhook] !== undefined ||
        safeEnv[envKeys.webhookPrev] !== undefined
      ) {
        throw validationError();
      }
    } else {
      if (entry.vaultSecretRef !== undefined) {
        throw validationError();
      }
      const apiSecret = validateProviderApiSecret(entry.provider, environment, safeEnv[envKeys.api]);
      activeBindingMaterial = apiSecret;
      apiSecretHandle = createSecretHandle({ kind: "string", value: apiSecret });
      registerSecretUniqueness(seenSecretHashes, apiSecretHandle);

      if (isPaystackLegacy) {
        if (safeEnv[envKeys.webhook] !== undefined || safeEnv[envKeys.webhookPrev] !== undefined) {
          throw validationError();
        }
        webhookSecretHandle = apiSecretHandle;
      } else {
        const webhookSecret = validateProviderWebhookSecret(entry.provider, safeEnv[envKeys.webhook]);
        webhookSecretHandle = createSecretHandle({ kind: "string", value: webhookSecret });
        registerSecretUniqueness(seenSecretHashes, webhookSecretHandle);
      }

      if (safeEnv[envKeys.apiPrev] !== undefined) {
        if (entry.previousApiCredential === undefined) {
          throw validationError();
        }
        const prevApiSecret = validateProviderApiSecret(
          entry.provider,
          environment,
          safeEnv[envKeys.apiPrev]
        );
        prevBindingMaterial = prevApiSecret;
        prevApiSecretHandle = createSecretHandle({ kind: "string", value: prevApiSecret });
        registerSecretUniqueness(seenSecretHashes, prevApiSecretHandle);
      } else if (entry.previousApiCredential !== undefined) {
        throw validationError();
      }

      if (safeEnv[envKeys.webhookPrev] !== undefined) {
        if (entry.webhookOverlap === undefined) {
          throw validationError();
        }
        const prevWebhookSecret = validateProviderWebhookSecret(
          entry.provider,
          safeEnv[envKeys.webhookPrev]
        );
        prevWebhookSecretHandle = createSecretHandle({ kind: "string", value: prevWebhookSecret });
        registerSecretUniqueness(seenSecretHashes, prevWebhookSecretHandle);
      } else if (entry.webhookOverlap !== undefined) {
        throw validationError();
      }
    }

    const expectedActiveMac = computeCredentialBindingMac(
      entry.provider,
      environment,
      credentialSource,
      activeBindingMaterial
    );
    if (!crypto.timingSafeEqual(expectedActiveMac, proof.bindingMac)) {
      throw validationError();
    }

    let validatedPreviousApi: ValidatedApiCredentialConfig["previous"];
    if (entry.previousApiCredential !== undefined) {
      const prevSpec = entry.previousApiCredential;
      if (prevSpec.version === credentialVersion) {
        throw validationError();
      }
      if (credentialSource === "vault") {
        if (prevSpec.vaultSecretRef === undefined || prevSpec.vaultSecretRef === entry.vaultSecretRef) {
          throw validationError();
        }
        prevBindingMaterial = prevSpec.vaultSecretRef;
      } else if (prevSpec.vaultSecretRef !== undefined || prevBindingMaterial === undefined) {
        throw validationError();
      }

      const prevValidUntilMs = assertActiveOverlapWindowMs(prevSpec, safeEvaluatedAtMs);
      const prevProof = verifiedScopeProofStore.get(prevSpec.scopeProof);
      if (
        prevProof === undefined ||
        prevProof.provider !== entry.provider ||
        prevProof.environment !== environment ||
        prevProof.credentialVersion !== prevSpec.version ||
        prevProof.credentialSource !== credentialSource ||
        prevProof.merchantRef !== proof.merchantRef ||
        prevProof.verifiedAtMs > safeEvaluatedAtMs
      ) {
        throw validationError();
      }
      const expectedPrevMac = computeCredentialBindingMac(
        entry.provider,
        environment,
        credentialSource,
        prevBindingMaterial
      );
      if (!crypto.timingSafeEqual(expectedPrevMac, prevProof.bindingMac)) {
        throw validationError();
      }

      const prevRecord: Record<string, unknown> = {
        version: prevSpec.version,
        eligible: true as const,
        autoFallbackOnAuthFailure: false as const,
        ...(prevSpec.vaultSecretRef === undefined ? {} : { vaultSecretRef: prevSpec.vaultSecretRef }),
        ...(prevApiSecretHandle === undefined ? {} : { secret: prevApiSecretHandle })
      };
      defineImmutableDateGetter(prevRecord, "validUntil", prevValidUntilMs);
      validatedPreviousApi = Object.freeze(prevRecord) as unknown as ValidatedApiCredentialConfig["previous"];
    }

    let validatedWebhookOverlap: ValidatedWebhookSigningConfig["overlap"];
    if (entry.webhookOverlap !== undefined) {
      const overlapValidUntilMs = assertActiveOverlapWindowMs(entry.webhookOverlap, safeEvaluatedAtMs);
      const overlapRecord: Record<string, unknown> = {
        ...(prevWebhookSecretHandle === undefined ? {} : { secret: prevWebhookSecretHandle })
      };
      defineImmutableDateGetter(overlapRecord, "validUntil", overlapValidUntilMs);
      validatedWebhookOverlap = Object.freeze(
        overlapRecord
      ) as unknown as ValidatedWebhookSigningConfig["overlap"];
    }

    const merchantRecord: Record<string, unknown> = {
      merchantRef: proof.merchantRef,
      method: proof.method,
      ...(proof.approvedBy === undefined ? {} : { approvedBy: proof.approvedBy }),
      ...(proof.evidenceRef === undefined ? {} : { evidenceRef: proof.evidenceRef })
    };
    defineImmutableDateGetter(merchantRecord, "verifiedAt", proof.verifiedAtMs);
    const merchant = Object.freeze(merchantRecord) as unknown as ValidatedMerchantIdentity;

    const apiCredential: ValidatedApiCredentialConfig = Object.freeze({
      version: credentialVersion,
      source: credentialSource,
      ...(entry.vaultSecretRef === undefined ? {} : { vaultSecretRef: entry.vaultSecretRef }),
      ...(apiSecretHandle === undefined ? {} : { secret: apiSecretHandle }),
      ...(validatedPreviousApi === undefined ? {} : { previous: validatedPreviousApi })
    });

    const webhookSigning: ValidatedWebhookSigningConfig = Object.freeze({
      mode: isPaystackLegacy ? "legacy_api_secret" : "current",
      ...(isPaystackLegacy ? { acknowledgedUnmigratedEndpoint: true as const } : {}),
      ...(webhookSecretHandle === undefined ? {} : { secret: webhookSecretHandle }),
      ...(validatedWebhookOverlap === undefined ? {} : { overlap: validatedWebhookOverlap })
    });

    validatedProviders.push(
      Object.freeze({
        provider: entry.provider,
        ...(entry.provider === "flutterwave" ? { apiVersion: "v3" as const } : {}),
        merchant,
        apiCredential,
        webhookSigning
      })
    );
  }

  // 5. Operations: cron, Vercel cron, admin, queue, and separate application security keys.
  const cron = input.cron?.enabled
    ? (() => {
        const handle = createSecretHandle({
          kind: "string",
          value: validateStrongSecretString(safeEnv.RQXP_CRON_SECRET, MIN_OPERATOR_SECRET_BYTES)
        });
        registerSecretUniqueness(seenSecretHashes, handle);
        return Object.freeze({ enabled: true as const, secret: handle });
      })()
    : Object.freeze({ enabled: false as const });

  const vercelCron = input.vercelCron?.enabled
    ? (() => {
        const handle = createSecretHandle({
          kind: "string",
          value: validateStrongSecretString(safeEnv.CRON_SECRET, MIN_OPERATOR_SECRET_BYTES)
        });
        registerSecretUniqueness(seenSecretHashes, handle);
        return Object.freeze({ enabled: true as const, secret: handle });
      })()
    : Object.freeze({ enabled: false as const });

  let admin: ValidatedAdminConfig;
  const adminInput = input.admin ?? { mode: "disabled" as const };
  if (adminInput.mode === "disabled") {
    admin = Object.freeze({ mode: "disabled" });
  } else if (adminInput.mode === "embedded") {
    admin = Object.freeze({
      mode: "embedded",
      authorize: createRedactedHandle<CallbackHandle<(request: unknown) => unknown>>(
        callbackHandleStore as WeakMap<object, unknown>,
        adminInput.authorize
      )
    });
  } else if (adminInput.mode === "standalone") {
    const handle = createSecretHandle({
      kind: "string",
      value: validateStrongSecretString(safeEnv.ROOQX_ADMIN_SECRET, MIN_OPERATOR_SECRET_BYTES)
    });
    registerSecretUniqueness(seenSecretHashes, handle);
    admin = Object.freeze({ mode: "standalone", secret: handle });
  } else {
    if (deployment !== "local" || environment !== "test") {
      throw validationError();
    }
    admin = Object.freeze({ mode: "local_preview", readOnly: true });
  }

  let queue: ValidatedQueueConfig;
  const queueInput = input.queue ?? { mode: "postgres" as const };
  if (queueInput.mode === "postgres") {
    queue = Object.freeze({ mode: "postgres" });
  } else if (queueInput.mode === "qstash") {
    throw unsupportedError();
  } else if (queueInput.adapter !== undefined) {
    if (safeEnv.REDIS_URL !== undefined) {
      throw validationError();
    }
    queue = Object.freeze({
      mode: "bullmq",
      source: "handle",
      adapter: createRedactedHandle<QueueAdapterHandle>(
        queueAdapterHandleStore as WeakMap<object, unknown>,
        queueInput.adapter
      )
    });
  } else {
    queue = parseRedisUrl(safeEnv.REDIS_URL);
  }

  const checkoutSigningKey =
    input.security?.checkoutSigningKey === undefined
      ? undefined
      : validateSecurityMaterial(input.security.checkoutSigningKey);
  const tempDataEncryptionKey =
    input.security?.tempDataEncryptionKey === undefined
      ? undefined
      : validateSecurityMaterial(input.security.tempDataEncryptionKey);
  registerSecretUniqueness(seenSecretHashes, checkoutSigningKey);
  registerSecretUniqueness(seenSecretHashes, tempDataEncryptionKey);

  // 6. PRD domain options: checkout polling, plans, packs, routing, resolveCustomer, hooks.
  const plans: Record<string, ValidatedPlanConfig> = {};
  if (input.plans !== undefined) {
    for (const [planId, plan] of Object.entries(input.plans)) {
      const uniqueEntitlements = new Set(plan.entitlements);
      if (uniqueEntitlements.size !== plan.entitlements.length) {
        throw validationError();
      }
      const amountMinor = assertPositivePrincipalMinor(safeNumberToMinorUnits(plan.amountMinor));
      plans[planId] = Object.freeze({
        amountMinor,
        currency: plan.currency as SupportedCurrency,
        interval: plan.interval,
        entitlements: Object.freeze([...plan.entitlements]),
        ...(plan.trialDays === undefined ? {} : { trialDays: plan.trialDays })
      });
    }
  }

  const packs: Record<string, ValidatedPackConfig> = {};
  if (input.packs !== undefined) {
    for (const [packId, pack] of Object.entries(input.packs)) {
      const amountMinor = assertPositivePrincipalMinor(safeNumberToMinorUnits(pack.amountMinor));
      const creditAmount = assertPositivePrincipalMinor(safeNumberToMinorUnits(pack.creditAmount));
      packs[packId] = Object.freeze({
        amountMinor,
        currency: pack.currency as SupportedCurrency,
        creditAmount,
        ...(pack.expiresInDays === undefined ? {} : { expiresInDays: pack.expiresInDays }),
        reversalPolicy: pack.reversalPolicy ?? "proportional"
      });
    }
  }

  const byCurrency: Partial<Record<SupportedCurrency, ProviderId>> = {};
  if (input.routing?.byCurrency !== undefined) {
    for (const [currency, provider] of Object.entries(input.routing.byCurrency)) {
      if (!configuredProviderIds.has(provider)) {
        throw validationError();
      }
      byCurrency[currency as SupportedCurrency] = provider;
    }
  }
  if (input.routing?.fallback !== undefined && !configuredProviderIds.has(input.routing.fallback)) {
    throw validationError();
  }

  const validatedHooks: Record<string, CallbackHandle<(event: unknown) => unknown>> = {};
  if (input.hooks !== undefined) {
    for (const [hookName, hookFn] of Object.entries(input.hooks)) {
      if (typeof hookFn === "function") {
        validatedHooks[hookName] = createRedactedHandle<
          CallbackHandle<(event: unknown) => unknown>
        >(callbackHandleStore as WeakMap<object, unknown>, hookFn);
      }
    }
  }

  const result: ValidatedRooqxConfig = Object.freeze({
    environment,
    deployment,
    database,
    schema,
    referencePrefix,
    ...(appOrigin === undefined ? {} : { appOrigin }),
    allowedDestinations: Object.freeze(canonicalDestinations),
    providers: Object.freeze(validatedProviders),
    vault,
    cron,
    vercelCron,
    admin,
    queue,
    security: Object.freeze({
      ...(checkoutSigningKey === undefined ? {} : { checkoutSigningKey }),
      ...(tempDataEncryptionKey === undefined ? {} : { tempDataEncryptionKey })
    }),
    checkout: Object.freeze({
      pullVerifyOnStatus: input.checkout?.pullVerifyOnStatus ?? true
    }),
    plans: Object.freeze(plans),
    packs: Object.freeze(packs),
    routing: Object.freeze({
      byCurrency: Object.freeze(byCurrency),
      ...(input.routing?.fallback === undefined ? {} : { fallback: input.routing.fallback })
    }),
    ...(input.resolveCustomer === undefined
      ? {}
      : {
          resolveCustomer: createRedactedHandle<CallbackHandle<(externalId: string) => unknown>>(
            callbackHandleStore as WeakMap<object, unknown>,
            input.resolveCustomer
          )
        }),
    hooks: Object.freeze(validatedHooks) as Readonly<ValidatedLifecycleHooks>
  });

  validatedConfigDestinationsStore.set(result, new Set(canonicalDestinations));
  return result;
}
