import type {
  Environment,
  ErrorNextAction,
  ErrorOutcome,
  ProviderId,
  RooqxErrorCode,
  SafeError,
  SafeErrorByCode,
  SafeErrorContext
} from "../types";

export type {
  Environment,
  ErrorNextAction,
  ErrorOutcome,
  ProviderId,
  RooqxErrorCode,
  SafeError,
  SafeErrorByCode,
  SafeErrorContext
};

/** Optional non-sensitive context accepted when constructing a `RooqxError`. */
export type RooqxErrorOptions = SafeErrorContext;

/** Union of all concrete `RooqxError` variants for exhaustive `switch (err.code)` handling. */
export type AnyRooqxError = {
  [K in RooqxErrorCode]: RooqxError<K>;
}[RooqxErrorCode];

type ErrorDefinitionMap = {
  readonly [K in RooqxErrorCode]: {
    readonly message: string;
    readonly outcome: SafeErrorByCode[K]["outcome"];
    readonly retryable: SafeErrorByCode[K]["retryable"];
    readonly nextAction: SafeErrorByCode[K]["nextAction"];
  };
};

// Library-owned safe messages and fixed recovery invariants keep raw causes and inputs out of diagnostics.
const ERROR_DEFINITIONS: ErrorDefinitionMap = {
  IDEMPOTENCY_CONFLICT: {
    message: "This idempotency key was already used with different request terms.",
    outcome: "not_applied",
    retryable: false,
    nextAction: "resolve_conflict"
  },
  IDEMPOTENCY_IN_PROGRESS: {
    message: "An operation with this idempotency key is already in progress.",
    outcome: "in_progress",
    retryable: false,
    nextAction: "wait_or_check_status"
  },
  SESSION_EXPIRED: {
    message: "This checkout session has expired and cannot be used to start payment.",
    outcome: "not_applied",
    retryable: false,
    nextAction: "start_new_session"
  },
  IDEMPOTENCY_KEY_REQUIRED: {
    message: "A durable idempotency key is required before starting this operation.",
    outcome: "not_applied",
    retryable: false,
    nextAction: "fix_input"
  },
  VALIDATION_ERROR: {
    message: "The request contains invalid or out-of-range parameters.",
    outcome: "not_applied",
    retryable: false,
    nextAction: "fix_input"
  },
  UNSUPPORTED_CAPABILITY: {
    message: "The selected provider or configuration does not support this operation.",
    outcome: "not_applied",
    retryable: false,
    nextAction: "fix_input"
  },
  TRANSACTION_ROLLBACK: {
    message: "The database transaction rolled back and no changes were applied.",
    outcome: "not_applied",
    retryable: true,
    nextAction: "retry_same_operation"
  },
  // A lost commit reply or uncertain provider send can hide a completed write.
  // Look up the same operation before retrying; never issue a fresh financial send.
  OUTCOME_UNKNOWN: {
    message: "The outcome of this operation could not be confirmed.",
    outcome: "unknown",
    retryable: false,
    nextAction: "reconcile_operation"
  },
  INTERNAL_ERROR: {
    message: "An unexpected internal error occurred and the outcome could not be confirmed.",
    outcome: "unknown",
    retryable: false,
    nextAction: "reconcile_operation"
  }
};

/** Ordered list of all machine-readable `RooqxErrorCode` values. */
export const ROOQX_ERROR_CODES = Object.freeze([
  "IDEMPOTENCY_CONFLICT",
  "IDEMPOTENCY_IN_PROGRESS",
  "SESSION_EXPIRED",
  "IDEMPOTENCY_KEY_REQUIRED",
  "VALIDATION_ERROR",
  "UNSUPPORTED_CAPABILITY",
  "TRANSACTION_ROLLBACK",
  "OUTCOME_UNKNOWN",
  "INTERNAL_ERROR"
] as const satisfies readonly RooqxErrorCode[]);

const ALLOWED_PROVIDERS: ReadonlySet<string> = new Set<ProviderId>([
  "stripe",
  "paystack",
  "flutterwave"
]);

const ALLOWED_ENVIRONMENTS: ReadonlySet<string> = new Set<Environment>([
  "test",
  "live"
]);

const INTERNAL_FALLBACK: SafeError<"INTERNAL_ERROR"> = Object.freeze({
  code: "INTERNAL_ERROR",
  message: ERROR_DEFINITIONS.INTERNAL_ERROR.message,
  outcome: "unknown",
  retryable: false,
  nextAction: "reconcile_operation"
});

// Identity-keyed store prevents forged objects or hostile getters from influencing safe diagnostics or retries.
const safeErrorStore = new WeakMap<object, SafeError>();

function readDataDescriptor(target: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  // Skip accessor properties so untrusted option objects cannot trigger side effects during construction.
  if (descriptor === undefined || !("value" in descriptor)) {
    return undefined;
  }
  return descriptor.value;
}

