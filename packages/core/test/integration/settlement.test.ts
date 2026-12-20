import { Pool } from "pg";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import { parseConfig } from "../../src/foundation/config";
import { createDatabaseClientFromConfig, type DatabaseClient } from "../../src/infra/database/client";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { runTransaction } from "../../src/infra/database/transaction";
import type { MerchantBinding } from "../../src/infra/vault/eligibility";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { resolveCustomer, bindProviderCustomer } from "../../src/domain/customers";
import { approveRevision, closeCheckout, createOrder, openCheckout, type CheckoutTx } from "../../src/domain/checkout/orders";
import { claimCheckout, saveCheckoutResponse, supersedeCheckout, type StartResult } from "../../src/domain/checkout/attempts";
import { settleObservation, type VerifiedObservation } from "../../src/domain/settlement";
import { claimCommand, completeLocalCommand, type CommandRequest, type CommandChecks } from "../../src/orchestration/idempotency/commands";
import { install, provision, roles, insert } from "./initial-schema-fixtures";
import { startPostgres, type PostgresHarness } from "./postgres";
import { closeSuiteResources, trackPoolRemovals, type PoolRemovals } from "./pool-cleanup";

const schema = "settlement_test";
let h: PostgresHarness;
let pool: Pool;
let removals: PoolRemovals | undefined;
let db: DatabaseClient<DatabaseSchema>;
let projectId: string;
beforeAll(async () => {
  h = await startPostgres();
  await provision(h);
  await install(h, schema);
  projectId = (await h.client.query<{id: string}>(`select id from ${schema}.projects`)).rows[0]!.id;
  pool = new Pool({connectionString: h.databaseUrl, max: 32, options: `-c role=${roles.runtime}`});
  removals = trackPoolRemovals(pool);
  expect((await pool.query("select current_user as role")).rows[0].role).toBe(roles.runtime);
  db = createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment: "test", deployment: "local", database: pool, schema}));
});
afterAll(() => closeSuiteResources({ label: "settlement", database: db, pool, removals, harness: h }));

async function transact<T>(work: (tx: CheckoutTx) => Promise<T>): Promise<T> {
  const result = await runTransaction(db, work);
  if (result.status !== "committed") throw result.error;
  return result.value;
}
async function now(): Promise<Date> {
  return (await h.client.query<{now: Date}>("select clock_timestamp() as now")).rows[0]!.now;
}
const policy = {destination: "synthetic-store", assignee: "synthetic-reviewer"};
const expires = async () => new Date((await now()).getTime() + 120_000);

