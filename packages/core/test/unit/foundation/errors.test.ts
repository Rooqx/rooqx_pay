import { describe, expect, test } from "vitest";
import {
  ROOQX_ERROR_CODES,
  RooqxError,
  canRetrySameOperation,
  isRooqxError,
  toSafeError,
  type AnyRooqxError,
  type ErrorNextAction,
  type RooqxErrorCode,
  type SafeError
} from "../../../src/foundation/errors";

function assertNever(value: never): never {
  throw new Error(`Unexpected error variant: ${String(value)}`);
}

function classifyNextStep(safe: SafeError): string {
  switch (safe.code) {
    case "IDEMPOTENCY_CONFLICT":
    case "IDEMPOTENCY_IN_PROGRESS":
    case "SESSION_EXPIRED":
    case "IDEMPOTENCY_KEY_REQUIRED":
    case "VALIDATION_ERROR":
    case "UNSUPPORTED_CAPABILITY":
    case "TRANSACTION_ROLLBACK":
    case "OUTCOME_UNKNOWN":
    case "INTERNAL_ERROR":
      return `${safe.outcome}:${safe.retryable}:${safe.nextAction}`;
    default:
      return assertNever(safe);
  }
}

function classifyErrorInstance(err: AnyRooqxError): string {
  switch (err.code) {
    case "IDEMPOTENCY_CONFLICT":
    case "IDEMPOTENCY_IN_PROGRESS":
    case "SESSION_EXPIRED":
    case "IDEMPOTENCY_KEY_REQUIRED":
    case "VALIDATION_ERROR":
    case "UNSUPPORTED_CAPABILITY":
    case "TRANSACTION_ROLLBACK":
    case "OUTCOME_UNKNOWN":
    case "INTERNAL_ERROR":
      return `${err.code}:${err.nextAction}`;
    default:
      return assertNever(err);
  }
}

