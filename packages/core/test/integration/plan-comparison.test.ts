import { Pool } from "pg";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { parseConfig } from "../../src/foundation/config";
import { type CheckoutTx } from "../../src/domain/checkout/orders";
import { resolveCustomer } from "../../src/domain/customers";
import { persistPlanRevision } from "../../src/domain/subscriptions/plans";
import { type PlanTerms } from "../../src/domain/subscriptions/terms";
import { createDatabaseClientFromConfig, type DatabaseClient } from "../../src/infra/database/client";
import { type DatabaseSchema } from "../../src/infra/database/schema";
import { runTransaction } from "../../src/infra/database/transaction";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { comparePlan, type ComparePlanRequest, type PlanComparisonApproval,
  type PlanComparisonContext, type PlanComparisonScope, type PlanReadTarget, type PlanReadEvidence } from "../../src/orchestration/plans/compare";
import { insert, install, provision, roles } from "./initial-schema-fixtures";
import { closeSuiteResources, trackPoolRemovals, type PoolRemovals } from "./pool-cleanup";
import { startPostgres, type PostgresHarness } from "./postgres";

const schema = "plan_comparison_test";
const appName = "plan-comparison-runtime";
let h: PostgresHarness;
let pool: Pool;
let db: DatabaseClient<DatabaseSchema>;
let removals: PoolRemovals;
let projectId: string;
let first: Awaited<ReturnType<typeof seed>>;
let later: Awaited<ReturnType<typeof seedRevision>>;
let otherAccount: Awaited<ReturnType<typeof seed>>;
let live: Awaited<ReturnType<typeof seed>>;
let readOnlyProofs = 0;
const statements: string[] = [];

beforeAll(async () => {
  h = await startPostgres();
  await provision(h);
  await install(h, schema);
  projectId = (await h.client.query<{id: string}>(`select id from "${schema}".projects`)).rows[0]!.id;
  pool = new Pool({connectionString: h.databaseUrl, max: 1,
    options: `-c role=${roles.runtime}`, application_name: appName});
  removals = trackPoolRemovals(pool);
  // Observe the actual server's read-only transaction setting on the same pinned client.
  // The wrapper forwards every original query untouched and adds only a read-only setting inspection.
  pool.on("connect", client => {
    const original = client.query.bind(client);
    const observed = async (...args: unknown[]) => {
      const text = typeof args[0] === "string" ? args[0] : (args[0] as {text?: string} | undefined)?.text ?? "";
      statements.push(text);
      const result = await Reflect.apply(original, client, args);
      if (/^SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY$/i.test(text)) {
        const setting = await original<{mode: string; isolation: string}>(
          "SELECT current_setting('transaction_read_only') AS mode, current_setting('transaction_isolation') AS isolation");
        expect(setting.rows[0]).toEqual({mode: "on", isolation: "repeatable read"});
        readOnlyProofs++;
      }
      return result;
    };
    client.query = observed as typeof client.query;
  });
  expect((await pool.query("SELECT current_user AS role")).rows[0].role).toBe(roles.runtime);
  db = createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment: "test", deployment: "local", database: pool, schema}));
  first = await seed("test");
  later = await seedRevision(first.scope, 2, "009007199254740994", 8n);
  otherAccount = await seed("test");
  live = await seed("live");
  const identity = {externalId: id()};
  const owner = await transact(tx => resolveCustomer(tx, first.scope, identity, {scope: first.scope, identity}));
  await insert(h.client, schema, "subscriptions", {id: id(), project_id: projectId, environment: "test",
    customer_id: owner.customerId, account_id: first.scope.accountId, plan_key: first.request.planKey,
    plan_revision_id: first.request.revisionId, remote_id: id(), auto_renew: true, state: "active"});
});
afterAll(() => closeSuiteResources({label: "plan-comparison", database: db, pool, removals, harness: h}));

async function transact<T>(work: (tx: CheckoutTx) => Promise<T>): Promise<T> {
  const result = await runTransaction(db, work);
  if (result.status !== "committed") throw result.error;
  return result.value;
}

async function seedRevision(scope: PlanComparisonScope, revision: number, providerPlanId: string, amountMinor: bigint) {
  const terms: PlanTerms = {projectId: scope.projectId, accountId: scope.accountId, environment: scope.environment,
    planKey: "pro", revision, providerPlanId, amountMinor, currency: "USD", interval: "month",
    productRevision: "version-1", features: ["reports", "export"]};
  const stored = await transact(tx => persistPlanRevision(tx, terms));
  const request: ComparePlanRequest = {planKey: terms.planKey, revisionId: stored.id};
  return {scope, terms, request};
}

