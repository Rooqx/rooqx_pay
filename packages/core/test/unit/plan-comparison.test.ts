import { beforeEach, expect, test, vi } from "vitest";
import { snapshotPlan, type PlanTerms } from "../../src/domain/subscriptions/terms";
import { comparePlan, type PlanComparisonApproval, type PlanComparisonContext, type PlanComparisonScope,
  type PlanReadEvidence, type PlanReadTarget } from "../../src/orchestration/plans/compare";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";

const mocks = vi.hoisted(() => {
  const account = vi.fn();
  const query = {select: () => query, where: () => query, executeTakeFirst: account};
  const execute = vi.fn();
  const read = vi.fn();
  const run = vi.fn();
  return {account, query, execute, read, run};
});
vi.mock("kysely", async original => ({...await original<typeof import("kysely")>(), sql: () => ({execute: mocks.execute, as: () => ({})})}));
vi.mock("../../src/domain/subscriptions/plans", () => ({readPlanRevision: mocks.read}));
vi.mock("../../src/infra/database/transaction", () => ({runTransaction: mocks.run}));

const scope: PlanComparisonScope = {projectId: id(), accountId: id(), environment: "test", provider: "stripe",
  merchantRef: "opaque-merchant-secret-synthetic", operatorId: "operator", installationId: "installation"};
const request = {planKey: "pro", revisionId: id()};
const terms: PlanTerms = {projectId: scope.projectId, accountId: scope.accountId, environment: scope.environment,
  planKey: request.planKey, providerPlanId: "009007199254740993", revision: 7, amountMinor: 9_007_199_254_740_993n,
  currency: "USD", interval: "month", productRevision: "17", features: ["premium", "basic"]};
const stored = {...snapshotPlan(terms), id: request.revisionId};
const db = {} as PlanComparisonContext["database"];
const account = {provider: scope.provider, merchant_ref: scope.merchantRef, verified_at_exact: "2026-12-20 00:00:00.000001+00", disabled_at: null};
let approval: PlanComparisonApproval;
let open = 0;

function found(target: PlanReadTarget): Extract<PlanReadEvidence, {status: "found"}> {
  return {...target, resource: "plan", observedAtMs: Date.now(), status: "found", amountMinor: terms.amountMinor,
    currency: terms.currency, interval: terms.interval, intervalCount: 1, active: true};
}
function absent(target: PlanReadTarget): Extract<PlanReadEvidence, {status: "absent"}> {
  return {...target, resource: "plan", observedAtMs: Date.now(), status: "absent", authoritative: true};
}
function context(read: PlanComparisonContext["readQualifiedPlan"] = async t => found(t)) {
  const authorize = vi.fn(async () => approval);
  const readQualifiedPlan = vi.fn(read);
  return {scope, database: db, authorize, readQualifiedPlan};
}

beforeEach(() => {
  vi.clearAllMocks();
  open = 0;
  approval = {...request, scope, terms, approvalId: "approval-7", eligibilityVersion: "verified-3", expiresAtMs: Date.now() + 120_000};
  mocks.account.mockResolvedValue(account);
  mocks.execute.mockResolvedValue({});
  mocks.read.mockResolvedValue(stored);
  mocks.run.mockImplementation(async (_db, _options, work) => {
    open++;
    try {return {status: "committed", cleanupFailed: false, value: await work({db: {selectFrom: () => mocks.query}, readClockTimestamp: async () => new Date()})};}
    finally {open--;}
  });
});

test("exact canonical match uses immutable row UUID, lossless large bigint and opaque identity", async () => {
  approval = {...approval, terms: {...terms, features: ["basic", "premium"]}};
  const c = context(async target => {
    expect(open).toBe(0);
    expect(target.providerPlanId).toBe("009007199254740993");
    expect(target.revisionId).toBe(request.revisionId);
    expect(target).not.toHaveProperty("amountMinor");
    expect(Object.isFrozen(target)).toBe(true);
    expect(Object.isFrozen(target.scope)).toBe(true);
    return found(target);
  });
  expect(await comparePlan(c, request)).toEqual({status: "in_sync", differences: []});
  expect(c.authorize).toHaveBeenCalledTimes(4);
  expect(mocks.read).toHaveBeenCalledTimes(2);
  expect(mocks.read).toHaveBeenCalledWith(expect.anything(), scope, scope.accountId, request.planKey, request.revisionId);
  expect(c.readQualifiedPlan).toHaveBeenCalledTimes(1);
});