describe("foundation typed errors (RQXP-1B.2)", () => {
  test("creates typed RooqxError instances with stable codes and safe library messages", () => {
    expect(ROOQX_ERROR_CODES).toEqual([
      "IDEMPOTENCY_CONFLICT",
      "IDEMPOTENCY_IN_PROGRESS",
      "SESSION_EXPIRED",
      "IDEMPOTENCY_KEY_REQUIRED",
      "VALIDATION_ERROR",
      "UNSUPPORTED_CAPABILITY",
      "TRANSACTION_ROLLBACK",
      "OUTCOME_UNKNOWN",
      "INTERNAL_ERROR"
    ]);

    for (const code of ROOQX_ERROR_CODES) {
      const error = new RooqxError(code);
      expect(error).toBeInstanceOf(Error);
      expect(error).toBeInstanceOf(RooqxError);
      expect(error.name).toBe("RooqxError");
      expect(error.code).toBe(code);
      expect(typeof error.message).toBe("string");
      expect(error.message.length).toBeGreaterThan(10);
      expect(isRooqxError(error)).toBe(true);

      const safe = toSafeError(error);
      expect(classifyNextStep(safe)).toBe(
        `${safe.outcome}:${safe.retryable}:${safe.nextAction}`
      );
      expect(classifyErrorInstance(error as AnyRooqxError)).toBe(
        `${error.code}:${error.nextAction}`
      );
    }
  });

  test("preserves optional valid provider and environment and omits absent context keys", () => {
    const bare = new RooqxError("VALIDATION_ERROR");
    const bareSafe = toSafeError(bare);
    expect(Object.keys(bareSafe).sort()).toEqual([
      "code",
      "message",
      "nextAction",
      "outcome",
      "retryable"
    ]);
    expect("provider" in bareSafe).toBe(false);
    expect("environment" in bareSafe).toBe(false);
    expect("provider" in bare).toBe(false);
    expect("environment" in bare).toBe(false);

    const scoped = new RooqxError("UNSUPPORTED_CAPABILITY", {
      provider: "paystack",
      environment: "test"
    });
    const scopedSafe = toSafeError(scoped);
    expect(Object.keys(scopedSafe).sort()).toEqual([
      "code",
      "environment",
      "message",
      "nextAction",
      "outcome",
      "provider",
      "retryable"
    ]);
    expect(scopedSafe.provider).toBe("paystack");
    expect(scopedSafe.environment).toBe("test");
    expect(scoped.provider).toBe("paystack");
    expect(scoped.environment).toBe("test");
  });

  test("protects RFC-003 command identity and distinguishes missing identity from conflicts", () => {
    const conflict = new RooqxError("IDEMPOTENCY_CONFLICT");
    const inProgress = new RooqxError("IDEMPOTENCY_IN_PROGRESS");
    const expired = new RooqxError("SESSION_EXPIRED");
    const missingKey = new RooqxError("IDEMPOTENCY_KEY_REQUIRED");

    expect(conflict.outcome).toBe("not_applied");
    expect(conflict.retryable).toBe(false);
    expect(conflict.nextAction).toBe("resolve_conflict");
    expect(canRetrySameOperation(conflict)).toBe(false);

    expect(inProgress.outcome).toBe("in_progress");
    expect(inProgress.retryable).toBe(false);
    expect(inProgress.nextAction).toBe("wait_or_check_status");
    expect(canRetrySameOperation(inProgress)).toBe(false);

    expect(expired.outcome).toBe("unknown");
    expect(expired.retryable).toBe(false);
    expect(expired.nextAction).toBe("wait_or_check_status");
    expect(expired.message).toBe(
      "This checkout session has expired. Check the existing order before continuing."
    );
    expect(canRetrySameOperation(expired)).toBe(false);
    expect(toSafeError(expired)).toEqual({
      code: "SESSION_EXPIRED",
      message: "This checkout session has expired. Check the existing order before continuing.",
      outcome: "unknown",
      retryable: false,
      nextAction: "wait_or_check_status"
    });
    expect(JSON.parse(JSON.stringify(expired))).toEqual(toSafeError(expired));

    // Pending, expired, conflicting, rollback, and uncertain operations remain distinct.
    expect(new Set([
      inProgress.outcome,
      expired.outcome,
      conflict.outcome
    ]).size).toBe(3);

    expect(missingKey.outcome).toBe("not_applied");
    expect(missingKey.retryable).toBe(false);
    expect(missingKey.nextAction).toBe("fix_input");
    expect(canRetrySameOperation(missingKey)).toBe(false);
  });

  test("makes ambiguous outcomes safe and permits retry only on confirmed rollback", () => {
    const rollback = new RooqxError("TRANSACTION_ROLLBACK");
    expect(rollback.outcome).toBe("not_applied");
    expect(rollback.retryable).toBe(true);
    expect(rollback.nextAction).toBe("retry_same_operation");
    expect(canRetrySameOperation(rollback)).toBe(true);

    const uncertainCommit = new RooqxError("OUTCOME_UNKNOWN");
    expect(uncertainCommit.outcome).toBe("unknown");
    expect(uncertainCommit.retryable).toBe(false);
    expect(uncertainCommit.nextAction).toBe("reconcile_operation");
    expect(canRetrySameOperation(uncertainCommit)).toBe(false);

    const uncertainSend = new RooqxError("OUTCOME_UNKNOWN", {
      provider: "flutterwave",
      environment: "live"
    });
    expect(uncertainSend.outcome).toBe("unknown");
    expect(uncertainSend.retryable).toBe(false);
    expect(uncertainSend.nextAction).toBe("reconcile_operation");
    expect(canRetrySameOperation(uncertainSend)).toBe(false);

    const internal = new RooqxError("INTERNAL_ERROR");
    expect(internal.outcome).toBe("unknown");
    expect(internal.retryable).toBe(false);
    expect(internal.nextAction).toBe("reconcile_operation");
    expect(canRetrySameOperation(internal)).toBe(false);

    // Invariant across every defined code: only confirmed non-applied operations may retry.
    for (const code of ROOQX_ERROR_CODES) {
      const safe = toSafeError(new RooqxError(code));
      if (safe.outcome !== "not_applied") {
        expect(safe.retryable).toBe(false);
        expect(safe.nextAction).not.toBe("retry_same_operation");
      }
    }
  });

  test("supports Group 04 zero-I/O contracts for money, reference, and logger", () => {
    const moneyFailure = new RooqxError("VALIDATION_ERROR");
    const capabilityFailure = new RooqxError("UNSUPPORTED_CAPABILITY", {
      provider: "stripe",
      environment: "live"
    });
    const referenceFailure = new RooqxError("VALIDATION_ERROR");

    expect(moneyFailure.nextAction).toBe("fix_input");
    expect(capabilityFailure.nextAction).toBe("fix_input");
    expect(referenceFailure.nextAction).toBe("fix_input");
    expect(toSafeError(capabilityFailure)).toEqual({
      code: "UNSUPPORTED_CAPABILITY",
      message: capabilityFailure.message,
      outcome: "not_applied",
      retryable: false,
      nextAction: "fix_input",
      provider: "stripe",
      environment: "live"
    });
  });

  test("prevents exposure of synthetic bearer URLs, credentials, bank details, and PII (F22)", () => {
    const markers = {
      bearerUrl: "https://checkout.example.invalid/pay/cap_synthetic_bearer_9f8e7d",
      credential: "Bearer synthetic_api_cred_marker_42",
      bank: "acct_synthetic_0011223344_routing_998877",
      pii: "ada.synthetic@example.invalid +234-800-000-0000"
    };

    const extraInput = {
      provider: markers.credential,
      environment: markers.bank,
      message: markers.bearerUrl,
      cause: new Error(markers.pii),
      headers: { authorization: markers.credential },
      checkoutUrl: markers.bearerUrl,
      accountNumber: markers.bank,
      email: markers.pii
    };

    const err = new RooqxError(
      "OUTCOME_UNKNOWN",
      extraInput as unknown as undefined
    );

    const safe = toSafeError(err);
    expect(Object.keys(safe).sort()).toEqual([
      "code",
      "message",
      "nextAction",
      "outcome",
      "retryable"
    ]);
    expect(safe).toEqual({
      code: "OUTCOME_UNKNOWN",
      message: err.message,
      outcome: "unknown",
      retryable: false,
      nextAction: "reconcile_operation"
    });

    const serializedOutputs = [
      err.message,
      String(err),
      JSON.stringify(err),
      JSON.stringify(safe)
    ];

    for (const output of serializedOutputs) {
      for (const marker of Object.values(markers)) {
        expect(output).not.toContain(marker);
      }
    }

    // Unknown or runtime-invalid codes never echo the marker and fail closed to INTERNAL_ERROR.
    const invalidCodeErr = new RooqxError(
      markers.credential as unknown as RooqxErrorCode
    );
    expect(invalidCodeErr.code).toBe("INTERNAL_ERROR");
    expect(invalidCodeErr.outcome).toBe("unknown");
    expect(invalidCodeErr.retryable).toBe(false);
    expect(invalidCodeErr.nextAction).toBe("reconcile_operation");
    expect(JSON.stringify(invalidCodeErr)).not.toContain(markers.credential);
    expect(String(invalidCodeErr)).not.toContain(markers.credential);

    // Mutating the returned SafeError snapshot does not mutate subsequent calls.
    (safe as { message: string }).message = markers.pii;
    expect(toSafeError(err).message).toBe(err.message);

    // Post-construction property tampering on an instance cannot alter safe diagnostics or retryability.
    Object.defineProperty(err, "leakedSecret", {
      value: markers.credential,
      enumerable: true
    });
    expect(Object.keys(toSafeError(err))).not.toContain("leakedSecret");
    expect(JSON.stringify(err)).not.toContain(markers.credential);
    expect(JSON.stringify(toSafeError(err))).not.toContain(markers.credential);
  });

  test("maps nested foreign causes and unknown values to a fixed INTERNAL_ERROR fallback", () => {
    const secretMarker = "Bearer synthetic_nested_cause_token_77";
    const nestedRollback = new RooqxError("TRANSACTION_ROLLBACK");
    const wrapped = new Error(`wrapped ${secretMarker}`, {
      cause: nestedRollback
    });

    expect(isRooqxError(wrapped)).toBe(false);
    expect(canRetrySameOperation(wrapped)).toBe(false);

    const unknownSamples: unknown[] = [
      wrapped,
      new Error(secretMarker),
      null,
      undefined,
      secretMarker,
      12345,
      { message: secretMarker, checkoutUrl: "https://checkout.example.invalid/x" }
    ];

    for (const sample of unknownSamples) {
      expect(isRooqxError(sample)).toBe(false);
      expect(canRetrySameOperation(sample)).toBe(false);
      const safe = toSafeError(sample);
      expect(safe.code).toBe("INTERNAL_ERROR");
      expect(safe.outcome).toBe("unknown");
      expect(safe.retryable).toBe(false);
      expect(safe.nextAction).toBe("reconcile_operation");
      expect(Object.keys(safe).sort()).toEqual([
        "code",
        "message",
        "nextAction",
        "outcome",
        "retryable"
      ]);
      expect(JSON.stringify(safe)).not.toContain(secretMarker);
    }
  });

  test("rejects forged retryable objects and avoids invoking hostile getters or proxy traps", () => {
    const forgedPlain = {
      code: "TRANSACTION_ROLLBACK",
      message: "forged rollback",
      outcome: "not_applied",
      retryable: true,
      nextAction: "retry_same_operation"
    };
    const forgedError = Object.assign(new Error("forged"), forgedPlain);
    const forgedProto = Object.assign(
      Object.create(RooqxError.prototype),
      forgedPlain
    );

    for (const forged of [forgedPlain, forgedError, forgedProto]) {
      expect(isRooqxError(forged)).toBe(false);
      expect(canRetrySameOperation(forged)).toBe(false);
      expect(toSafeError(forged)).toEqual({
        code: "INTERNAL_ERROR",
        message: new RooqxError("INTERNAL_ERROR").message,
        outcome: "unknown",
        retryable: false,
        nextAction: "reconcile_operation"
      });
    }

    expect(RooqxError.prototype.toJSON.call(forgedPlain)).toEqual({
      code: "INTERNAL_ERROR",
      message: new RooqxError("INTERNAL_ERROR").message,
      outcome: "unknown",
      retryable: false,
      nextAction: "reconcile_operation"
    });

    let getterHits = 0;
    const hostileTarget: Record<string | symbol, unknown> = {};
    for (const key of [
      "code",
      "message",
      "retryable",
      "outcome",
      "nextAction",
      "provider",
      "environment",
      "cause",
      "stack",
      "toJSON",
      "toString",
      "valueOf",
      Symbol.toPrimitive
    ]) {
      Object.defineProperty(hostileTarget, key, {
        enumerable: true,
        get() {
          getterHits += 1;
          throw new Error(`Hostile getter invoked for ${String(key)}`);
        }
      });
    }

    expect(isRooqxError(hostileTarget)).toBe(false);
    expect(canRetrySameOperation(hostileTarget)).toBe(false);
    expect(toSafeError(hostileTarget).code).toBe("INTERNAL_ERROR");
    expect(getterHits).toBe(0);

    // Passing a hostile getter object as constructor options must not invoke accessors.
    const withHostileOptions = new RooqxError(
      "VALIDATION_ERROR",
      hostileTarget as unknown as undefined
    );
    expect(withHostileOptions.code).toBe("VALIDATION_ERROR");
    expect(getterHits).toBe(0);

    let proxyTraps = 0;
    const hostileProxy = new Proxy(
      {},
      {
        get() {
          proxyTraps += 1;
          throw new Error("Proxy get trap invoked");
        },
        has() {
          proxyTraps += 1;
          throw new Error("Proxy has trap invoked");
        },
        ownKeys() {
          proxyTraps += 1;
          throw new Error("Proxy ownKeys trap invoked");
        },
        getOwnPropertyDescriptor() {
          proxyTraps += 1;
          throw new Error("Proxy getOwnPropertyDescriptor trap invoked");
        },
        getPrototypeOf() {
          proxyTraps += 1;
          throw new Error("Proxy getPrototypeOf trap invoked");
        }
      }
    );

    expect(isRooqxError(hostileProxy)).toBe(false);
    expect(canRetrySameOperation(hostileProxy)).toBe(false);
    expect(toSafeError(hostileProxy).code).toBe("INTERNAL_ERROR");
    expect(proxyTraps).toBe(0);
  });

  test("ignores active, throwing, and revoked proxy options in constructor without running traps (C1)", () => {
    const marker = "Bearer synthetic_proxy_trap_secret_99";
    let trapCalls = 0;

    function createTrappingProxy(thrown: unknown): unknown {
      const failTrap = (trap: string): never => {
        trapCalls += 1;
        void trap;
        throw thrown;
      };
      return new Proxy(
        {},
        {
          get: () => failTrap("get"),
          has: () => failTrap("has"),
          ownKeys: () => failTrap("ownKeys"),
          getOwnPropertyDescriptor: () => failTrap("getOwnPropertyDescriptor"),
          getPrototypeOf: () => failTrap("getPrototypeOf")
        }
      );
    }

    const throwingMarkerProxy = createTrappingProxy(new Error(`Leak ${marker}`));
    const unknownFromMarkerProxy = new RooqxError(
      "OUTCOME_UNKNOWN",
      throwingMarkerProxy as unknown as undefined
    );
    expect(trapCalls).toBe(0);
    expect(unknownFromMarkerProxy.code).toBe("OUTCOME_UNKNOWN");
    expect(unknownFromMarkerProxy.outcome).toBe("unknown");
    expect(unknownFromMarkerProxy.retryable).toBe(false);
    expect(unknownFromMarkerProxy.nextAction).toBe("reconcile_operation");
    expect("provider" in unknownFromMarkerProxy).toBe(false);
    expect("environment" in unknownFromMarkerProxy).toBe(false);
    expect(canRetrySameOperation(unknownFromMarkerProxy)).toBe(false);
    for (const text of [
      unknownFromMarkerProxy.message,
      String(unknownFromMarkerProxy),
      JSON.stringify(unknownFromMarkerProxy),
      JSON.stringify(toSafeError(unknownFromMarkerProxy))
    ]) {
      expect(text).not.toContain(marker);
    }

    const throwingRollbackProxy = createTrappingProxy(
      new RooqxError("TRANSACTION_ROLLBACK")
    );
    const unknownFromRollbackProxy = new RooqxError(
      "OUTCOME_UNKNOWN",
      throwingRollbackProxy as unknown as undefined
    );
    expect(trapCalls).toBe(0);
    expect(unknownFromRollbackProxy.code).toBe("OUTCOME_UNKNOWN");
    expect(unknownFromRollbackProxy.outcome).toBe("unknown");
    expect(unknownFromRollbackProxy.retryable).toBe(false);
    expect(unknownFromRollbackProxy.nextAction).toBe("reconcile_operation");
    expect(canRetrySameOperation(unknownFromRollbackProxy)).toBe(false);

    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    const unknownFromRevoked = new RooqxError(
      "OUTCOME_UNKNOWN",
      revocable.proxy as unknown as undefined
    );
    expect(unknownFromRevoked.code).toBe("OUTCOME_UNKNOWN");
    expect(unknownFromRevoked.outcome).toBe("unknown");
    expect(unknownFromRevoked.retryable).toBe(false);
    expect(unknownFromRevoked.nextAction).toBe("reconcile_operation");
    expect("provider" in unknownFromRevoked).toBe(false);
    expect("environment" in unknownFromRevoked).toBe(false);
    expect(canRetrySameOperation(unknownFromRevoked)).toBe(false);

    // Genuinely confirmed rollback keeps its retryable advice even when diagnostic options are proxies.
    const rollbackWithProxy = new RooqxError(
      "TRANSACTION_ROLLBACK",
      throwingMarkerProxy as unknown as undefined
    );
    const rollbackWithRevoked = new RooqxError(
      "TRANSACTION_ROLLBACK",
      revocable.proxy as unknown as undefined
    );
    expect(trapCalls).toBe(0);
    for (const rollback of [rollbackWithProxy, rollbackWithRevoked]) {
      expect(rollback.code).toBe("TRANSACTION_ROLLBACK");
      expect(rollback.outcome).toBe("not_applied");
      expect(rollback.retryable).toBe(true);
      expect(rollback.nextAction).toBe("retry_same_operation");
      expect(canRetrySameOperation(rollback)).toBe(true);
      expect("provider" in rollback).toBe(false);
      expect("environment" in rollback).toBe(false);
      expect(String(rollback)).not.toContain(marker);
      expect(JSON.stringify(rollback)).not.toContain(marker);
    }
  });
});

