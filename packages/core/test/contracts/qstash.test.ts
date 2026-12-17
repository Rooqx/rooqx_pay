import { describe, expect, test } from "vitest";
import { qstash } from "@rooqx-pay/core/queue/qstash";

describe("@rooqx-pay/core/queue/qstash contract", () => {
  // QStash is deferred past v1 (ROADMAP.md); verify the public export rejects use rather than locking onto brittle message prose.
  test("exposes qstash placeholder and rejects invocation offline", () => {
    expect(typeof qstash).toBe("function");
    expect(() => qstash()).toThrowError(Error);
    expect(() =>
      qstash({ token: "synthetic-test-token", url: "https://example.invalid" })
    ).toThrowError(Error);
  });
});