test.each([
  ["amountMinor", 9_007_199_254_740_994n], ["amountMinor", 0n], ["currency", "EUR"],
  ["interval", "week"], ["intervalCount", 2], ["active", false]
] as const)("reports only the provider drift field %s (%s)", async (field, change) => {
  const c = context(async t => ({...found(t), [field]: change}));
  expect(await comparePlan(c, request)).toEqual({status: "drift", differences: [field]});
});

test("multiple differences have deterministic allowlisted order", async () => {
  const c = context(async t => ({...found(t), active: false, intervalCount: 2, currency: "EUR", interval: "year", amountMinor: 55n}));
  expect(await comparePlan(c, request)).toEqual({status: "drift", differences: ["amountMinor", "currency", "interval", "intervalCount", "active"]});
});

test.each([
  ["amountMinor", 99n], ["currency", "EUR"], ["interval", "year"],
  ["productRevision", 17], ["features", ["other"]]
] as const)("local approved/storage difference %s never dispatches to provider", async (field, value) => {
  approval = {...approval, terms: {...terms, [field]: value}};
  const c = context();
  expect(await comparePlan(c, request)).toEqual({status: "drift", differences: [field]});
  expect(c.readQualifiedPlan).not.toHaveBeenCalled();
});

test("authoritative scoped absence is missing; a local validation error is unavailable", async () => {
  const c = context(async t => absent(t));
  expect(await comparePlan(c, request)).toEqual({status: "missing", differences: [], reason: "remote_absent"});
  mocks.read.mockRejectedValueOnce(new Error("missing or malformed SECRET"));
  expect(await comparePlan(c, request)).toEqual({status: "unavailable", differences: [], reason: "local_unavailable"});
  expect(c.readQualifiedPlan).toHaveBeenCalledTimes(1);
});

test.each([
  {actor: "user"}, {projectId: id()}, {amountMinor: 1n}, {url: "https://invalid.example"}, {revision: 7}, {features: []}
])("rejects caller authority or extra request input before authorization", async extra => {
  const c = context();
  expect((await comparePlan(c, {...request, ...extra})).status).toBe("unavailable");
  expect(c.authorize).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
  expect(c.readQualifiedPlan).not.toHaveBeenCalled();
});

test("rejects numeric revision, stale or wrong UUID, proxies, getters and inherited request fields", async () => {
  const c = context();
  const getter = vi.fn(() => request.planKey);
  for (const value of [{...request, revisionId: 7}, {...request, revisionId: "not-a-uuid"},
    {...request, planKey: "/unsafe"}, new Proxy(request, {}), Object.create(request),
    {get planKey() {return getter();}, revisionId: request.revisionId}]) {
    expect((await comparePlan(c, value)).status).toBe("unavailable");
  }
  expect(getter).not.toHaveBeenCalled();
  expect(c.authorize).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
});

test.each([
  {installationId: "other"}, {operatorId: "other"}, {projectId: id()}, {environment: "live"},
  {accountId: id()}, {provider: "paystack"}, {merchantRef: "other"}
])("rejects cross-scope approval: %j", async scopeChange => {
  approval = {...approval, scope: {...scope, ...scopeChange} as PlanComparisonScope};
  const c = context();
  expect((await comparePlan(c, request)).status).toBe("unavailable");
  expect(mocks.run).not.toHaveBeenCalled();
  expect(c.readQualifiedPlan).not.toHaveBeenCalled();
});

test("rejects denial, boolean, stale expiry, wrong request and absent reader before any lookup", async () => {
  const c = context();
  const original = approval;
  for (const value of [null, true, {...original, expiresAtMs: Date.now() - 1}, {...original, revisionId: id()},
    {...original, terms: {...terms, projectId: id()}}, {...original, terms: {...terms, providerPlanId: 123}}]) {
    c.authorize.mockResolvedValueOnce(value as PlanComparisonApproval);
    expect((await comparePlan(c, request)).status).toBe("unavailable");
  }
  expect((await comparePlan({...c, readQualifiedPlan: undefined}, request)).status).toBe("unavailable");
  expect(mocks.run).not.toHaveBeenCalled();
  expect(c.readQualifiedPlan).not.toHaveBeenCalled();
});

test.each([
  {scope: {...scope, installationId: "other"}}, {scope: {...scope, projectId: id()}},
  {scope: {...scope, accountId: id()}}, {scope: {...scope, operatorId: "other"}},
  {scope: {...scope, merchantRef: "wrong"}}, {scope: {...scope, environment: "live"}},
  {scope: {...scope, provider: "flutterwave"}}, {revisionId: id()}, {planKey: "other"},
  {providerPlanId: "9007199254740993"}, {resource: "subscription"}, {readNonce: "old"},
  {eligibilityVersion: "old"}, {observedAtMs: 1}, {observedAtMs: Number.MAX_SAFE_INTEGER}, {amountMinor: 99},
  {currency: "usd"}, {intervalCount: 0}, {intervalCount: 1.5}, {active: undefined}, {status: "ambiguous"},
  {raw: "sensitive provider body"}
])("conflicting or incomplete evidence never yields a match: %j", async patch => {
  const c = context(async t => ({...found(t), ...patch} as PlanReadEvidence));
  expect((await comparePlan(c, request)).status).toBe("unavailable");
});

