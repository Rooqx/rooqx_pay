import { expect, test, vi } from "vitest";
import { MAX_PG_BIGINT } from "../../src/foundation/money";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { hashIntent } from "../../src/orchestration/idempotency/intent";
import { reservePlanRevision, type PlanReservationContext } from "../../src/orchestration/plans/reservation";
import { planReservationCommand, sameReservationApproval, snapshotReservationApproval,
  snapshotReservationRequest, snapshotReservationScope, type PlanReservationApproval,
  type PlanReservationScope } from "../../src/orchestration/plans/reservation-intent";

const scope: PlanReservationScope = {installationId: "installed", operatorId: "staff-1", projectId: id(),
  environment: "test", accountId: id(), provider: "stripe", merchantRef: "000123"};
const request = {planKey: "pro:2026", approvalRef: "approved-1"};
const approval: PlanReservationApproval = {...request, scope, approvalVersion: "v1", expiresAtMs: 1_900_000_000_000,
  predecessor: {revisionId: id(), revision: 1},
  terms: {planKey: request.planKey, revision: 2, amountMinor: 9_007_199_254_740_993n, currency: "USD",
    interval: "month", productRevision: "1", features: ["report", "export"]}};
const snap = (a: unknown = approval) => snapshotReservationApproval(a, scope, request);
const command = (a: unknown = approval) => planReservationCommand(snap(a));
const digest = (a: unknown = approval) => hashIntent(command(a).intent);
const withTerms = (terms: object) => ({...approval, terms: {...approval.terms, ...terms}});

test("only canonical plan key and non-sensitive approval reference are accepted", () => {
  expect(snapshotReservationRequest(request)).toEqual(request);
  for (const r of [null, [], {...request, amountMinor: 1}, {...request, actor: "x"}, {...request, lease: "x"},
    {...request, providerUrl: "https://invalid.test"}, {...request, planKey: " pro"}, {...request, approvalRef: ""}])
    expect(() => snapshotReservationRequest(r)).toThrow();
});

test("own-data boundaries reject accessors, proxies and inherited authority without executing them", () => {
  const side = vi.fn(() => request.planKey);
  const getter = {...request, get planKey() { return side(); }};
  const proxy = new Proxy(request, {get: side, ownKeys: () => { side(); return []; }});
  const scopeProxy = new Proxy(scope, {get: side, ownKeys: () => { side(); return []; }});
  for (const r of [getter, proxy, Object.create(request)]) expect(() => snapshotReservationRequest(r)).toThrow();
  expect(() => snapshotReservationScope(scopeProxy)).toThrow();
  expect(() => snap({...approval, get terms() { side(); return approval.terms; }})).toThrow();
  expect(() => snap({...approval, terms: {...approval.terms, get amountMinor() { side(); return 1n; }}})).toThrow();
  const arr = ["a"];
  Object.defineProperty(arr, "0", {get: side, enumerable: true});
  expect(() => snap(withTerms({features: arr}))).toThrow();
  expect(() => snap(withTerms({features: new Proxy(["a"], {get: side})}))).toThrow();
  expect(side).not.toHaveBeenCalled();
});

test.each([0n, -1n, MAX_PG_BIGINT + 1n, 1, "100", Number.MAX_SAFE_INTEGER, {}])("reject invalid exact amount", amountMinor => {
  expect(() => snap(withTerms({amountMinor}))).toThrow();
});
test.each(["usd", "XXX", "US", " USD", 1, null])("reject malformed currency", currency => {
  expect(() => snap(withTerms({currency}))).toThrow();
});
test.each(["MONTH", "hour", "", null, 1])("reject unapproved interval", interval => {
  expect(() => snap(withTerms({interval}))).toThrow();
});
test.each([0, -1, 1.5, 2147483648, "2", id()])("reject malformed numeric revision", revision => {
  expect(() => snap(withTerms({revision}))).toThrow();
});
test.each([[], ["x", "x"], ["x", 1], ["has space"], Array(201).fill("x")].map(features=>[features] as const))("feature sets obey domain validation", features => {
  if (!features.length) expect(snap(withTerms({features})).terms.features).toEqual([]);
  else expect(() => snap(withTerms({features}))).toThrow();
});