async function seed(environment: "test" | "live") {
  const scope: PlanComparisonScope = {installationId: "installed-1", operatorId: "operator-1",
    projectId, environment, accountId: id(), provider: "stripe", merchantRef: id()};
  await insert(h.client, schema, "merchant_provider_accounts", {id: scope.accountId, project_id: projectId,
    environment, provider: scope.provider, merchant_ref: scope.merchantRef, verified_at: new Date()});
  return seedRevision(scope, 1, "009007199254740993", 9_007_199_254_740_993n);
}

function facts(target: PlanReadTarget, terms: PlanTerms): PlanReadEvidence {
  return {...target, resource: "plan", status: "found", observedAtMs: Date.now(),
    amountMinor: terms.amountMinor, currency: terms.currency, interval: terms.interval, intervalCount: 1, active: true};
}

function context(fixture: Awaited<ReturnType<typeof seedRevision>>,
  read: NonNullable<PlanComparisonContext["readQualifiedPlan"]> = async target => facts(target, fixture.terms)) {
  const approval: PlanComparisonApproval = {...fixture.request, scope: fixture.scope, terms: fixture.terms,
    approvalId: "approved", eligibilityVersion: "eligible-1", expiresAtMs: Date.now() + 120_000};
  return {scope: fixture.scope, database: db, authorize: vi.fn(async (): Promise<PlanComparisonApproval | null> => approval),
    readQualifiedPlan: vi.fn(read)};
}

async function snapshot() {
  const tables = ["rqxp_schema_migrations", "provider_plans", "subscriptions", "merchant_provider_accounts"];
  const snapshot: unknown[] = [];
  for (const table of tables) {
    // Fixed fixture-owned identifiers, row JSON text preserves exact numeric representation.
    snapshot.push((await h.client.query(`SELECT row_to_json(t)::text AS row FROM "${schema}"."${table}" AS t ORDER BY row_to_json(t)::text`)).rows);
  }
  return snapshot;
}

async function assertReleased() {
  expect(pool.waitingCount).toBe(0);
  expect(pool.totalCount).toBe(pool.idleCount);
  const active = await h.client.query<{n: number}>(
    "SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND xact_start IS NOT NULL", [appName]);
  expect(active.rows[0]!.n).toBe(0);
}

test("exact historical revision, later revision and other scopes read with database-enforced readonly and release before fresh evidence", async () => {
  const before = await snapshot();
  const initialProofs = readOnlyProofs;
  const from = statements.length;
  for (const f of [first, later, otherAccount, live]) {
    const c = context(f, async target => {
      await assertReleased();
      expect(target.revisionId).toBe(f.request.revisionId);
      expect(target.providerPlanId).toBe(f.terms.providerPlanId);
      expect(target.scope).toEqual(f.scope);
      return facts(target, f.terms);
    });
    expect(await comparePlan(c, f.request)).toEqual({status: "in_sync", differences: []});
    expect(c.readQualifiedPlan).toHaveBeenCalledTimes(1);
  }
  expect(readOnlyProofs - initialProofs).toBe(8);
  const executed = statements.slice(from);
  expect(executed.filter(s => /SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY/i.test(s))).toHaveLength(8);
  expect(executed.filter(s => /^\s*(INSERT|UPDATE|DELETE|MERGE|ALTER|CREATE|DROP)\b/i.test(s))).toEqual([]);
  expect(await snapshot()).toEqual(before);
  await assertReleased();
  console.log("exact historical/latest/account/environment revisions; 8 actual read-only transactions, all released before reader; immutable history, plan and subscriber rows unchanged");
});

test("actual exact scoped read denies another account, environment, project, key or missing UUID without a provider call", async () => {
  const before = await snapshot();
  for (const f of [otherAccount, live]) {
    // The host is deliberately asked to approve a mismatching revision in its own scope.
    const c = context({...f, request: first.request});
    expect(await comparePlan(c, first.request)).toEqual({status: "unavailable", differences: [], reason: "local_unavailable"});
    expect(c.readQualifiedPlan).not.toHaveBeenCalled();
  }
  const missingProject = id();
  const f = {...first, scope: {...first.scope, projectId: missingProject}, terms: {...first.terms, projectId: missingProject}};
  const absentProject = context(f);
  expect((await comparePlan(absentProject, f.request)).status).toBe("unavailable");
  expect(absentProject.readQualifiedPlan).not.toHaveBeenCalled();
  for (const request of [{...first.request, revisionId: id()}, {...first.request, planKey: "not-pro"}]) {
    const c = context({...first, request, terms: {...first.terms, planKey: request.planKey}});
    expect((await comparePlan(c, request)).status).toBe("unavailable");
    expect(c.readQualifiedPlan).not.toHaveBeenCalled();
  }
  expect(await snapshot()).toEqual(before);
  await assertReleased();
});