function sanitizeContext(options: unknown): SafeErrorContext {
  if (typeof options !== "object" || options === null) {
    return {};
  }

  const rawProvider = readDataDescriptor(options, "provider");
  const rawEnvironment = readDataDescriptor(options, "environment");
  const provider =
    typeof rawProvider === "string" && ALLOWED_PROVIDERS.has(rawProvider)
      ? (rawProvider as ProviderId)
      : undefined;
  const environment =
    typeof rawEnvironment === "string" && ALLOWED_ENVIRONMENTS.has(rawEnvironment)
      ? (rawEnvironment as Environment)
      : undefined;

  if (provider !== undefined && environment !== undefined) {
    return { provider, environment };
  }
  if (provider !== undefined) {
    return { provider };
  }
  if (environment !== undefined) {
    return { environment };
  }
  return {};
}

function buildSafeSnapshot(
  code: RooqxErrorCode,
  context: SafeErrorContext
): SafeError {
  const def = ERROR_DEFINITIONS[code];
  const base = {
    code,
    message: def.message,
    outcome: def.outcome,
    retryable: def.retryable,
    nextAction: def.nextAction
  };

  if (context.provider !== undefined && context.environment !== undefined) {
    return Object.freeze({
      ...base,
      provider: context.provider,
      environment: context.environment
    }) as unknown as SafeError;
  }
  if (context.provider !== undefined) {
    return Object.freeze({
      ...base,
      provider: context.provider
    }) as unknown as SafeError;
  }
  if (context.environment !== undefined) {
    return Object.freeze({
      ...base,
      environment: context.environment
    }) as unknown as SafeError;
  }
  return Object.freeze(base) as unknown as SafeError;
}

/**
 * Pure domain error carrying a stable machine-readable code, a library-chosen safe message,
 * and explicit recovery semantics. Callers must inspect `code`, `outcome`, or `nextAction`
 * (or pass the error to `toSafeError` / `canRetrySameOperation`) rather than matching prose.
 */
export class RooqxError<
  TCode extends RooqxErrorCode = RooqxErrorCode
> extends Error {
  declare readonly code: SafeErrorByCode[TCode]["code"];
  declare readonly outcome: SafeErrorByCode[TCode]["outcome"];
  declare readonly retryable: SafeErrorByCode[TCode]["retryable"];
  declare readonly nextAction: SafeErrorByCode[TCode]["nextAction"];
  declare readonly provider?: ProviderId;
  declare readonly environment?: Environment;

  constructor(code: TCode, options?: RooqxErrorOptions) {
    // Fail closed to INTERNAL_ERROR if an untyped caller supplies an unrecognized code at runtime.
    const resolvedCode: RooqxErrorCode =
      typeof code === "string" &&
      Object.prototype.hasOwnProperty.call(ERROR_DEFINITIONS, code)
        ? code
        : "INTERNAL_ERROR";

    const context = sanitizeContext(options);
    const snapshot = buildSafeSnapshot(resolvedCode, context);

    super(snapshot.message);

    // Keep Error.name and Error.message non-enumerable; expose allowlisted fields as immutable properties.
    Object.defineProperty(this, "name", {
      value: "RooqxError",
      enumerable: false,
      writable: false,
      configurable: false
    });
    Object.defineProperty(this, "message", {
      value: snapshot.message,
      enumerable: false,
      writable: false,
      configurable: false
    });

    for (const [key, value] of Object.entries(snapshot)) {
      if (key === "message") {
        continue;
      }
      Object.defineProperty(this, key, {
        value,
        enumerable: true,
        writable: false,
        configurable: false
      });
    }

    safeErrorStore.set(this, snapshot);
  }

  /**
   * Returns a fresh allowlisted DTO safe for JSON serialization and logs.
   * Invoking this method on a non-`RooqxError` object falls back to `INTERNAL_ERROR`.
   */
  toJSON(): SafeError<TCode> {
    return toSafeError(this) as SafeError<TCode>;
  }
}

/**
 * Type guard verifying that `value` is a genuine `RooqxError` created by this module.
 * Uses WeakMap identity lookup so forged objects and hostile getters are never inspected.
 */
export function isRooqxError(value: unknown): value is AnyRooqxError {
  return typeof value === "object" && value !== null && safeErrorStore.has(value);
}

/**
 * Converts any thrown or caught value into a fresh, allowlisted `SafeError` snapshot.
 * Unknown errors, nested causes, forged objects, and proxies yield a fixed `INTERNAL_ERROR`.
 */
export function toSafeError(value: unknown): SafeError {
  if (typeof value === "object" && value !== null) {
    const stored = safeErrorStore.get(value);
    if (stored !== undefined) {
      return { ...stored };
    }
  }
  return { ...INTERNAL_FALLBACK };
}

/**
 * Returns `true` only for a genuine `RooqxError` whose outcome is proved `"not_applied"`
 * and safe to retry with the same command identity (currently `TRANSACTION_ROLLBACK`).
 */
export function canRetrySameOperation(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const stored = safeErrorStore.get(value);
  return (
    stored !== undefined &&
    stored.outcome === "not_applied" &&
    stored.retryable === true &&
    stored.nextAction === "retry_same_operation"
  );
}
