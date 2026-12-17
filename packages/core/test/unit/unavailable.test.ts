import { describe, expect, test } from "vitest";
import { unavailable } from "../../src/foundation/unavailable";

describe("unavailable scaffold guard", () => {
  test("fails closed and names the requested feature", () => {
    expect(() => unavailable("checkout")).toThrowError(/checkout/);
    expect(() => unavailable("refunds")).toThrowError(/refunds/);
  });
});