test("read-only comparison does not change subscriber history; revocation during released reader blocks match", async () => {
  const before = await snapshot();
  let revoked = false;
  const c = context(first, async target => {
    await assertReleased();
    revoked = true;
    return facts(target, first.terms);
  });
  const approved = c.authorize;
  const ctx = {...c, authorize: async () => revoked ? null : approved()};
  expect(await comparePlan(ctx, first.request)).toEqual({status: "unavailable", differences: [], reason: "not_authorized"});
  expect(c.readQualifiedPlan).toHaveBeenCalledTimes(1);
  const absent = context(first, async target => {
    await assertReleased();
    return {...target, resource: "plan", status: "absent", authoritative: true, observedAtMs: Date.now()};
  });
  expect(await comparePlan(absent, first.request)).toEqual({status: "missing", differences: [], reason: "remote_absent"});
  expect(await snapshot()).toEqual(before);
  await assertReleased();
});

test("account disabled after fresh read cannot report in_sync", async () => {
  const isolated = await seed("test");
  const before = await snapshot();
  const c = context(isolated, async target => {
    await assertReleased();
    await h.client.query(`UPDATE "${schema}".merchant_provider_accounts SET disabled_at = clock_timestamp() WHERE id = $1`,
      [isolated.scope.accountId]);
    return facts(target, isolated.terms);
  });
  try {
    expect(await comparePlan(c, isolated.request)).toEqual({status:"unavailable", differences:[], reason:"local_unavailable"});
    expect(c.readQualifiedPlan).toHaveBeenCalledTimes(1);
    const d = context(isolated);
    expect((await comparePlan(d, isolated.request)).status).toBe("unavailable");
    expect(d.readQualifiedPlan).not.toHaveBeenCalled();
  } finally {
    await h.client.query(`UPDATE "${schema}".merchant_provider_accounts SET disabled_at = NULL WHERE id = $1`,
      [isolated.scope.accountId]);
  }
  expect(await snapshot()).toEqual(before);
  await assertReleased();
});


test("real database reverification at microsecond precision invalidates otherwise matching remote evidence", async () => {
  const query = `"${schema}".merchant_provider_accounts`;
  const key = first.scope.accountId;
  const original = (await h.client.query<{verified:string}>(`SELECT verified_at::text AS verified FROM ${query} WHERE id=$1`,[key])).rows[0]!.verified;
  await h.client.query(`UPDATE ${query} SET verified_at='2020-01-01 00:00:00.000001+00' WHERE id=$1`,[key]);
  try {
    const c = context(first, async target => {
      await assertReleased();
      await h.client.query(`UPDATE ${query} SET verified_at=verified_at + interval '1 microsecond' WHERE id=$1`,[key]);
      return facts(target,first.terms);
    });
    expect(await comparePlan(c,first.request)).toEqual({status:"unavailable",differences:[],reason:"local_unavailable"});
    expect(c.readQualifiedPlan).toHaveBeenCalledTimes(1);
    expect(await comparePlan(context(first),first.request)).toEqual({status:"in_sync",differences:[]});
    await assertReleased();
  } finally {
    await h.client.query(`UPDATE ${query} SET verified_at=$2::timestamptz WHERE id=$1`,[key,original]);
  }
});

test("installed operations comparison delegates only to authenticated server composition", async () => {
  const {compareInstalledPlan}=await import("../../src/interfaces/operations");
  const before=await snapshot();
  expect(await compareInstalledPlan(first.request)).toEqual({status:"unavailable",differences:[],reason:"installed_authority_unavailable"});
  const denied=vi.fn(async()=>null);
  expect(await compareInstalledPlan(first.request,{resolveComparison:denied})).toEqual({status:"denied",differences:[],reason:"not_authorized"});
  expect(denied).toHaveBeenCalledTimes(1);
  const c=context(first),resolveComparison=vi.fn(async()=>c);
  expect(await compareInstalledPlan({...first.request,accountId:otherAccount.scope.accountId},{resolveComparison})).toEqual({status:"unavailable",differences:[],reason:"invalid_request"});
  expect(resolveComparison).not.toHaveBeenCalled();
  expect(await compareInstalledPlan(first.request,{resolveComparison})).toEqual({status:"in_sync",differences:[]});
  expect(c.readQualifiedPlan).toHaveBeenCalledTimes(1);
  expect(await snapshot()).toEqual(before);
  await assertReleased();
});