// Compile-only negative type assertions verified by `tsc --noEmit` (`pnpm lint`).
function verifyCompileTimeTypeRejections(): void {
  // @ts-expect-error -- unknown error code must be rejected
  new RooqxError("UNKNOWN_CODE");

  // @ts-expect-error -- raw message option is forbidden
  new RooqxError("VALIDATION_ERROR", { message: "raw user message" });

  // @ts-expect-error -- raw cause option is forbidden
  new RooqxError("INTERNAL_ERROR", { cause: new Error("secret") });

  // @ts-expect-error -- unknown provider must be rejected
  new RooqxError("UNSUPPORTED_CAPABILITY", { provider: "square" });

  // @ts-expect-error -- unknown environment must be rejected
  new RooqxError("UNSUPPORTED_CAPABILITY", { environment: "staging" });

  // @ts-expect-error -- removed unconditional session replacement action must be rejected
  const removedAction: ErrorNextAction = "start_new_session";

  const badUnknownRetry: SafeError<"OUTCOME_UNKNOWN"> = {
    code: "OUTCOME_UNKNOWN",
    message: "unknown",
    outcome: "unknown",
    // @ts-expect-error -- OUTCOME_UNKNOWN cannot be retryable
    retryable: true,
    nextAction: "reconcile_operation"
  };

  const badUnknownAction: SafeError<"OUTCOME_UNKNOWN"> = {
    code: "OUTCOME_UNKNOWN",
    message: "unknown",
    outcome: "unknown",
    retryable: false,
    // @ts-expect-error -- OUTCOME_UNKNOWN cannot suggest retrying a fresh/same send
    nextAction: "retry_same_operation"
  };

  const badInProgressRetry: SafeError<"IDEMPOTENCY_IN_PROGRESS"> = {
    code: "IDEMPOTENCY_IN_PROGRESS",
    message: "in progress",
    outcome: "in_progress",
    // @ts-expect-error -- IDEMPOTENCY_IN_PROGRESS cannot be retryable
    retryable: true,
    nextAction: "wait_or_check_status"
  };

  const badConflictRetry: SafeError<"IDEMPOTENCY_CONFLICT"> = {
    code: "IDEMPOTENCY_CONFLICT",
    message: "conflict",
    outcome: "not_applied",
    // @ts-expect-error -- IDEMPOTENCY_CONFLICT cannot be retryable
    retryable: true,
    nextAction: "resolve_conflict"
  };

  const badExpiredOutcome: SafeError<"SESSION_EXPIRED"> = {
    code: "SESSION_EXPIRED",
    message: "expired",
    // @ts-expect-error -- SESSION_EXPIRED cannot claim no payment occurred
    outcome: "not_applied",
    retryable: false,
    nextAction: "wait_or_check_status"
  };

  const badExpiredAction: SafeError<"SESSION_EXPIRED"> = {
    code: "SESSION_EXPIRED",
    message: "expired",
    outcome: "unknown",
    retryable: false,
    // @ts-expect-error -- SESSION_EXPIRED cannot advise unconditional replacement
    nextAction: "start_new_session"
  };

  const badExpiredRetry: SafeError<"SESSION_EXPIRED"> = {
    code: "SESSION_EXPIRED",
    message: "expired",
    outcome: "unknown",
    // @ts-expect-error -- SESSION_EXPIRED cannot be retryable
    retryable: true,
    nextAction: "wait_or_check_status"
  };

  const badRollbackOutcome: SafeError<"TRANSACTION_ROLLBACK"> = {
    code: "TRANSACTION_ROLLBACK",
    message: "rollback",
    // @ts-expect-error -- TRANSACTION_ROLLBACK cannot have unknown outcome
    outcome: "unknown",
    retryable: true,
    nextAction: "retry_same_operation"
  };

  const badInternalRetry: SafeError<"INTERNAL_ERROR"> = {
    code: "INTERNAL_ERROR",
    message: "internal",
    outcome: "unknown",
    // @ts-expect-error -- INTERNAL_ERROR cannot be retryable
    retryable: true,
    nextAction: "reconcile_operation"
  };

  void [
    removedAction,
    badUnknownRetry,
    badUnknownAction,
    badInProgressRetry,
    badConflictRetry,
    badExpiredOutcome,
    badExpiredAction,
    badExpiredRetry,
    badRollbackOutcome,
    badInternalRetry
  ];
}

void verifyCompileTimeTypeRejections;