test("provider id is not part of future terms; exact bigint and typed product revision remain distinct", () => {
  expect(() => snap(withTerms({providerPlanId: "placeholder"}))).toThrow();
  expect(() => snap(withTerms({productRevision: 0}))).toThrow();
  expect(digest(withTerms({productRevision: 1}))).not.toBe(digest());
  expect(digest(withTerms({amountMinor: approval.terms.amountMinor + 1n}))).not.toBe(digest());
  expect(command().intent.terms).toMatchObject({amountMinor: "9007199254740993", predecessor: approval.predecessor});
});

test("stable natural key ignores actor, approval reference/version/expiry and business terms; digest conflicts on terms", () => {
  const first = command();
  const anotherScope = {...scope, operatorId: "staff-2"};
  const anotherRequest = {...request, approvalRef: "approval-2"};
  const next = planReservationCommand(snapshotReservationApproval({...approval, ...anotherRequest, scope: anotherScope,
    approvalVersion: "v2", expiresAtMs: approval.expiresAtMs + 1}, anotherScope, anotherRequest));
  expect(next.keys).toEqual(first.keys);
  expect(hashIntent(next.intent)).toEqual(hashIntent(first.intent));
  for (const t of [{amountMinor: 1n}, {currency:"EUR"}, {interval:"year"}, {features:["other"]}, {productRevision:1}]) {
    expect(command(withTerms(t)).keys).toEqual(first.keys);
    expect(digest(withTerms(t))).not.toBe(digest());
  }
  expect(command({...approval, predecessor: {...approval.predecessor!, revisionId: id()}}).keys).toEqual(first.keys);
  expect(digest({...approval, predecessor: {...approval.predecessor!, revisionId: id()}})).not.toBe(digest());
  expect(command(withTerms({revision: 3})).keys).not.toEqual(first.keys);
  expect(JSON.stringify(first)).not.toContain(request.approvalRef);
  expect(JSON.stringify(first)).not.toContain(scope.operatorId);
});

test("feature order equivalent, snapshot immutable and no fake payment/provider identity", () => {
  const features = ["report", "export"];
  const a = snap(withTerms({features}));
  features.push("mutated");
  expect(a.terms.features).toEqual(["export", "report"]);
  expect(Object.isFrozen(a.terms.features)).toBe(true);
  expect(digest(withTerms({features: ["export", "report"]}))).toBe(digest());
  expect(sameReservationApproval(a, snap())).toBe(true);
  expect(sameReservationApproval(a, snap({...approval, approvalVersion: "v2"}))).toBe(false);
  expect(sameReservationApproval(a, snap({...approval, expiresAtMs: approval.expiresAtMs + 1}))).toBe(false);
});

test("scope and request mismatch, malformed predecessor and approval version fail closed", () => {
  for (const other of [{operatorId:"other"}, {environment:"live"}, {accountId:id()}, {projectId:id()},
    {installationId:"other"}, {provider:"paystack"}, {merchantRef:"123"}]) {
    expect(() => snap({...approval, scope:{...scope,...other}})).toThrow();
  }
  for (const change of [{approvalRef:"different"},{planKey:"different"},{expiresAtMs:NaN},{approvalVersion:1},
    {predecessor:{revisionId:1,revision:1}},{predecessor:{revisionId:id(),revision:"1"}},{predecessor:undefined}])
    expect(() => snap({...approval,...change})).toThrow();
  const longKey = "a".repeat(128);
  const r = {...request, planKey:longKey};
  const c = planReservationCommand(snapshotReservationApproval({...approval,...r,terms:{...approval.terms,planKey:longKey}},scope,r));
  expect(c.keys.derived!.length).toBeLessThanOrEqual(128);
  expect(c.keys.derived).not.toBe(command().keys.derived);
});

test("malformed callers receive a fixed denial before any authorization/database access", async () => {
  const f = vi.fn(() => { throw new Error("secret"); });
  const ctx = {scope, database: new Proxy({}, {get: f}) as PlanReservationContext["database"], authorize: f};
  expect(await reservePlanRevision(ctx, {...request, price:1})).toEqual({status:"unavailable",reason:"invalid_request"});
  expect(await reservePlanRevision(new Proxy(ctx,{get:f}), request)).toEqual({status:"unavailable",reason:"invalid_request"});
  expect(f).not.toHaveBeenCalled();
});
