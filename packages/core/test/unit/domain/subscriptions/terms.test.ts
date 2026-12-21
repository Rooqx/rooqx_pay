import { expect, test } from "vitest";
import { snapshotPlan, assertPeriodBoundaryChange, snapshotPeriod } from "../../../../src/domain/subscriptions/terms";
import { generateUuidV7 } from "../../../../src/infra/database/uuid";

const plan = {projectId: generateUuidV7(), environment: "test" as const, accountId: generateUuidV7(),
  providerPlanId: "9007199254740993", planKey: "pro", revision: 1, amountMinor: 9007199254740993n,
  currency: "USD", interval: "month", productRevision: "v1", features: ["read", "export"]};

test("canonical plan features are a set and exact money never passes through Number", () => {
  const first = snapshotPlan(plan);
  expect(first.hash).toBe(snapshotPlan({...plan, features: ["export", "read"]}).hash);
  expect(first.amountMinor).toBe(9007199254740993n);
  expect(first.providerPlanId).toBe("9007199254740993");
  for (const change of [{currency: "EUR"}, {productRevision: "v2"}, {features: ["read"]},
    {revision: 2}, {amountMinor: 9007199254740994n}, {interval: "year"}, {providerPlanId: "9007199254740994"}]) {
    expect(snapshotPlan({...plan, ...change}).hash).not.toBe(first.hash);
  }
});

test("invalid terms and unsupported proration fail closed", () => {
  for (const change of [{amountMinor: 0n}, {amountMinor: -1n}, {amountMinor: 9223372036854775808n},
    {currency: "usd"}, {revision: 0}, {revision: 2147483648}, {interval: "monthly"},
    {features: ["read", "read"]}, {providerPlanId: ""}, {providerPlanId: "bad\0id"}, {productRevision: ""}]) {
    expect(() => snapshotPlan({...plan, ...change})).toThrow();
  }
  expect(() => assertPeriodBoundaryChange("prorate")).toThrow();
  expect(() => assertPeriodBoundaryChange("immediate")).toThrow();
  expect(() => assertPeriodBoundaryChange("period_boundary")).not.toThrow();
});

test("provider UTC leap-day boundaries are copied, not calculated", () => {
  const start = new Date("2028-01-31T12:00:00Z"), end = new Date("2028-02-29T12:00:00Z");
  const period = snapshotPeriod(start, end);
  start.setUTCDate(1);
  expect(period.start.toISOString()).toBe("2028-01-31T12:00:00.000Z");
  expect(period.end.toISOString()).toBe("2028-02-29T12:00:00.000Z");
  expect(() => snapshotPeriod(end, end)).toThrow();
  expect(() => snapshotPeriod(end, start)).toThrow();
  expect(() => snapshotPeriod(new Date(NaN), end)).toThrow();
});
