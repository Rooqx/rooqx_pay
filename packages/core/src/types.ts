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
  | "start_new_session"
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
    readonly outcome: "not_applied";
    readonly retryable: false;
    readonly nextAction: "start_new_session";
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