async function fixture(mode: "payment" | "credits" = "payment", existingBinding?: MerchantBinding) {
  const scope = {projectId, environment: "test" as const};
  const identity = {externalId: id()};
  const customer = await transact(tx => resolveCustomer(tx, scope, identity, {scope, identity}));
  const binding = existingBinding ?? {...scope, accountId: id(), provider: "stripe" as const, merchantRef: id()};
  if (!existingBinding) {
    await insert(h.client, schema, "merchant_provider_accounts", {id: binding.accountId,
    project_id: projectId, environment: "test", provider: binding.provider, merchant_ref: binding.merchantRef,
    verified_at: await now()});
  await insert(h.client, schema, "credential_versions", {id: id(), project_id: projectId, environment: "test",
    account_id: binding.accountId, purpose: "api", version: 1, source: "environment", activated_at: await now()});
  }
  const remoteCustomerId = id();
  await transact(tx => bindProviderCustomer(tx, customer, binding, remoteCustomerId,
    {customer, binding, remoteId: remoteCustomerId}));
  const orderId = await transact(tx => createOrder(tx, customer, id()));
  const order = {...customer, orderId};
  const terms = mode === "payment" ? {features: ["download"]} : {units: "250"};
  const revisionId = await transact(tx => approveRevision(tx, order, {mode, amountMinor: 100n, currency: "USD", terms}));
  const expiry = await expires();
  const sessionId = await transact(tx => openCheckout(tx, order, revisionId, expiry));
  return {...order, sessionId, revisionId, binding, credentialVersion: 1, remoteCustomerId, mode};
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
type Dispatch = Extract<StartResult, {kind: "dispatch"}>;
async function start(f: Fixture): Promise<Dispatch> {
  const r = await transact(tx => claimCheckout(tx, f));
  if (r.kind !== "dispatch") throw new Error("Expected dispatch owner");
  return r;
}

async function capture(f: Fixture, dispatch: Dispatch): Promise<VerifiedObservation & {kind: "capture"}> {
  return {kind: "capture", captureId: id(), capturedAt: await now(), binding: f.binding,
    customerId: f.customerId, remoteCustomerId: f.remoteCustomerId, reference: dispatch.reference,
    revisionId: f.revisionId, mode: f.mode, amountMinor: 100n, currency: "USD", factKey: id(),
    source: "lookup", correlationId: id(), generation: dispatch.claim.generation};
}

async function waitFor(predicate: () => Promise<boolean>) {
  const deadline = Date.now() + 10_000;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("Checkout lock barrier timed out");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
async function counts(f: Fixture) {
  return transact(async tx => {
    const payments = await tx.db.selectFrom("payments").selectAll().where("order_id", "=", f.orderId).execute();
    const receipts = await tx.db.selectFrom("purchase_receipts").selectAll().where("order_id", "=", f.orderId).execute();
    const cases = await tx.db.selectFrom("adjustment_cases").selectAll().where("customer_id", "=", f.customerId).execute();
    const grants = await tx.db.selectFrom("entitlement_grants").selectAll().where("customer_id", "=", f.customerId).execute();
    const lots = await tx.db.selectFrom("credit_buckets").selectAll().where("customer_id", "=", f.customerId).execute();
    const ledger = await tx.db.selectFrom("credit_ledger_entries").selectAll().where("customer_id", "=", f.customerId).execute();
    const events = await tx.db.selectFrom("payment_events").selectAll().where("customer_id", "=", f.customerId).execute();
    const outbox = await tx.db.selectFrom("hook_deliveries").selectAll()
      .where(sql<string>`envelope->>'customerId'`, "=", f.customerId).execute();
    return {payments, receipts, cases, grants, lots, ledger, events, outbox};
  });
}

test("T01: 100 starts across two revisions converge on exactly one sending owner", async () => {
  const f = await fixture();
  const revisionId = await transact(tx => approveRevision(tx, f, {mode: "payment", amountMinor: 200n,
    currency: "USD", terms: {features: ["later"]}}));
  const expiry = await expires();
  const sessionId = await transact(tx => openCheckout(tx, f, revisionId, expiry));
  const blocker = await pool.connect();
  let pending: Promise<StartResult[]> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query(`select id from ${schema}.customers where id=$1 for update`, [f.customerId]);
    const pid = (await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
    pending = Promise.all(Array.from({length: 100}, (_, i) => transact(tx =>
      claimCheckout(tx, i % 2 ? {...f, sessionId, revisionId} : f))));
    await waitFor(async () => Number((await h.client.query(
      "select count(*) from pg_stat_activity where $1=any(pg_blocking_pids(pid))", [pid])).rows[0].count) > 0);
  } finally { await blocker.query("rollback"); blocker.release(); }
  const results = await pending!;
  expect(results.filter(r => r.kind === "dispatch")).toHaveLength(1);
  expect(results.filter(r => r.kind === "pending")).toHaveLength(99);
  const attempts = await transact(tx => tx.db.selectFrom("provider_transactions").selectAll().where("order_id", "=", f.orderId).execute());
  expect(attempts).toHaveLength(1);
  expect(attempts[0]).toMatchObject({state: "sending", generation: "1"});
  expect((await counts(f)).payments).toHaveLength(1);
});

test("T01: usable redirect is returned only before expiry; stale sender cannot overwrite it", async () => {
  const f = await fixture(), dispatch = await start(f);
  const response = {remoteSessionId: id(), redirectCiphertext: Buffer.from("synthetic encrypted"), redirectExpiresAt: await expires()};
  expect(await transact(tx => saveCheckoutResponse(tx, {...dispatch.claim, generation: "0"}, response))).toBe("evidence");
  expect(await transact(tx => saveCheckoutResponse(tx, dispatch.claim, response))).toBe("stored");
  expect(await transact(tx => claimCheckout(tx, f))).toMatchObject({kind: "redirect", attemptId: dispatch.claim.attemptId});
  expect(await transact(tx => saveCheckoutResponse(tx, dispatch.claim, {...response, remoteSessionId: id()}))).toBe("evidence");
  await h.client.query(`update ${schema}.checkout_sessions set expires_at=clock_timestamp()-interval '1 second' where id=$1`, [f.sessionId]);
  await expect(transact(tx => claimCheckout(tx, f))).rejects.toMatchObject({code: "SESSION_EXPIRED"});
  const attempt = await transact(tx => tx.db.selectFrom("provider_transactions").selectAll().where("id","=",dispatch.claim.attemptId).executeTakeFirstOrThrow());
  expect(attempt.remote_session_id).toBe(response.remoteSessionId);
  expect((await counts(f)).events.filter(e => e.kind === "late_init_response")).toHaveLength(2);
});

test("F04: failure then expired checkout then late capture corrects history; later failure cannot erase it", async () => {
  const f = await fixture(), dispatch = await start(f), fact = await capture(f, dispatch);
  const failure = {...fact, kind: "failure" as const, factKey: id()};
  expect(await transact(tx => settleObservation(tx, dispatch.claim, failure, policy))).toMatchObject({disposition: "failed"});
  await h.client.query(`update ${schema}.checkout_sessions set expires_at=clock_timestamp()-interval '1 second' where id=$1`, [f.sessionId]);
  await transact(tx => closeCheckout(tx, f));
  const settled = await transact(tx => settleObservation(tx, dispatch.claim, fact, policy));
  expect(settled.disposition).toBe("fulfilled");
  expect(await transact(tx => settleObservation(tx, dispatch.claim, fact, policy))).toEqual(settled);
  await transact(tx => settleObservation(tx, dispatch.claim, {...failure, factKey: id()}, policy));
  const state = await counts(f);
  expect(state.payments).toHaveLength(1);
  expect(state.payments[0]).toMatchObject({status: "succeeded", capture_id: fact.captureId});
  expect(state.events.map(e => e.kind)).toContain("capture_correction");
  expect(state.receipts).toHaveLength(1);
  expect(state.grants).toHaveLength(1);
  expect(state.outbox).toHaveLength(1);
  const session = await transact(tx => tx.db.selectFrom("checkout_sessions").selectAll().where("id","=",f.sessionId).executeTakeFirstOrThrow());
  expect(session.state).toBe("completed");
  expect(session.completed_at!.getTime()).toBeGreaterThan(session.expires_at.getTime());
  expect(session.closed_at).not.toBeNull();
});

test("F04/F11: two distinct concurrent captures produce one receipt and one tracked surplus", async () => {
  const f = await fixture(), dispatch = await start(f);
  const facts = await Promise.all([capture(f, dispatch), capture(f, dispatch)]);
  const results = await Promise.all(facts.map(fact => transact(tx => settleObservation(tx, dispatch.claim, fact, policy))));
  expect(results.map(r => r.disposition).sort()).toEqual(["fulfilled","surplus"]);
  const state = await counts(f);
  expect(state.payments.map(p => p.status)).toEqual(["succeeded","succeeded"]);
  expect(new Set(state.payments.map(p => p.capture_id)).size).toBe(2);
  expect(state.receipts).toHaveLength(1);
  expect(state.cases).toHaveLength(1);
  expect(state.cases[0]).toMatchObject({kind: "surplus_payment", state: "open", assigned_to: policy.assignee});
  expect(state.grants).toHaveLength(1);
  expect(state.outbox).toHaveLength(2);
  expect(await transact(tx => settleObservation(tx, dispatch.claim, {...facts[0]!, factKey: id()}, policy))).toEqual(results[0]);
});

test("F05: amount, currency and customer mismatch are quarantined with exact evidence and no grant", async () => {
  const f = await fixture(), dispatch = await start(f), fact = await capture(f, dispatch);
  const other = {...fact, customerId: id(), amountMinor: 101n, currency: "EUR"};
  const result = await transact(tx => settleObservation(tx, dispatch.claim, other, policy));
  expect(result.disposition).toBe("quarantined");
  const state = await counts(f);
  expect(state.payments.find(p => p.id === result.paymentId)).toMatchObject({status: "quarantined", amount_minor: "101", currency: "EUR"});
  expect(state.cases[0]).toMatchObject({id: result.caseId, state: "open", assigned_to: policy.assignee});
  expect(state.events[0]!.facts).toMatchObject({expected: {amountMinor: "100", currency: "USD", customerId: f.customerId},
    observed: {amountMinor: "101", currency: "EUR", customerId: other.customerId}});
  expect(state.receipts).toHaveLength(0);
  expect(state.grants).toHaveLength(0);
  expect(state.outbox).toHaveLength(1);
  expect(await transact(tx => settleObservation(tx, dispatch.claim, other, policy))).toEqual(result);
});

test("reviewed override fences stale owner and keeps late capture monitoring", async () => {
  const f = await fixture(), first = await start(f);
  await transact(tx => supersedeCheckout(tx, first.claim, {reviewer: "reviewer", reason: "reviewed ambiguous send",
    compensatingSteps: "monitor original reference"}));
  const second = await start(f);
  expect(second.claim.attemptId).not.toBe(first.claim.attemptId);
  expect(await transact(tx => saveCheckoutResponse(tx, first.claim, {remoteSessionId: id(),
    redirectCiphertext: Buffer.from("synthetic"), redirectExpiresAt: new Date(Date.now()+60_000)}))).toBe("evidence");
  const old = await transact(tx => tx.db.selectFrom("provider_transactions").selectAll().where("id","=",first.claim.attemptId).executeTakeFirstOrThrow());
  expect(old).toMatchObject({state: "superseded", generation: "2"});
  expect(old.next_reconcile_at).not.toBeNull();
  const fact = await capture(f, first);
  expect(await transact(tx => settleObservation(tx, first.claim, fact, policy))).toMatchObject({disposition: "fulfilled"});
  expect((await counts(f)).cases.map(c => c.kind)).toContain("residual_risk");
});

test("T02: credit settlement and durable command outcome survive cache eviction; exact grant once", async () => {
  const f = await fixture("credits"), dispatch = await start(f), fact = await capture(f, dispatch);
  const request: CommandRequest = {projectId, environment: "test", ownerScope: f.customerId,
    operationKind: "credit.settlement", keys: {explicit: fact.factKey},
    intent: {terms: {orderId: f.orderId, captureId: fact.captureId, amountMinor: "100", currency: "USD"}}};
  const checks: CommandChecks = {
    async authorize() { return {scope: request, actorRef: "synthetic-operator"}; },
    async validateReplay(tx, scope, outcome) {
      const found = await tx.db.selectFrom("purchase_receipts").select("id").where("project_id","=",scope.projectId)
        .where("environment","=",scope.environment).where("customer_id","=",scope.ownerScope)
        .where("id","=",outcome.resourceId).executeTakeFirst();
      return found ? "available" : "missing";
    }
  };
  const claimed = await transact(tx => claimCommand(tx, request, checks));
  if (claimed.kind !== "execute") throw new Error("Expected executable command");
  let reached = false;
  await expect(transact(tx => completeLocalCommand(tx, claimed.lease, async local => {
    expect(await settleObservation(local, dispatch.claim, fact, policy)).toMatchObject({disposition:"fulfilled"});
    reached = true;
    throw new Error("synthetic interruption before command completion");
  }))).rejects.toBeDefined();
  expect(reached).toBe(true);
  expect((await counts(f)).ledger).toHaveLength(0);
  await h.client.query(`update ${schema}.idempotency_keys set lease_until=clock_timestamp()-interval '1 second' where id=$1`,
    [claimed.lease.commandId]);
  const reclaimed = await transact(tx => claimCommand(tx, request, checks));
  if (reclaimed.kind !== "execute") throw new Error("Expected reclaimed command");
  expect(BigInt(reclaimed.lease.generation)).toBeGreaterThan(BigInt(claimed.lease.generation));
  await expect(transact(tx => completeLocalCommand(tx, claimed.lease, async () => {
    throw new Error("Stale command must not run");
  }))).rejects.toMatchObject({code:"IDEMPOTENCY_IN_PROGRESS"});
  const outcome = await transact(tx => completeLocalCommand(tx, reclaimed.lease, async local => {
    const settled = await settleObservation(local, dispatch.claim, fact, policy);
    if (!settled.receiptId) throw new Error("Expected receipt");
    return settled.receiptId;
  }));
  await h.client.query(`update ${schema}.idempotency_keys set safe_response=null,cache_until=clock_timestamp()-interval '1 second' where id=$1`,
    [claimed.lease.commandId]);
  expect(await transact(tx => claimCommand(tx, request, checks))).toMatchObject({kind:"replay", result: outcome});
  const state = await counts(f);
  expect(state.receipts).toHaveLength(1);
  expect(state.lots).toHaveLength(1);
  expect(state.lots[0]).toMatchObject({original_units:"250", remaining_units:"250", receipt_id:outcome.resourceId});
  expect(state.ledger).toHaveLength(1);
  expect(state.ledger[0]).toMatchObject({delta:"250", kind:"grant", group_id:outcome.resourceId});
  expect(state.outbox).toHaveLength(1);
});

test("atomic rollback leaves payment, receipt, lot, grant and outbox unchanged", async () => {
  const f = await fixture("credits"), dispatch = await start(f), fact = await capture(f, dispatch);
  let reached = false;
  await expect(transact(async tx => {
    expect(await settleObservation(tx, dispatch.claim, fact, policy)).toMatchObject({disposition:"fulfilled"});
    reached = true;
    throw new Error("synthetic rollback");
  })).rejects.toBeDefined();
  expect(reached).toBe(true);
  const state = await counts(f);
  expect(state.payments[0]!.status).toBe("pending");
  expect(state.receipts).toHaveLength(0);
  expect(state.lots).toHaveLength(0);
  expect(state.ledger).toHaveLength(0);
  expect(state.events).toHaveLength(0);
  expect(state.outbox).toHaveLength(0);
  expect(await transact(tx => settleObservation(tx, dispatch.claim, fact, policy))).toMatchObject({disposition: "fulfilled"});
});

test("T02: checkout creation replays its original revision and never reissues an expired session", async () => {
  const f = await fixture();
  const request: CommandRequest = {projectId, environment:"test", ownerScope:f.customerId,
    operationKind:"checkout.create", keys:{explicit:id()},
    intent:{terms:{orderId:f.orderId, revisionId:f.revisionId}}};
  const checks: CommandChecks = {
    async authorize() { return {scope:request, actorRef:"synthetic-operator"}; },
    async validateReplay(tx, scope, result) {
      const row = await tx.db.selectFrom("checkout_sessions").selectAll().where("project_id","=",scope.projectId)
        .where("environment","=",scope.environment).where("customer_id","=",scope.ownerScope)
        .where("id","=",result.resourceId).executeTakeFirst();
      return !row ? "missing" : row.state !== "open" || row.expires_at <= await tx.readClockTimestamp() ? "expired" : "available";
    }
  };
  const claimed = await transact(tx => claimCommand(tx, request, checks));
  if (claimed.kind !== "execute") throw new Error("Expected executable command");
  const expiry = await expires();
  const outcome = await transact(tx => completeLocalCommand(tx, claimed.lease,
    tx2 => openCheckout(tx2, f, f.revisionId, expiry)));
  await transact(tx => approveRevision(tx, f, {mode:"payment", currency:"USD", amountMinor:900n, terms:{features:["new"]}}));
  await h.client.query(`update ${schema}.idempotency_keys set safe_response=null,cache_until=clock_timestamp()-interval '1 second' where id=$1`,
    [claimed.lease.commandId]);
  expect(await transact(tx => claimCommand(tx, request, checks))).toMatchObject({kind:"replay",result:outcome});
  const session = await transact(tx => tx.db.selectFrom("checkout_sessions").selectAll()
    .where("id","=",outcome.resourceId).executeTakeFirstOrThrow());
  expect(session.revision_id).toBe(f.revisionId);
  await h.client.query(`update ${schema}.checkout_sessions set expires_at=clock_timestamp()-interval '1 second' where id=$1`, [session.id]);
  expect(await transact(tx => claimCommand(tx, request, checks))).toMatchObject({kind:"blocked", error:{code:"SESSION_EXPIRED"}});
});

test("a cancelled order retains a verified capture but issues no grant or receipt", async () => {
  const f = await fixture(), dispatch = await start(f), fact = await capture(f, dispatch);
  await transact(async tx => {
    await tx.db.updateTable("orders").set({cancelled_at:await tx.readClockTimestamp()}).where("id","=",f.orderId).execute();
  });
  expect(await transact(tx => settleObservation(tx, dispatch.claim, fact, policy))).toMatchObject({disposition:"surplus"});
  const state = await counts(f);
  expect(state.payments[0]!.status).toBe("succeeded");
  expect(state.cases).toHaveLength(1);
  expect(state.receipts).toHaveLength(0);
  expect(state.grants).toHaveLength(0);
  expect(state.outbox).toHaveLength(1);
});

test("stale negative verification is evidence only and cannot retire a newer generation", async () => {
  const f = await fixture(), dispatch = await start(f), fact = await capture(f, dispatch);
  expect(await transact(tx => settleObservation(tx, dispatch.claim, {...fact, kind:"failure", generation:"0"}, policy)))
    .toMatchObject({disposition:"ignored"});
  expect(await transact(tx => claimCheckout(tx, f))).toMatchObject({kind:"pending", attemptId:dispatch.claim.attemptId});
  const state = await counts(f);
  expect(state.payments[0]!.status).toBe("pending");
  expect(state.events[0]!.kind).toBe("stale_failure_evidence");
});

test("R1 late mismatch after replacement must survive with evidence and one open attempt",async()=>{
  const f=await fixture(), a=await start(f), late=await capture(f,a);
  const negative={...late,kind:"failure" as const,factKey:id()};
  expect((await transact(tx=>settleObservation(tx,a.claim,negative,policy))).disposition).toBe("failed");
  const b=await start(f);
  const result=await transact(tx=>settleObservation(tx,a.claim,{...late,amountMinor:101n},policy)).catch(e=>e.code);
  const s=await counts(f);
  const current=await transact(tx=>claimCheckout(tx,f));
  expect(current).toMatchObject({kind:"pending",attemptId:b.claim.attemptId});
  expect([result.disposition??result,s.cases.length,s.events.length,s.outbox.length,s.receipts.length]).toEqual(["quarantined",1,2,1,0]);
  expect(s.grants).toHaveLength(0);
  expect(s.payments.find(p => p.capture_id === late.captureId)).toMatchObject({status:"quarantined",amount_minor:"101"});
  const attempts = await transact(tx => tx.db.selectFrom("provider_transactions").selectAll().where("order_id","=",f.orderId).execute());
  expect(attempts.filter(a => ["prepared","sending","usable","uncertain","review"].includes(a.state)).map(a=>a.id))
    .toEqual([b.claim.attemptId]);
  expect(attempts.find(row=>row.id===a.claim.attemptId)?.next_reconcile_at).not.toBeNull();
  expect(await transact(tx=>settleObservation(tx,a.claim,{...late,amountMinor:101n},policy))).toEqual(result);
  const negativeB = {...await capture(f,b),kind:"failure" as const};
  await transact(tx=>settleObservation(tx,b.claim,negativeB,policy));
  expect(await transact(tx=>claimCheckout(tx,f))).toMatchObject({kind:"pending",attemptId:a.claim.attemptId});
});

test("R2 a known session on a different attempt must not fulfill this attempt",async()=>{
  const f=await fixture(),a=await start(f),remoteSessionId=id();
  const r={remoteSessionId,redirectCiphertext:Buffer.from("synthetic"),redirectExpiresAt:await expires()};
  expect(await transact(tx=>saveCheckoutResponse(tx,a.claim,r))).toBe("stored");
  await transact(tx=>supersedeCheckout(tx,a.claim,{reviewer:"reviewer",reason:"ambiguous",compensatingSteps:"monitor"}));
  const b=await start(f),fact={...await capture(f,b),remoteSessionId};
  const result=await transact(tx=>settleObservation(tx,b.claim,fact,policy));
  const s=await counts(f);
  expect([result.disposition,s.receipts.length,s.grants.length]).toEqual(["quarantined",0,0]);
  expect(s.payments.find(p=>p.id===result.paymentId)?.capture_id).toBeNull();
  const original={...await capture(f,a),remoteSessionId,captureId:fact.captureId,factKey:fact.factKey};
  expect(await transact(tx=>settleObservation(tx,a.claim,original,policy))).toMatchObject({disposition:"fulfilled"});
});

test("R3 foreign merchant evidence must not reserve local fact or capture identities",async()=>{
  const f=await fixture(),other=await fixture(),a=await start(f),fact=await capture(f,a);
  const foreign={...fact,binding:other.binding};
  const review=await transact(tx=>settleObservation(tx,a.claim,foreign,policy));
  expect(review.disposition).toBe("quarantined");
  expect(await transact(tx=>settleObservation(tx,a.claim,foreign,{...policy,destination:"other-store"}))).toEqual(review);
  expect(await transact(tx=>settleObservation(tx,a.claim,{...foreign,factKey:id()},{...policy,destination:"other-store"}))).toEqual(review);
  const before=await counts(f);
  expect(before.cases).toHaveLength(1);
  expect(before.outbox).toHaveLength(1);
  expect(before.receipts).toHaveLength(0);
  expect(before.events.every(e=>e.fact_key!==fact.factKey)).toBe(true);
  const local=await transact(tx=>settleObservation(tx,a.claim,fact,policy)).catch(e=>e.code);
  const second=await transact(tx=>settleObservation(tx,a.claim,{...fact,factKey:id()},policy)).catch(e=>e.code);
  expect([before.payments.some(p=>p.account_id===f.binding.accountId&&p.capture_id===fact.captureId),
    local.disposition??local,second.disposition??second,(await counts(f)).receipts.length]).toEqual([false,"fulfilled","fulfilled",1]);
});

test("R4 review notification needs reason and case deadline",async()=>{
  const f=await fixture(),a=await start(f),fact=await capture(f,a);
  await transact(tx=>settleObservation(tx,a.claim,{...fact,amountMinor:99n},policy));
  const s=await counts(f), env=s.outbox[0]!.envelope as Record<string,unknown>;
  expect([env.kind,env.reason,env.deadline]).toEqual(["onPaymentQuarantined","observation_mismatch",s.cases[0]!.deadline!.toISOString()]);
  expect(env.version).toBe(1);
  expect(env).not.toHaveProperty("observed");
  expect(env).not.toHaveProperty("expected");
  expect(env).not.toHaveProperty("orderReference");
  expect(JSON.stringify(env)).not.toContain(f.remoteCustomerId);
  expect(JSON.stringify(env)).not.toContain(fact.captureId);
});

test("R5 do not persist contact and address fields in append-only terms",async()=>{
  const f=await fixture();
  const r=await transact(tx=>approveRevision(tx,f,{mode:"payment",currency:"USD",amountMinor:100n,
    terms:{features:["download"],email:"synthetic@example.invalid",shippingAddress:{city:"Example"}}})).catch(e=>e.code);
  const rows=await transact(tx=>tx.db.selectFrom("order_revisions").select("terms").where("order_id","=",f.orderId).execute());
  expect([r==="VALIDATION_ERROR",rows.length,JSON.stringify(rows).includes("synthetic@example.invalid")]).toEqual([true,1,false]);
});

test("R6 approval persists one snapshot even if caller reuses object while awaiting locks",async()=>{
  const f=await fixture(),input={mode:"payment" as const,amountMinor:100n,currency:"USD",terms:{features:["download"]}};
  const revisionId=await transact(async tx=>{
    const pending=approveRevision(tx,f,input);
    input.amountMinor=200n;
    return pending;
  });
  const expiry=await expires();
  const sessionId=await transact(tx=>openCheckout(tx,f,revisionId,expiry));
  const next={...f,sessionId,revisionId};
  const a=await start(next),fact={...await capture(next,a),amountMinor:BigInt(a.amountMinor)};
  const result=await transact(tx=>settleObservation(tx,a.claim,fact,policy)).catch(e=>e.code);
  expect([a.amountMinor,result.disposition??result,(await counts(f)).receipts.length]).toEqual(["100","fulfilled",1]);
});

test("R7 replay under a new destination must respect the original routing snapshot",async()=>{
  const f=await fixture(),a=await start(f),fact=await capture(f,a);
  const first=await transact(tx=>settleObservation(tx,a.claim,fact,policy));
  const second=await transact(tx=>settleObservation(tx,a.claim,{...fact,factKey:id()},{...policy,destination:"later-store"}));
  expect(first).toEqual(second);
  expect((await counts(f)).outbox.map(d=>d.destination).sort()).toEqual([policy.destination]);
});

test("R2b same merchant and customer, different order already owns the provider session",async()=>{
  const f=await fixture(),a=await start(f),remoteSessionId=id();
  const response={remoteSessionId,redirectCiphertext:Buffer.from("synthetic"),redirectExpiresAt:await expires()};
  expect(await transact(tx=>saveCheckoutResponse(tx,a.claim,response))).toBe("stored");
  const orderId=await transact(tx=>createOrder(tx,f,id()));
  const order={...f,orderId};
  const revisionId=await transact(tx=>approveRevision(tx,order,{mode:"payment",amountMinor:100n,currency:"USD",terms:{features:["other"]}}));
  const expiry=await expires();
  const sessionId=await transact(tx=>openCheckout(tx,order,revisionId,expiry));
  const other={...order,sessionId,revisionId},b=await start(other);
  const fact={...await capture(other,b),remoteSessionId};
  const result=await transact(tx=>settleObservation(tx,b.claim,fact,policy));
  const s=await counts(other);
  expect([result.disposition,s.receipts.length,s.grants.length]).toEqual(["quarantined",0,0]);
});

test("control: consistent session, stable route and subsequent observation keep one effect",async()=>{
  const f=await fixture(),a=await start(f),remoteSessionId=id();
  const response={remoteSessionId,redirectCiphertext:Buffer.from("synthetic"),redirectExpiresAt:await expires()};
  expect(await transact(tx=>saveCheckoutResponse(tx,a.claim,response))).toBe("stored");
  const fact={...await capture(f,a),remoteSessionId};
  const first=await transact(tx=>settleObservation(tx,a.claim,fact,policy));
  const second=await transact(tx=>settleObservation(tx,a.claim,{...fact,factKey:id()},policy));
  const s=await counts(f);
  expect(second).toEqual(first);
  expect([first.disposition,s.receipts.length,s.grants.length,s.events.length,s.outbox.length]).toEqual(["fulfilled",1,1,2,1]);
});

test("C2: a genuinely unseen session binds once; the same opaque ID is independent in another merchant", async () => {
  const f=await fixture(), other=await fixture(), a=await start(f), b=await start(other);
  const remoteSessionId=id(), remoteIntentId=id(),remoteItemId=id();
  const ids={remoteSessionId,remoteIntentId,remoteItemId};
  for (const [customer,dispatch] of [[f,a],[other,b]] as const) {
    const fact={...await capture(customer,dispatch),...ids};
    expect(await transact(tx=>settleObservation(tx,dispatch.claim,fact,policy))).toMatchObject({disposition:"fulfilled"});
    const row=await transact(tx=>tx.db.selectFrom("provider_transactions").selectAll()
      .where("id","=",dispatch.claim.attemptId).executeTakeFirstOrThrow());
    expect(row).toMatchObject({remote_session_id:remoteSessionId,remote_intent_id:remoteIntentId,remote_item_id:remoteItemId});
  }
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return {promise,resolve};
}

test.each(["initializer","settlement"] as const)("C2: %s binding serializes competing cross-customer observations", async firstKind => {
  const f=await fixture(), other=await fixture("payment",f.binding), a=await start(f), b=await start(other);
  const remoteSessionId=id();
  const response={remoteSessionId,redirectCiphertext:Buffer.from("synthetic"),redirectExpiresAt:await expires()};
  const factA={...await capture(f,a),remoteSessionId},factB={...await capture(other,b),remoteSessionId};
  const bound=deferred(),release=deferred();
  let pid=0;
  const first=transact(async tx=>{
    pid=(await sql<{pid:number}>`select pg_backend_pid() as pid`.execute(tx.db)).rows[0]!.pid;
    if (firstKind==="initializer") expect(await saveCheckoutResponse(tx,a.claim,response)).toBe("stored");
    else expect(await settleObservation(tx,a.claim,factA,policy)).toMatchObject({disposition:"fulfilled"});
    bound.resolve();
    await release.promise;
  });
  let second: Promise<unknown> | undefined;
  try {
    await Promise.race([bound.promise,first]);
    second= firstKind==="initializer" ? transact(tx=>settleObservation(tx,b.claim,factB,policy)) :
      transact(tx=>saveCheckoutResponse(tx,b.claim,response));
    // Observe the actual database wait rather than assuming both operations are concurrent.
    await waitFor(async()=>Number((await h.client.query(
      "select count(*) from pg_stat_activity where $1=any(pg_blocking_pids(pid))",[pid])).rows[0].count)>0);
  } finally {release.resolve();}
  await first;
  if (firstKind==="initializer") expect(await second).toMatchObject({disposition:"quarantined"});
  else expect(await second).toBe("evidence");
  expect((await counts(other)).receipts).toHaveLength(0);
  const rows=await transact(tx=>tx.db.selectFrom("provider_transactions").select(["id","remote_session_id"])
    .where("account_id","=",f.binding.accountId).where("remote_session_id","=",remoteSessionId).execute());
  expect(rows.map(r=>r.id)).toEqual([a.claim.attemptId]);
});

test("C2: simultaneous settlements cannot both claim one previously unbound remote ID", async()=>{
  const f=await fixture(),other=await fixture("payment",f.binding),a=await start(f),b=await start(other);
  const remoteSessionId=id(),factA={...await capture(f,a),remoteSessionId},factB={...await capture(other,b),remoteSessionId};
  const bound=deferred(),release=deferred();
  let pid=0;
  const first=transact(async tx=>{
    pid=(await sql<{pid:number}>`select pg_backend_pid() as pid`.execute(tx.db)).rows[0]!.pid;
    const result=await settleObservation(tx,a.claim,factA,policy);
    bound.resolve(); await release.promise; return result;
  });
  let second: Promise<unknown> | undefined;
  try {
    await Promise.race([bound.promise,first]);
    second=transact(tx=>settleObservation(tx,b.claim,factB,policy));
    await waitFor(async()=>Number((await h.client.query(
      "select count(*) from pg_stat_activity where $1=any(pg_blocking_pids(pid))",[pid])).rows[0].count)>0);
  } finally {release.resolve();}
  expect(await first).toMatchObject({disposition:"fulfilled"});
  expect(await second).toMatchObject({disposition:"quarantined"});
  expect((await counts(f)).receipts).toHaveLength(1);
  expect((await counts(other)).receipts).toHaveLength(0);
});

test("C3: local capture first survives a foreign observation sharing its fact and capture IDs",async()=>{
  const f=await fixture(),other=await fixture(),a=await start(f),fact=await capture(f,a);
  const accepted=await transact(tx=>settleObservation(tx,a.claim,fact,policy));
  const foreign={...fact,binding:other.binding};
  const review=await transact(tx=>settleObservation(tx,a.claim,foreign,policy));
  expect(review.disposition).toBe("quarantined");
  expect(await transact(tx=>settleObservation(tx,a.claim,foreign,policy))).toEqual(review);
  expect(await transact(tx=>settleObservation(tx,a.claim,fact,policy))).toEqual(accepted);
  const state=await counts(f);
  expect(state.payments.find(p=>p.id===review.paymentId)).toMatchObject({status:"quarantined",capture_id:null});
  expect(state.payments.find(p=>p.id===accepted.paymentId)).toMatchObject({status:"succeeded",capture_id:fact.captureId});
  expect(state.receipts).toHaveLength(1);
  expect(state.grants).toHaveLength(1);
  expect(state.cases).toHaveLength(1);
  expect(state.outbox).toHaveLength(2);
});

test("C1/C3/C4: a pre-existing order hold survives foreign evidence and a verified local capture",async()=>{
  const f=await fixture(),other=await fixture(),a=await start(f),fact=await capture(f,a);
  await transact(tx=>tx.db.updateTable("orders").set({hold_reason:"synthetic hold"}).where("id","=",f.orderId).execute());
  expect(await transact(tx=>settleObservation(tx,a.claim,{...fact,binding:other.binding},policy))).toMatchObject({disposition:"quarantined"});
  const result=await transact(tx=>settleObservation(tx,a.claim,fact,policy));
  expect(result.disposition).toBe("surplus");
  const state=await counts(f);
  expect(state.receipts).toHaveLength(0);
  expect(state.grants).toHaveLength(0);
  expect(state.payments.find(p=>p.id===result.paymentId)).toMatchObject({status:"succeeded",capture_id:fact.captureId});
  const review=state.cases.find(c=>c.id===result.caseId)!;
  expect(state.outbox.find(d=>d.event_key==="case:"+review.id)?.envelope).toMatchObject({
    kind:"onPaymentQuarantined",version:1,reason:"order_held",deadline:review.deadline.toISOString()
  });
});

test("C5: nested item contact data and foreign-mode fields leave no immutable revision",async()=>{
  const f=await fixture();
  for (const terms of [
    {lineItems:[{lineId:"line",sku:"sku",quantity:1,unitAmountMinor:"100",discountMinor:"0",taxMinor:"0",
      contact:"synthetic@example.invalid"}],shippingMinor:"0",shippingTaxMinor:"0"},
    {features:["download"],units:"100"}
  ]) {
    await expect(transact(tx=>approveRevision(tx,f,{mode:"payment",currency:"USD",amountMinor:100n,terms})))
      .rejects.toMatchObject({code:"VALIDATION_ERROR"});
  }
  const revisions=await transact(tx=>tx.db.selectFrom("order_revisions").select("id").where("order_id","=",f.orderId).execute());
  expect(revisions).toHaveLength(1);
});

test("C6: amount and reservation date remain immutable across an actual customer lock wait",async()=>{
  const f=await fixture(),reservationExpiresAt=await expires(),original=reservationExpiresAt.toISOString();
  const input={mode:"payment" as const,amountMinor:100n,currency:"USD",terms:{features:["download"]},reservationExpiresAt};
  const blocker=await pool.connect();
  let pending: Promise<string> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query(`select id from ${schema}.customers where id=$1 for update`,[f.customerId]);
    const pid=(await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
    pending=transact(tx=>approveRevision(tx,f,input));
    await waitFor(async()=>Number((await h.client.query(
      "select count(*) from pg_stat_activity where $1=any(pg_blocking_pids(pid))",[pid])).rows[0].count)>0);
    input.amountMinor=200n;
    input.reservationExpiresAt.setTime(0);
    input.terms.features.push("never-approved");
  } finally {await blocker.query("rollback");blocker.release();}
  const revisionId=await pending!;
  const row=await transact(tx=>tx.db.selectFrom("order_revisions").selectAll().where("id","=",revisionId).executeTakeFirstOrThrow());
  expect(row.amount_minor).toBe("100");
  expect(row.reservation_expires_at!.toISOString()).toBe(original);
  expect(row.terms).toEqual({features:["download"]});
  const expiry=await expires();
  const sessionId=await transact(tx=>openCheckout(tx,f,revisionId,expiry));
  const next={...f,revisionId,sessionId},a=await start(next),fact=await capture(next,a);
  expect(a.amountMinor).toBe("100");
  expect(await transact(tx=>settleObservation(tx,a.claim,fact,policy))).toMatchObject({disposition:"fulfilled"});
  expect((await counts(f)).grants.map(g=>g.feature_key)).toEqual(["download"]);
});

test("C6: corrupt persisted snapshot cannot authorize dispatch",async()=>{
  const f=await fixture(),revisionId=id();
  await insert(h.client,schema,"order_revisions",{id:revisionId,project_id:projectId,environment:"test",
    customer_id:f.customerId,order_id:f.orderId,revision:2,mode:"payment",amount_minor:"100",currency:"USD",
    terms:JSON.stringify({features:["download"]}),terms_hash:"inconsistent"});
  const expiry=await expires();
  const sessionId=await transact(tx=>openCheckout(tx,f,revisionId,expiry));
  await expect(transact(tx=>claimCheckout(tx,{...f,sessionId}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  expect((await counts(f)).payments).toHaveLength(0);
  expect(await transact(tx=>tx.db.selectFrom("provider_transactions").select("id").where("order_id","=",f.orderId).execute())).toHaveLength(0);
});

test("C7: reused review case keeps original deadline and delivery key; a new purchase may use new routing",async()=>{
  const f=await fixture(),a=await start(f),fact={...await capture(f,a),amountMinor:101n};
  const first=await transact(tx=>settleObservation(tx,a.claim,fact,policy));
  const original=(await counts(f)).outbox[0]!;
  expect(await transact(tx=>settleObservation(tx,a.claim,{...fact,factKey:id()},{...policy,destination:"later-store"}))).toEqual(first);
  const state=await counts(f);
  expect(state.outbox).toHaveLength(1);
  expect(state.outbox[0]).toEqual(original);
  expect(state.cases).toHaveLength(1);
  const other=await fixture(),b=await start(other),newFact=await capture(other,b);
  expect(await transact(tx=>settleObservation(tx,b.claim,newFact,{...policy,destination:"later-store"}))).toMatchObject({disposition:"fulfilled"});
  expect((await counts(other)).outbox.map(d=>d.destination)).toEqual(["later-store"]);
});

test("C4: surplus capture notification preserves its case deadline and safe reason",async()=>{
  const f=await fixture(),a=await start(f),first=await capture(f,a),second=await capture(f,a);
  await transact(tx=>settleObservation(tx,a.claim,first,policy));
  const result=await transact(tx=>settleObservation(tx,a.claim,second,policy));
  const state=await counts(f),review=state.cases.find(c=>c.id===result.caseId)!;
  expect(state.outbox.find(d=>d.event_key==="case:"+review.id)?.envelope).toMatchObject({
    version:1,reason:"receipt_already_issued",deadline:review.deadline.toISOString(),kind:"onPaymentQuarantined"
  });
});

test("C2: a matching repeat capture can bind newly verified identity without rerouting its receipt",async()=>{
  const f=await fixture(),other=await fixture("payment",f.binding),a=await start(f),b=await start(other);
  const first=await capture(f,a),remoteSessionId=id();
  const effect=await transact(tx=>settleObservation(tx,a.claim,first,policy));
  expect(await transact(tx=>settleObservation(tx,a.claim,{...first,factKey:id(),remoteSessionId},
    {...policy,destination:"later-store"}))).toEqual(effect);
  const second={...await capture(other,b),remoteSessionId};
  expect(await transact(tx=>settleObservation(tx,b.claim,second,policy))).toMatchObject({disposition:"quarantined"});
  expect((await counts(f)).outbox.map(d=>d.destination)).toEqual([policy.destination]);
  expect((await counts(other)).receipts).toHaveLength(0);
});

test("V1: same merchant, misrouted observation cannot occupy the rightful order's identities",async()=>{
  const f=await fixture(), other=await fixture("payment",f.binding);
  const a=await start(f),b=await start(other),fact=await capture(f,a);
  const misrouted=await transact(tx=>settleObservation(tx,b.claim,fact,policy));
  expect(misrouted.disposition).toBe("quarantined");
  const s=await counts(other);
  expect(s.receipts).toHaveLength(0);
  const correct=await transact(tx=>settleObservation(tx,a.claim,fact,policy)).catch(e=>e.code);
  const fresh=await transact(tx=>settleObservation(tx,a.claim,{...fact,factKey:id()},policy)).catch(e=>e.code);
  expect([s.payments.some(p=>p.capture_id===fact.captureId),correct.disposition??correct,
    fresh.disposition??fresh,(await counts(f)).receipts.length]).toEqual([false,"fulfilled","fulfilled",1]);
});

test("V2: exact replay of a quarantined object conflict still returns its case after a local fact",async()=>{
  const f=await fixture(),other=await fixture("payment",f.binding),a=await start(f),b=await start(other);
  const remoteSessionId=id();
  expect(await transact(tx=>saveCheckoutResponse(tx,a.claim,{remoteSessionId,redirectCiphertext:Buffer.from("synthetic"),
    redirectExpiresAt:new Date(Date.now()+60000)}))).toBe("stored");
  const good=await capture(other,b),conflict={...good,remoteSessionId};
  const review=await transact(tx=>settleObservation(tx,b.claim,conflict,policy));
  expect(review.disposition).toBe("quarantined");
  const local=await transact(tx=>settleObservation(tx,b.claim,good,policy));
  expect(local.disposition).toBe("fulfilled");
  const replay=await transact(tx=>settleObservation(tx,b.claim,conflict,policy)).catch(e=>e.code);
  expect(replay.disposition??replay).toBe("quarantined");
  expect(replay).toEqual(review);
});

test("V3: a verified mismatch remains a mismatch when an input object is reused",async()=>{
  const f=await fixture(),a=await start(f),fact={...await capture(f,a),amountMinor:101n};
  const result=await transact(async tx=>{
    const pending=settleObservation(tx,a.claim,fact,policy);
    fact.amountMinor=100n;
    return pending;
  });
  const s=await counts(f);
  expect([result.disposition,s.receipts.length,s.grants.length,(s.events[0]!.facts as {observed: {amountMinor: string}}).observed.amountMinor])
    .toEqual(["quarantined",0,0,"101"]);
});

test("V4: verified remote intent binding stays identical to the locked and recorded ID",async()=>{
  const f=await fixture(),other=await fixture("payment",f.binding),a=await start(f),b=await start(other);
  const owned=id(),free=id();
  const factA={...await capture(f,a),remoteIntentId:owned};
  expect((await transact(tx=>settleObservation(tx,a.claim,factA,policy))).disposition).toBe("fulfilled");
  const factB={...await capture(other,b),remoteIntentId:free};
  const blocker=await pool.connect();
  let pending:Promise<unknown>|undefined;
  try {
    await blocker.query("begin");
    const pid=(await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
    const key=JSON.stringify(["rqxp:remote",schema,f.projectId,f.environment,f.binding.accountId,"remote_intent_id",free]);
    await blocker.query("select pg_advisory_xact_lock(hashtextextended($1,0))",[key]);
    pending=transact(tx=>settleObservation(tx,b.claim,factB,policy));
    await waitFor(async()=>Number((await h.client.query("select count(*) from pg_stat_activity where $1=any(pg_blocking_pids(pid))",[pid])).rows[0].count)>0);
    factB.remoteIntentId=owned;
  } finally {await blocker.query("rollback");blocker.release();}
  await pending;
  const rows=await transact(tx=>tx.db.selectFrom("provider_transactions").select(["id","remote_intent_id"]).where("account_id","=",f.binding.accountId).execute());
  const s=await counts(other);
  expect((s.events[0]!.facts as {observed: {remoteIntentId: string}}).observed.remoteIntentId).toBe(free);
  expect([rows.filter(r=>r.remote_intent_id===owned).length,rows.find(r=>r.id===b.claim.attemptId)?.remote_intent_id===free]).toEqual([1,true]);
});

test("V1b: rightful capture first, then wrong target under same account",async()=>{
  const f=await fixture(),other=await fixture("payment",f.binding);
  const a=await start(f),b=await start(other),fact=await capture(f,a);
  expect((await transact(tx=>settleObservation(tx,a.claim,fact,policy))).disposition).toBe("fulfilled");
  const later=await transact(tx=>settleObservation(tx,b.claim,{...fact,factKey:id()},policy)).catch(e=>e.code);
  const s=await counts(other);
  expect([later.disposition??later,s.cases.length,s.receipts.length,(await counts(f)).receipts.length]).toEqual(["quarantined",1,0,1]);
});

test("V2b: a later contradictory remote session leaves the original receipt intact and enters review",async()=>{
  const f=await fixture(),other=await fixture("payment",f.binding),a=await start(f),b=await start(other);
  const remoteSessionId=id();
  expect(await transact(tx=>saveCheckoutResponse(tx,a.claim,{remoteSessionId,redirectCiphertext:Buffer.from("synthetic"),
    redirectExpiresAt:new Date(Date.now()+60000)}))).toBe("stored");
  const good=await capture(other,b),conflict={...good,remoteSessionId};
  expect((await transact(tx=>settleObservation(tx,b.claim,good,policy))).disposition).toBe("fulfilled");
  const late=await transact(tx=>settleObservation(tx,b.claim,conflict,policy)).catch(e=>e.code);
  const s=await counts(other);
  expect([late.disposition??late,s.cases.length,s.receipts.length,s.grants.length]).toEqual(["quarantined",1,1,1]);
});

test("V4b: an initializer response cannot switch remote intent IDs while waiting",async()=>{
  const f=await fixture(),other=await fixture("payment",f.binding),a=await start(f),b=await start(other);
  const owned=id(),free=id();
  const init={remoteSessionId:id(),remoteIntentId:owned,redirectCiphertext:Buffer.from("synthetic"),redirectExpiresAt:await expires()};
  expect(await transact(tx=>saveCheckoutResponse(tx,a.claim,init))).toBe("stored");
  const response={...init,remoteSessionId:id(),remoteIntentId:free};
  const blocker=await pool.connect();
  let pending:Promise<unknown>|undefined;
  try {
    await blocker.query("begin");
    const pid=(await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
    const key=JSON.stringify(["rqxp:remote",schema,f.projectId,f.environment,f.binding.accountId,"remote_intent_id",free]);
    await blocker.query("select pg_advisory_xact_lock(hashtextextended($1,0))",[key]);
    pending=transact(tx=>saveCheckoutResponse(tx,b.claim,response));
    await waitFor(async()=>Number((await h.client.query("select count(*) from pg_stat_activity where $1=any(pg_blocking_pids(pid))",[pid])).rows[0].count)>0);
    response.remoteIntentId=owned;
  } finally {await blocker.query("rollback");blocker.release();}
  await pending;
  const rows=await transact(tx=>tx.db.selectFrom("provider_transactions").select(["id","remote_intent_id"]).where("account_id","=",f.binding.accountId).execute());
  expect([rows.filter(r=>r.remote_intent_id===owned).length,rows.find(r=>r.id===b.claim.attemptId)?.remote_intent_id===free]).toEqual([1,true]);
});

test.each(["wrong first", "right first"] as const)("V1: concurrent %s keeps the rightful capture and review separate", async firstKind => {
  const f = await fixture(), other = await fixture("payment", f.binding);
  const a = await start(f), b = await start(other), fact = await capture(f, a);
  const firstTarget = firstKind === "wrong first" ? b.claim : a.claim;
  const secondTarget = firstKind === "wrong first" ? a.claim : b.claim;
  const written = deferred(), release = deferred();
  let pid = 0;
  const first = transact(async tx => {
    pid = (await sql<{pid: number}>`select pg_backend_pid() as pid`.execute(tx.db)).rows[0]!.pid;
    const result = await settleObservation(tx, firstTarget, fact, policy);
    written.resolve();
    await release.promise;
    return result;
  });
  let second: typeof first | undefined;
  try {
    await Promise.race([written.promise, first]);
    second = transact(tx => settleObservation(tx, secondTarget, fact, policy));
    await waitFor(async () => Number((await h.client.query(
      "select count(*) from pg_stat_activity where $1=any(pg_blocking_pids(pid))", [pid])).rows[0].count) > 0);
  } finally { release.resolve(); }
  const results = [await first, await second];
  expect(results.map(r => r?.disposition).sort()).toEqual(["fulfilled", "quarantined"]);
  const rightful = await counts(f), wrong = await counts(other);
  expect([rightful.receipts.length, rightful.grants.length, wrong.receipts.length, wrong.grants.length, wrong.cases.length])
    .toEqual([1, 1, 0, 0, 1]);
  expect(wrong.payments.every(p => p.capture_id === null)).toBe(true);
  expect(wrong.events.every(e => e.fact_key !== fact.factKey)).toBe(true);
  expect(await transact(tx => settleObservation(tx, b.claim, fact, policy)))
    .toMatchObject({disposition: "quarantined", caseId: wrong.cases[0]!.id});
  expect(await transact(tx => settleObservation(tx, a.claim, fact, policy)))
    .toMatchObject({disposition: "fulfilled", receiptId: rightful.receipts[0]!.id});
});

test("V1: same customer across orders cannot claim another order's reference or capture", async () => {
  const f = await fixture(), a = await start(f), fact = await capture(f, a);
  const orderId = await transact(tx => createOrder(tx, f, id()));
  const order = {...f, orderId};
  const revisionId = await transact(tx => approveRevision(tx, order, {mode: "payment", amountMinor: 200n,
    currency: "USD", terms: {features: ["other"]}}));
  const expiry = await expires();
  const sessionId = await transact(tx => openCheckout(tx, order, revisionId, expiry));
  const other = {...order, sessionId, revisionId}, b = await start(other);
  const review = await transact(tx => settleObservation(tx, b.claim, fact, policy));
  expect(review.disposition).toBe("quarantined");
  expect(await transact(tx => settleObservation(tx, b.claim, fact, policy))).toEqual(review);
  const wrong = await counts(other);
  expect(wrong.payments.every(p => p.capture_id === null)).toBe(true);
  expect(wrong.receipts).toHaveLength(0);
  expect(await transact(tx => settleObservation(tx, a.claim, fact, policy))).toMatchObject({disposition: "fulfilled"});
  const claimed = {...await capture(other, b), captureId: fact.captureId, amountMinor: 200n};
  // Even a self-consistent assertion cannot move an already-owned capture.
  const collision = await transact(tx => settleObservation(tx, b.claim, claimed, policy));
  expect(collision.disposition).toBe("quarantined");
  expect((await counts(other)).receipts).toHaveLength(0);
  expect((await counts(f)).receipts).toHaveLength(1);
  expect((await counts(f)).grants).toHaveLength(1);
});

test("V1: wrong-target delivery does not expose another customer's observed identifiers or price", async () => {
  const f = await fixture(), other = await fixture("payment", f.binding), a = await start(f), b = await start(other);
  const fact = {...await capture(f, a), amountMinor: 321n, currency: "EUR"};
  const review = await transact(tx => settleObservation(tx, b.claim, fact, policy));
  const s = await counts(other);
  expect(s.payments.find(p => p.id === review.paymentId)).toMatchObject({capture_id: null, amount_minor: "321", currency: "EUR"});
  expect(s.events[0]!.facts).toMatchObject({observed: {customerId: f.customerId, reference: a.reference, amountMinor: "321"}});
  expect(s.outbox[0]!.envelope).toMatchObject({customerId: other.customerId, orderId: other.orderId,
    reason: "target_ownership_mismatch", amountMinor: "100", currency: "USD", receiptId: null});
  const serialized = JSON.stringify(s.outbox[0]!.envelope);
  for (const value of [f.customerId, f.remoteCustomerId, a.reference, fact.captureId, f.revisionId, '"321"', '"EUR"']) {
    expect(serialized).not.toContain(value);
  }
});

test("V2: exact review and ordinary replays win independently; changed review content conflicts", async () => {
  const f = await fixture(), other = await fixture("payment", f.binding), a = await start(f), b = await start(other);
  const remoteSessionId = id();
  const expiry = await expires();
  expect(await transact(tx => saveCheckoutResponse(tx, a.claim, {remoteSessionId,
    redirectCiphertext: Buffer.from("synthetic"), redirectExpiresAt: expiry}))).toBe("stored");
  const good = await capture(other, b), conflicting = {...good, remoteSessionId};
  const local = await transact(tx => settleObservation(tx, b.claim, good, policy));
  const review = await transact(tx => settleObservation(tx, b.claim, conflicting, policy));
  await expect(transact(tx => settleObservation(tx, b.claim, {...conflicting, amountMinor: 101n}, policy)))
    .rejects.toMatchObject({code: "IDEMPOTENCY_CONFLICT"});
  await expect(transact(tx => settleObservation(tx, b.claim, {...good, amountMinor: 101n}, policy)))
    .rejects.toMatchObject({code: "IDEMPOTENCY_CONFLICT"});
  expect(await transact(tx => settleObservation(tx, b.claim, conflicting, {...policy, destination: "later"}))).toEqual(review);
  expect(await transact(tx => settleObservation(tx, b.claim, good, {...policy, destination: "later"}))).toEqual(local);
  const s = await counts(other);
  expect([s.cases.length, s.receipts.length, s.grants.length, s.outbox.length, s.events.length]).toEqual([1, 1, 1, 2, 2]);
});

test("V2: an earlier ordinary amount mismatch replays after its unbound object acquires an owner", async () => {
  const f = await fixture(), other = await fixture("payment", f.binding), a = await start(f), b = await start(other);
  const remoteIntentId = id(), mismatch = {...await capture(f, a), remoteIntentId, amountMinor: 101n};
  const review = await transact(tx => settleObservation(tx, a.claim, mismatch, policy));
  expect(review.disposition).toBe("quarantined");
  const good = {...await capture(other, b), remoteIntentId};
  expect(await transact(tx => settleObservation(tx, b.claim, good, policy))).toMatchObject({disposition: "fulfilled"});
  expect(await transact(tx => settleObservation(tx, a.claim, mismatch, policy))).toEqual(review);
  const s = await counts(f);
  expect([s.cases.length, s.events.length, s.outbox.length, s.receipts.length]).toEqual([1, 1, 1, 0]);
});

test("V3: settlement owns target, nested binding, date, money and routing across a customer lock wait", async () => {
  const f = await fixture(), other = await fixture(), a = await start(f), b = await start(other);
  const target = {...a.claim}, originalDate = await now();
  const fact = {...await capture(f, a), binding: {...f.binding}, amountMinor: 101n, capturedAt: new Date(originalDate)};
  const original = {...fact, binding: {...fact.binding}, capturedAt: new Date(originalDate)};
  const routing = {...policy};
  const blocker = await pool.connect();
  let pending: Promise<Awaited<ReturnType<typeof settleObservation>>> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query(`select id from ${schema}.customers where id=$1 for update`, [f.customerId]);
    const pid = (await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
    pending = transact(tx => settleObservation(tx, target, fact, routing));
    await waitFor(async () => Number((await h.client.query(
      "select count(*) from pg_stat_activity where $1=any(pg_blocking_pids(pid))", [pid])).rows[0].count) > 0);
    Object.assign(target, b.claim);
    Object.assign(fact.binding, other.binding);
    fact.amountMinor = 100n;
    fact.capturedAt.setTime(0);
    routing.assignee = "different-reviewer";
    routing.destination = "different-store";
  } finally { await blocker.query("rollback"); blocker.release(); }
  const result = await pending;
  expect(result).toMatchObject({disposition: "quarantined"});
  const s = await counts(f);
  expect([s.receipts.length, s.grants.length, s.cases.length, s.outbox.length]).toEqual([0, 0, 1, 1]);
  expect(s.cases[0]!.assigned_to).toBe(policy.assignee);
  expect(s.outbox[0]!.destination).toBe(policy.destination);
  expect(s.events[0]!.facts).toMatchObject({observed: {binding: f.binding, amountMinor: "101"},
    capture: {capturedAt: originalDate.toISOString()}});
  expect(s.payments.find(p => p.capture_id === original.captureId)?.captured_at).toEqual(originalDate);
  expect(await transact(tx => settleObservation(tx, a.claim, original, policy))).toEqual(result);
  expect((await counts(other)).events).toHaveLength(0);
});

test("V4: checkout claim owns its selected merchant, credential and scope across a lock wait", async () => {
  const f = await fixture(), other = await fixture(), request = {...f, binding: {...f.binding}};
  const blocker = await pool.connect();
  let pending: Promise<StartResult> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query(`select id from ${schema}.customers where id=$1 for update`, [f.customerId]);
    const pid = (await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
    pending = transact(tx => claimCheckout(tx, request));
    await waitFor(async () => Number((await h.client.query(
      "select count(*) from pg_stat_activity where $1=any(pg_blocking_pids(pid))", [pid])).rows[0].count) > 0);
    Object.assign(request.binding, other.binding);
    Object.assign(request, {customerId: other.customerId, orderId: other.orderId, sessionId: other.sessionId, credentialVersion: 2});
  } finally { await blocker.query("rollback"); blocker.release(); }
  const result = await pending;
  expect(result).toMatchObject({kind: "dispatch", accountId: f.binding.accountId, credentialVersion: 1,
    claim: {customerId: f.customerId, orderId: f.orderId, sessionId: f.sessionId}});
  expect((await counts(other)).payments).toHaveLength(0);
});

test("V4: remote item, claim, ciphertext and expiry use the original response snapshot", async () => {
  const f = await fixture(), other = await fixture("payment", f.binding), a = await start(f), b = await start(other);
  const owned = id(), free = id(), expiry = await expires();
  const init = {remoteSessionId: id(), remoteItemId: owned, redirectCiphertext: Buffer.from("synthetic-a"), redirectExpiresAt: expiry};
  expect(await transact(tx => saveCheckoutResponse(tx, a.claim, init))).toBe("stored");
  const claim = {...b.claim};
  const response = {remoteSessionId: id(), remoteItemId: free, redirectCiphertext: Buffer.from("synthetic-b"),
    redirectExpiresAt: new Date(expiry)};
  const originalBytes = Buffer.from(response.redirectCiphertext);
  const blocker = await pool.connect();
  let pending: Promise<"stored" | "evidence"> | undefined;
  try {
    await blocker.query("begin");
    const pid = (await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
    const key = JSON.stringify(["rqxp:remote", schema, f.projectId, f.environment, f.binding.accountId, "remote_item_id", free]);
    await blocker.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [key]);
    pending = transact(tx => saveCheckoutResponse(tx, claim, response));
    await waitFor(async () => Number((await h.client.query(
      "select count(*) from pg_stat_activity where $1=any(pg_blocking_pids(pid))", [pid])).rows[0].count) > 0);
    response.remoteItemId = owned;
    response.redirectCiphertext.fill(0);
    response.redirectExpiresAt.setTime(0);
    claim.owner = id();
    claim.generation = "0";
  } finally { await blocker.query("rollback"); blocker.release(); }
  expect(await pending).toBe("stored");
  const rows = await transact(tx => tx.db.selectFrom("provider_transactions").selectAll()
    .where("account_id", "=", f.binding.accountId).execute());
  expect(rows.filter(r => r.remote_item_id === owned).map(r => r.id)).toEqual([a.claim.attemptId]);
  expect(rows.find(r => r.id === b.claim.attemptId)).toMatchObject({remote_item_id: free,
    redirect_ciphertext: originalBytes, redirect_expires_at: expiry});
  const fact = {...await capture(other, b), remoteSessionId: response.remoteSessionId, remoteItemId: free};
  expect(await transact(tx => settleObservation(tx, b.claim, fact, policy))).toMatchObject({disposition: "fulfilled"});
  expect((await counts(other)).receipts).toHaveLength(1);
});

test("V4: a verified intent or item response waiting past its lease is evidence only", async () => {
  const f = await fixture(), a = await start(f);
  const remoteIntentId = id(), remoteItemId = id();
  const response = {remoteSessionId: id(), remoteIntentId, remoteItemId,
    redirectCiphertext: Buffer.from("synthetic"), redirectExpiresAt: await expires()};
  const blocker = await pool.connect();
  let pending: Promise<"stored" | "evidence"> | undefined;
  try {
    await blocker.query("begin");
    const pid = (await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
    const key = JSON.stringify(["rqxp:remote", schema, f.projectId, f.environment, f.binding.accountId, "remote_intent_id", remoteIntentId]);
    await blocker.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [key]);
    const lease = (await h.client.query<{lease_until: Date}>(
      `update ${schema}.provider_transactions set lease_until=clock_timestamp()+interval '2 seconds' where id=$1 returning lease_until`,
      [a.claim.attemptId])).rows[0]!.lease_until;
    pending = transact(tx => saveCheckoutResponse(tx, a.claim, response));
    await waitFor(async () => Number((await h.client.query(
      "select count(*) from pg_stat_activity where $1=any(pg_blocking_pids(pid))", [pid])).rows[0].count) > 0);
    await waitFor(async () => (await now()) >= lease);
  } finally { await blocker.query("rollback"); blocker.release(); }
  expect(await pending).toBe("evidence");
  const attempt = await transact(tx => tx.db.selectFrom("provider_transactions").selectAll()
    .where("id", "=", a.claim.attemptId).executeTakeFirstOrThrow());
  expect(attempt).toMatchObject({state: "sending", remote_session_id: null, remote_intent_id: null, remote_item_id: null,
    redirect_ciphertext: null});
  expect((await counts(f)).events[0]!.facts).toMatchObject({remoteIntentId, remoteItemId});
  expect(await transact(tx => claimCheckout(tx, f))).toMatchObject({kind: "pending", attemptId: a.claim.attemptId});
});
