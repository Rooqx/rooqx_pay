import { expect, test } from "vitest";
import { canStart, canRedirect } from "../../../../src/domain/checkout/policy";

const now = new Date("2026-01-01T00:00:00Z");
test("an expired or closed checkout never starts or redirects, even with a usable attempt", () => {
  const expires = new Date(now.getTime() + 1000);
  expect(canStart("open", expires, now)).toBe(true);
  expect(canStart("open", now, now)).toBe(false);
  expect(canStart("completed", expires, now)).toBe(false);
  expect(canRedirect("open", now, "usable", expires, now)).toBe(false);
  expect(canRedirect("open", expires, "usable", now, now)).toBe(false);
  expect(canRedirect("open", expires, "usable", expires, now)).toBe(true);
  expect(canRedirect("open", expires, "sending", expires, now)).toBe(false);
});
