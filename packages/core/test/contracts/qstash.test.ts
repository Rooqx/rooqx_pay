import { describe, expect, test } from "vitest";
import { qstash } from "@rooqx-pay/core/queue/qstash";

/**
 * QStash is deferred past v1 (ROADMAP.md). Callers rely on the public export rejecting
 * invocation with a QStash-specific unavailable error rather than succeeding or crashing
 * with an unrelated runtime exception.
 */
function assertQstashUnavailable(invoke: () => unknown): void {
  let caught: unknown;
  try {
    invoke();
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(Error);
  if (!(caught instanceof Error)) {
    return;
  }
  // Reject TypeError/ReferenceError/etc. without inventing a custom error class before 1B.2.
  expect(Object.getPrototypeOf(caught)).toBe(Error.prototype);
  expect(caught.message).toMatch(/\bqstash\b/i);
  expect(caught.message).toMatch(/\b(?:not implemented|unavailable|unsupported|deferred)\b/i);
}

describe("@rooqx-pay/core/queue/qstash contract", () => {
  test("exposes qstash placeholder and rejects invocation with a QStash unavailable error", () => {
    expect(typeof qstash).toBe("function");
    assertQstashUnavailable(() => qstash());
    assertQstashUnavailable(() =>
      qstash({ token: "synthetic-test-token", url: "https://example.invalid" })
    );
  });
});