test("false absence, missing evidence, transport and unqualified adapters fail closed without leaking details", async () => {
  const bad = [
    async (t: PlanReadTarget) => ({...absent(t), authoritative: false} as unknown as PlanReadEvidence),
    async (t: PlanReadTarget) => ({...absent(t), providerPlanId: "wrong"}),
    async (t: PlanReadTarget) => ({...absent(t), scope: {...t.scope, accountId: id()}}),
    async () => ({status: "unavailable"} as const),
    async () => {throw new Error("SECRET endpoint postgres://user:pw@host SQL PII");}
  ];
  for (const read of bad) {
    const result = await comparePlan(context(read), request);
    expect(result.status).toBe("unavailable");
    expect(JSON.stringify(result)).not.toMatch(/SECRET|endpoint|postgres|user:pw|SQL|PII|opaque-merchant/);
  }
});

test("revocation after DB read prevents remote call; revocation during remote read or final recheck denies match", async () => {
  const c = context();
  c.authorize.mockResolvedValueOnce(approval).mockResolvedValueOnce(null as unknown as PlanComparisonApproval);
  expect((await comparePlan(c, request)).status).toBe("unavailable");
  expect(c.readQualifiedPlan).not.toHaveBeenCalled();
  const a = context(async t => {
    approval = {...approval, eligibilityVersion: "revoked"};
    return found(t);
  });
  expect((await comparePlan(a, request)).status).toBe("unavailable");
  const b = context();
  b.authorize.mockResolvedValueOnce(approval).mockResolvedValueOnce(approval).mockResolvedValueOnce(approval)
    .mockResolvedValueOnce(null as unknown as PlanComparisonApproval);
  expect((await comparePlan(b, request)).status).toBe("unavailable");
});

test("account disabled mid-read or immutable local row changed, and unconfirmed transaction cleanup, deny match", async () => {
  const c = context(async t => {
    mocks.account.mockResolvedValueOnce({...account, disabled_at: new Date()});
    return found(t);
  });
  expect((await comparePlan(c, request)).status).toBe("unavailable");
  mocks.read.mockResolvedValueOnce(stored).mockResolvedValueOnce({...snapshotPlan({...terms, features: ["other"]}), id: stored.id});
  expect((await comparePlan(context(), request)).status).toBe("unavailable");
  mocks.run.mockResolvedValueOnce({status: "committed", cleanupFailed: true, value: stored});
  const blocked = context();
  expect((await comparePlan(blocked, request)).status).toBe("unavailable");
  expect(blocked.readQualifiedPlan).not.toHaveBeenCalled();
});

test("local UUID versus numeric revision and provider identity mismatch fail closed", async () => {
  for (const change of [{revision: 8}, {providerPlanId: "9007199254740993"}]) {
    approval = {...approval, terms: {...terms, ...change}};
    const c = context();
    expect((await comparePlan(c, request)).status).toBe("unavailable");
    expect(c.readQualifiedPlan).not.toHaveBeenCalled();
  }
});

test("changed account verification during provider read cannot establish an unchanged installed binding", async () => {
  const c = context(async t => {
    mocks.account.mockResolvedValueOnce({...account, verified_at_exact: "2026-12-19 23:59:59.999999+00"});
    return found(t);
  });
  expect((await comparePlan(c, request)).status).toBe("unavailable");
});

test("malformed evidence getters are never invoked and no response values are exposed", async () => {
  const getter = vi.fn(() => "sensitive");
  const c = context(async t => ({...found(t), get currency() {return getter();}}));
  expect(await comparePlan(c, request)).toEqual({status: "unavailable", differences: [], reason: "evidence_unavailable"});
  expect(getter).not.toHaveBeenCalled();
});


test("one microsecond account reverification in the same millisecond invalidates a comparison", async () => {
  const c = context(async t => {
    mocks.account.mockResolvedValueOnce({...account, verified_at_exact: "2026-12-20 00:00:00.000002+00"});
    return found(t);
  });
  expect(await comparePlan(c, request)).toEqual({status:"unavailable",differences:[],reason:"local_unavailable"});
  expect(c.readQualifiedPlan).toHaveBeenCalledTimes(1);
});
