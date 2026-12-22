import { createHmac } from "node:crypto";
import { stripe } from "../../../src/infra/providers/stripe";
import * as inbox from "../../../src/orchestration/webhooks/inbox";
import { reserveRefund, claimRefund } from "../../../src/domain/refunds";
import { resolveCustomer, bindProviderCustomer } from "../../../src/domain/customers";
import { approveRevision, createOrder, openCheckout } from "../../../src/domain/checkout/orders";
import { claimCheckout } from "../../../src/domain/checkout/attempts";
import type { Observation } from "../../../src/infra/providers/contract";
import type { Reconciliation } from "../../../src/orchestration/webhooks/processor";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createDatabaseClientFromConfig, type DatabaseClient } from "../../../src/infra/database/client";
import { parseConfig } from "../../../src/foundation/config";
import type { DatabaseSchema } from "../../../src/infra/database/schema";
import { generateUuidV7 as id } from "../../../src/infra/database/uuid";
import { claimInbox, completeInbox, persistDelivery, committed, releaseUnsentInbox } from "../../../src/orchestration/webhooks/inbox";
import type { InboxEnvelope } from "../../../src/orchestration/webhooks/evidence";
import { processInbox } from "../../../src/orchestration/webhooks/processor";
import { webhookHandler } from "../../../src/interfaces/http/webhooks";
import { startPostgres, type PostgresHarness } from "../postgres";
import { install, provision, roles, insert } from "../initial-schema-fixtures";
import { closeSuiteResources, trackPoolRemovals, type PoolRemovals } from "../pool-cleanup";

const schema = "webhook_test";
let h: PostgresHarness;
let pool: Pool;
let db: DatabaseClient<DatabaseSchema>;
let removals: PoolRemovals;
let projectId: string;
beforeAll(async () => {
  h = await startPostgres();
  await provision(h);
  await install(h, schema);
  projectId = (await h.client.query<{ id: string }>(`select id from ${schema}.projects`)).rows[0]!.id;
  pool = new Pool({ connectionString: h.databaseUrl, max: 16, options: `-c role=${roles.runtime}` });
  removals = trackPoolRemovals(pool);
  db = createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({ environment: "test", deployment: "local", database: pool, schema }));
});
afterAll(() => closeSuiteResources({ label: "webhook", database: db, pool, removals, harness: h }));

async function fixture(provider: "stripe" | "paystack" | "flutterwave" = "stripe", environment: "test" | "live" = "test") {
  const binding = { projectId, environment, provider, accountId: id(), merchantRef: provider === "stripe" ? "acct_" + id().replaceAll("-", "") : id() };
  await insert(h.client, schema, "merchant_provider_accounts", { id: binding.accountId, project_id: projectId,
    environment, provider, merchant_ref: binding.merchantRef, verified_at: new Date() });
  const envelope: InboxEnvelope = { version: 1, provider, merchantRef: binding.merchantRef, apiVersion: provider === "stripe" ? "2025-03-31.basil" : "v1",
    eventId: provider === "stripe" ? id() : null, review: false, effectiveAt: 1, webhookVersion: "v1",
    hints: [{ provider, merchantRef: binding.merchantRef, environment, apiVersion: provider === "stripe" ? "2025-03-31.basil" : "v1", source: "verified_webhook",
      schemaVersion: 1, observedAt: 1, effectiveAt: 1, reference: id(), ids: { refund: id() }, resource: "refund" }] };
  const rows = () => committed(db, tx => tx.db.selectFrom("webhook_events").selectAll().where("account_id", "=", binding.accountId).execute());
  return { binding, envelope, rows };
}
const hash = (c: string) => c.repeat(64);

test("F16: real commit, lost acknowledgement, and competing identical delivery converge", async () => {
  const { binding, envelope, rows } = await fixture();
  await persistDelivery(db, binding, hash("a"), envelope);
  // Drop the acknowledgement; the next request must find the already committed row.
  await Promise.all(Array.from({ length: 10 }, () => persistDelivery(db, binding, hash("a"), envelope)));
  expect(await rows()).toHaveLength(1);
  expect((await rows())[0]!.state).toBe("pending");
});

test("F16: contradictory reuse is separately retained and stops the original claim", async () => {
  const { binding, envelope, rows } = await fixture("stripe", "live");
  await persistDelivery(db, binding, hash("a"), envelope);
  const claim = (await claimInbox(db, binding))!;
  await Promise.all([persistDelivery(db, binding, hash("b"), envelope), persistDelivery(db, binding, hash("b"), envelope)]);
  expect(await completeInbox(db, claim, async () => { throw new Error("stale applied"); })).toBe("stale");
  expect((await rows()).map(r => r.state)).toEqual(["review", "review"]);
});

test.each(["paystack", "flutterwave"] as const)("F16: %s missing delivery IDs preserve similar partial refunds", async provider => {
  const { binding, envelope, rows } = await fixture(provider);
  await persistDelivery(db, binding, hash("a"), envelope);
  await persistDelivery(db, binding, hash("a"), envelope);
  const other = structuredClone(envelope);
  other.hints[0]!.ids.refund = id();
  await persistDelivery(db, binding, hash("b"), other);
  expect(await rows()).toHaveLength(3);
});

test("T14: foreign account binding and wrong environment are rejected by storage", async () => {
  const { binding, envelope, rows } = await fixture();
  await expect(persistDelivery(db, { ...binding, accountId: id() }, hash("a"), envelope)).rejects.toThrow();
  await expect(persistDelivery(db, { ...binding, environment: "live" }, hash("a"), envelope)).rejects.toThrow();
  expect(await rows()).toHaveLength(0);
});

test("T16: expired claim is reclaimed and stale owner cannot complete", async () => {
  const { binding, envelope, rows } = await fixture("stripe", "live");
  await persistDelivery(db, binding, hash("a"), envelope);
  const old = (await claimInbox(db, binding))!;
  await h.client.query(`update ${schema}.webhook_events set lease_until = clock_timestamp() - interval '1 second' where id=$1`, [old.id]);
  const fresh = (await claimInbox(db, binding))!;
  expect(fresh.id).toBe(old.id);
  expect(BigInt(fresh.generation)).toBe(BigInt(old.generation) + 1n);
  expect(await completeInbox(db, old, async () => { throw new Error("stale applied"); })).toBe("stale");
  expect(await completeInbox(db, fresh, async () => "ignored")).toBe("ignored");
  expect((await rows())[0]!.ignore_reason).toBe("known_irrelevant");
});

test("T16: orphan with tied effective time retries without notification-derived rejection", async () => {
  const { binding, envelope, rows } = await fixture("stripe", "live");
  await persistDelivery(db, binding, hash("a"), envelope);
  await persistDelivery(db, binding, hash("b"), { ...envelope, eventId: id() });
  const counts = await processInbox(db, { scope: binding, limit: 2, deadline: Date.now() + 60_000,
    signal: new AbortController().signal, read: async () => ({ kind: "retry" }) });
  expect(counts.retry).toBe(2);
  expect((await rows()).every(r => r.state === "failed" && r.next_reconcile_at !== null)).toBe(true);
});

test("F16: actual closed database pool returns retryable HTTP response", async () => {
  const { binding, envelope, rows } = await fixture();
  const brokenPool = new Pool({ connectionString: h.databaseUrl });
  const broken = createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({ environment: "test", deployment: "local", database: brokenPool, schema }));
  await brokenPool.end();
  const handler = webhookHandler({ binding, adapter: { scope: { ...binding, apiVersion: envelope.apiVersion },
    parseAndVerifyWebhook: async () => ({ observations: envelope.hints.map(h => ({ ...h, webhookVersion: "v1", outcome: "pending", reason: "processing", nextAction: "verify" })) }) },
    admit: async () => true, persist: (b, d, e) => persistDelivery(broken, b, d, e) });
  try {
    expect((await handler(new Request("https://example.invalid", { method: "POST", body: "{}" }))).status).toBe(503);
    expect(await rows()).toHaveLength(0);
  } finally { await broken.close(); }
});

test.each(["stripe", "paystack", "flutterwave"] as const)("F16/T16 %s: tied reversed replay uses current read and issues one economic effect", async provider => {
  const { binding, envelope, rows } = await fixture(provider);
  const identity = { externalId: id() };
  const customer = await committed(db, tx => resolveCustomer(tx, binding, identity, { scope: binding, identity }));
  const remoteCustomerId = id();
  await committed(db, tx => bindProviderCustomer(tx, customer, binding, remoteCustomerId,
    { customer, binding, remoteId: remoteCustomerId }));
  await insert(h.client, schema, "credential_versions", { id: id(), project_id: projectId, environment: binding.environment,
    account_id: binding.accountId, purpose: "api", version: 1, source: "environment", activated_at: new Date() });
  const orderId = await committed(db, tx => createOrder(tx, customer, id()));
  const order = { ...customer, orderId };
  const revisionId = await committed(db, tx => approveRevision(tx, order, { mode: "payment", amountMinor: 100n, currency: "USD", terms: { features: ["download"] } }));
  const sessionId = await committed(db, tx => openCheckout(tx, order, revisionId, new Date(Date.now() + 120_000)));
  const session = { ...order, sessionId };
  const dispatch = await committed(db, tx => claimCheckout(tx, { ...session, binding, credentialVersion: 1,
    route: {method:"card",region:provider==="stripe"?"US":"NG",apiVersion:envelope.apiVersion} }));
  if (dispatch.kind !== "dispatch") throw new Error("Expected dispatch");
  const target = { ...session, attemptId: dispatch.claim.attemptId };
  const captureId = id();
  const effectiveAt = Date.now();
  const amount = { kind: "canonical_money", amountMinor: 100n, currency: "USD" } as const;
  const scope = { provider, merchantRef: binding.merchantRef, environment: binding.environment, apiVersion: envelope.apiVersion, reference: dispatch.reference };
  const hint = { ...scope, resource: "payment" as const, schemaVersion: 1 as const, source: "verified_webhook" as const,
    observedAt: effectiveAt, effectiveAt, ids: { charge: captureId } };
  await persistDelivery(db, binding, hash("a"), { ...envelope, hints: [hint] });
  await persistDelivery(db, binding, hash("b"), { ...envelope, eventId: provider === "stripe" ? id() : null, hints: [hint] });
  let reads = 0;
  const read = async (): Promise<Reconciliation> => {
    // Flutterwave adapter uses read time; the second observation must not quarantine a confirmed capture.
    const at = effectiveAt + (provider === "flutterwave" ? reads++ : 0);
    const proof: Observation = { ...hint, source: "api_read", effectiveAt: at, ids: { charge: captureId, payment: captureId, customer: remoteCustomerId },
      outcome: "verified_success", reason: "confirmed", nextAction: "none", amount };
    return { kind: "payment", target, proof, expected: { ...scope, resource: "payment", amount },
      policy: { destination: "synthetic-store", assignee: "synthetic-review" },
      fact: { kind: "capture", captureId, capturedAt: new Date(at), binding, customerId: customer.customerId, remoteCustomerId,
        reference: dispatch.reference, revisionId, mode: "payment", amountMinor: 100n, currency: "USD",
        factKey: id(), source: "lookup", correlationId: id(), generation: dispatch.claim.generation } };
  };
  const batch = { scope: binding, deadline: Date.now() + 60_000, signal: new AbortController().signal, limit: 2, read };
  if (provider === "stripe") {
    // The signed event arrives before the host has installed its local webhook binding.
    const secret = "whsec_synthetic";
    const adapter = stripe({ scope: { ...scope, provider: "stripe" }, capabilities: [],
      credential: { scope: { ...scope, provider: "stripe" }, readSecret: () => "sk_test_synthetic" },
      webhookVersion: scope.apiVersion, readWebhookSecret: () => secret, authorize: () => undefined,
      webhookExpectation: () => undefined });
    const body = JSON.stringify({ id: "evt_orphan", object: "event", created: Math.floor(effectiveAt / 1000),
      livemode: false, api_version: scope.apiVersion, type: "checkout.session.completed", data: { object: {
        id: "cs_test_synthetic", object: "checkout.session", created: Math.floor(effectiveAt / 1000), livemode: false,
        mode: "payment", currency: "usd", amount_total: 100, client_reference_id: dispatch.reference,
        metadata: { reference: dispatch.reference, operation_id: "op_payment" }, status: "complete", payment_status: "paid",
        payment_intent: null, subscription: null, invoice: null, customer: null, url: null } } });
    const t = Math.floor(Date.now() / 1000);
    const handler = webhookHandler({ binding, adapter, admit: async () => true, persist: (b, d, e) => persistDelivery(db, b, d, e) });
    const send = () => handler(new Request("https://example.invalid", { method: "POST", body,
      headers: { "Stripe-Signature": `t=${t},v1=${createHmac("sha256", secret).update(t + ".").update(body).digest("hex")}` } }));
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(200);
    const orphan = (await rows()).find(r => r.event_id === "evt_orphan")!;
    expect(orphan).toMatchObject({ state: "pending", resource_ref: dispatch.reference });
    expect((await rows()).filter(r => r.event_id === "evt_orphan")).toHaveLength(1);
    // Process the two earlier rows only after the orphan test; isolate the orphan by scheduling.
    await h.client.query(`update ${schema}.webhook_events set next_reconcile_at = clock_timestamp() + interval '1 hour' where account_id=$1 and id<>$2`, [binding.accountId, orphan.id]);
    expect((await processInbox(db, { ...batch, limit: 1, read: async () => ({ kind: "retry" }) })).retry).toBe(1);
    expect(await committed(db, tx => tx.db.selectFrom("purchase_receipts").selectAll().where("order_id", "=", orderId).execute())).toHaveLength(0);
    await h.client.query(`update ${schema}.webhook_events set next_reconcile_at = clock_timestamp() where id=$1`, [orphan.id]);
    expect((await processInbox(db, { ...batch, limit: 1, read })).processed).toBe(1);
    await h.client.query(`update ${schema}.webhook_events set next_reconcile_at = clock_timestamp() where account_id=$1 and id<>$2`, [binding.accountId, orphan.id]);
  }

  expect((await processInbox(db, batch)).processed).toBe(2);
  expect((await rows()).every(row => row.state === "processed")).toBe(true);
  const receipts = await committed(db, tx => tx.db.selectFrom("purchase_receipts").selectAll().where("order_id", "=", orderId).execute());
  expect(receipts).toHaveLength(1);
  const grants = await committed(db, tx => tx.db.selectFrom("entitlement_grants").selectAll().where("receipt_id", "=", receipts[0]!.id).execute());
  expect(grants).toHaveLength(1);
  await persistDelivery(db, binding, hash("c"), { ...envelope, eventId: provider === "stripe" ? id() : null, hints: [hint] });
  const success = await read();
  if (success.kind !== "payment") throw new Error("Expected payment");
  const negative: Reconciliation = { ...success, proof: { ...success.proof, outcome: "rejected", nextAction: "none", reason: "declined" },
    fact: { ...success.fact, kind: "failure" } };
  expect((await processInbox(db, { ...batch, limit: 1, read: async () => negative })).processed).toBe(1);
  const payment = await committed(db, tx => tx.db.selectFrom("payments").selectAll().where("order_id", "=", orderId).execute());
  expect(payment).toHaveLength(1);
  expect(payment[0]!.status).toBe("succeeded");
  await persistDelivery(db, binding, hash("d"), { ...envelope, eventId: provider === "stripe" ? id() : null, hints: [hint] });
  expect((await processInbox(db, { ...batch, limit: 1, read: async () => ({ ...success,
    proof: { ...success.proof, amount: { ...amount, amountMinor: 101n } } }) })).review).toBe(1);
  expect(await committed(db, tx => tx.db.selectFrom("purchase_receipts").selectAll().where("order_id", "=", orderId).execute())).toHaveLength(1);

  // Both refunds have the same amount and original charge. Their individual identity,
  // not the capture ID or timestamp, determines which reservation can be confirmed.
  const refundTarget = { ...customer, paymentId: payment[0]!.id };
  const refundAmount = { ...amount, amountMinor: 20n };
  const reserve = () => committed(db, tx => reserveRefund(tx, {
    ...refundTarget, businessKey: id(), currency: "USD", amountMinor: 20n, actorRef: "synthetic", destination: "synthetic-store"
  }));
  const makeAction = async (refund: Awaited<ReturnType<typeof reserve>>) => {
    const lease = await committed(db, tx => claimRefund(tx, refundTarget, refund.id));
    if (!lease.lease) throw new Error("Expected original refund send claim");
    const refundId = id();
    const refundScope = { ...scope, reference: refund.provider_ref };
    const refundHint = { ...hint, ...refundScope, resource: "refund" as const, ids: { refund: refundId, charge: captureId } };
    const proof: Observation = { ...refundHint, source: "api_read", outcome: "verified_success", reason: "confirmed", nextAction: "none", amount: refundAmount };
    const action: Reconciliation = { kind: "refund", target: refundTarget, refundId: refund.id, proof,
      expected: { ...refundScope, resource: "refund", amount: refundAmount, ids: refundHint.ids },
      fact: { ...lease.lease, factKey: id(), outcome: "succeeded", accountId: binding.accountId, captureId,
        reference: refund.provider_ref, amountMinor: 20n, currency: "USD", remoteId: refundId, actorRef: "synthetic" } };
    return { action, refundHint };
  };
  const first = await makeAction(await reserve());
  const confirm = async (item: Awaited<ReturnType<typeof makeAction>>) => {
    await persistDelivery(db, binding, hash("f"), { ...envelope, eventId: provider === "stripe" ? id() : null, hints: [item.refundHint] });
    expect((await processInbox(db, { ...batch, limit: 1, read: async () => item.action })).processed).toBe(1);
  };
  if (provider === "flutterwave") {
    // V3 intentionally allows only one unresolved automatic refund.
    await expect(reserve()).rejects.toThrow();
    await confirm(first);
  }
  const second = await makeAction(await reserve());
  const actions = [first, second];
  await persistDelivery(db, binding, hash("e"), { ...envelope, eventId: provider === "stripe" ? id() : null, hints: [actions[0]!.refundHint] });
  expect((await processInbox(db, { ...batch, limit: 1, read: async () => actions[1]!.action })).review).toBe(1);
  const reservationRows = () => committed(db, tx => tx.db.selectFrom("refunds").selectAll().where("payment_id", "=", refundTarget.paymentId).execute());
  expect((await reservationRows()).filter(r => r.status === "sending")).toHaveLength(provider === "flutterwave" ? 1 : 2);
  await confirm(second);
  if (provider !== "flutterwave") await confirm(first);
  expect((await reservationRows()).map(r => r.status)).toEqual(["succeeded", "succeeded"]);
});

test("F16: independent worker skips a locked inbox row and completion rolls back on interruption", async () => {
  const { binding, envelope, rows } = await fixture();
  await persistDelivery(db, binding, hash("a"), envelope);
  await persistDelivery(db, binding, hash("b"), { ...envelope, eventId: id() });
  const first = (await rows())[0]!;
  const blocker = await h.connect();
  try {
    await blocker.query("begin");
    await blocker.query(`select id from ${schema}.webhook_events where id=$1 for update`, [first.id]);
    const claim = (await claimInbox(db, binding))!;
    expect(claim.id).not.toBe(first.id);
    await expect(completeInbox(db, claim, async tx => {
      await tx.db.updateTable("webhook_events").set({ ignore_reason: "interrupted" }).where("id", "=", claim.id).execute();
      throw new Error("synthetic transaction interruption");
    })).rejects.toThrow();
    expect((await rows()).find(r => r.id === claim.id)).toMatchObject({ state: "claimed", ignore_reason: null });
  } finally {
    await blocker.query("rollback");
    await h.close(blocker);
  }
});

import { runRepair, type RepairProcessors, type RepairProcessor } from "../../../src/orchestration/reconciliation/runner";
const zero = { processed: 0, skipped: 0, healed: 0, error: null };
function processors(work: RepairProcessor["work"], pending: () => Promise<boolean>): RepairProcessors {
  const idle: RepairProcessor = { work: async () => zero, backlog: async () => ({ remaining: 0, oldestAt: null }) };
  return { inbox: { work, backlog: async () => ({ remaining: await pending() ? 1 : 0, oldestAt: null }) },
    money: idle, subscriptions: idle, hooks: idle, cleanup: idle };
}

test.each([10000, 20000])("Independent actual inbox with %i ms repair budget", async requestMs => {
  const { binding, envelope, rows } = await fixture();
  await persistDelivery(db, binding, hash("c"), envelope);
  let reads = 0;
  const p = processors(async ({ limit, deadline, signal }) => {
    const c = await processInbox(db, { scope: binding, limit, deadline, signal, read: async input => {
      reads++;
      expect(input.deadline).toBeLessThanOrEqual(deadline - 1000);
      expect(input.deadline - Date.now()).toBeLessThanOrEqual(15000);
      return { kind: "retry" };
    } });
    return { ...zero, processed: c.claimed, skipped: c.deferred, error: c.error };
  }, async () => (await rows())[0]?.state === "pending");
  const r = await runRepair(db, { projectId, environment: "test" }, p, { deadline: Date.now() + 30000, requestMs, reserveMs: 2000 });
  expect(reads).toBe(1);
  expect(r.error).toBeNull();
  expect(r.remaining).toBe(0);
});

test("Independent insufficient budget reports deferral without consuming due work", async () => {
  const { binding, envelope, rows } = await fixture();
  await persistDelivery(db, binding, hash("a"), envelope);
  const before = (await rows())[0]!;
  const result = await processInbox(db, { scope: binding, limit: 1, deadline: Date.now() + 500,
    signal: new AbortController().signal, read: async () => { throw new Error("must not read"); } });
  expect(result).toMatchObject({ claimed: 0, deferred: 1, error: "deadline" });
  expect((await rows())[0]).toEqual(before);
});

test("Independent cancellation discards late read and keeps financial work retryable", async () => {
  const { binding, envelope, rows } = await fixture();
  await persistDelivery(db, binding, hash("a"), envelope);
  const controller = new AbortController();
  let resolve!: (result: Reconciliation) => void;
  let started!: () => void;
  const reading = new Promise<void>(r => { started = r; });
  const pending = processInbox(db, { scope: binding, limit: 1, deadline: Date.now() + 10000,
    signal: controller.signal, read: async () => { started(); return new Promise<Reconciliation>(r => { resolve = r; }); } });
  await Promise.race([reading, pending.then(() => { throw new Error("read was not admitted"); })]);
  controller.abort();
  resolve({ kind: "ignored" });
  const result = await pending;
  expect(result).toMatchObject({ errors: 1, error: "deadline" });
  expect((await rows())[0]!.state).not.toBe("ignored");
});

test("Independent post-claim deferral restores the due schedule and fences the old owner", async () => {
  const { binding, envelope, rows } = await fixture();
  await persistDelivery(db, binding, hash("a"), envelope);
  const before = (await rows())[0]!;
  const controller = new AbortController();
  const original = inbox.claimInbox;
  const spy = vi.spyOn(inbox, "claimInbox").mockImplementation(async (...args) => {
    const claim = await original(...args);
    controller.abort();
    return claim;
  });
  const read = vi.fn(async (): Promise<Reconciliation> => ({ kind: "retry" }));
  try {
    expect(await processInbox(db, { scope: binding, limit: 1, deadline: Date.now() + 10000, signal: controller.signal, read }))
      .toMatchObject({ claimed: 0, deferred: 1, error: "deadline" });
    expect(read).not.toHaveBeenCalled();
  } finally { spy.mockRestore(); }
  expect((await rows())[0]).toMatchObject({ state: before.state, attempts: before.attempts,
    last_admitted_at: before.last_admitted_at, next_reconcile_at: before.next_reconcile_at, lease_owner: null });
  const old = (await claimInbox(db, binding))!;
  await h.client.query(`update ${schema}.webhook_events set lease_until = clock_timestamp() - interval '1 second' where id=$1`, [old.id]);
  const fresh = (await claimInbox(db, binding))!;
  expect(await releaseUnsentInbox(db, old)).toBe(false);
  expect(await releaseUnsentInbox(db, fresh)).toBe(true);
  expect((await rows())[0]).toMatchObject({ state: "failed", attempts: old.attempts, lease_owner: null });
});

test("Independent deadline at completion rolls back the coordinator transaction", async () => {
  const { binding, envelope, rows } = await fixture();
  await persistDelivery(db, binding, hash("a"), envelope);
  const claim = (await claimInbox(db, binding))!;
  let active = true;
  await expect(completeInbox(db, claim, async tx => {
    await tx.db.updateTable("webhook_events").set({ ignore_reason: "late" }).where("id", "=", claim.id).execute();
    active = false;
    return "ignored";
  }, () => active)).rejects.toThrow();
  expect((await rows())[0]).toMatchObject({ state: "claimed", ignore_reason: null });
});

test("Independent only explicit unsupported evidence persists in review and never starts a read", async () => {
  const { binding, envelope, rows } = await fixture();
  const empty = { ...envelope, hints: [], review: true };
  await expect(persistDelivery(db, binding, hash("a"), empty)).rejects.toThrow();
  expect(await rows()).toHaveLength(0);
  await persistDelivery(db, binding, hash("a"), { ...empty, classification: "unsupported" });
  expect((await rows())[0]).toMatchObject({ state: "review", kind: "unknown", resource_ref: null,
    last_error_code: "unsupported_event", next_reconcile_at: null });
  const read = vi.fn(async (): Promise<Reconciliation> => ({ kind: "retry" }));
  expect(await processInbox(db, { scope: binding, limit: 1, deadline: Date.now() + 10000,
    signal: new AbortController().signal, read })).toMatchObject({ claimed: 0, deferred: 0, error: null });
  expect(read).not.toHaveBeenCalled();
});

test.each(["stripe", "paystack", "flutterwave"] as const)("T10/T11 %s: trusted read discovers a capture without notification and replays through inbox", async provider => {
  const { createPaymentCoordinator } = await import("../../../src/orchestration/reconciliation/payment");
  const { binding, envelope } = await fixture(provider);
  const identity = { externalId: id() };
  const customer = await committed(db, tx => resolveCustomer(tx, binding, identity, { scope: binding, identity }));
  const remoteCustomerId = id();
  await committed(db, tx => bindProviderCustomer(tx, customer, binding, remoteCustomerId,
    { customer, binding, remoteId: remoteCustomerId }));
  await insert(h.client, schema, "credential_versions", { id: id(), project_id: projectId, environment: binding.environment,
    account_id: binding.accountId, purpose: "api", version: 1, source: "environment", activated_at: new Date() });
  const orderId = await committed(db, tx => createOrder(tx, customer, id()));
  const order = { ...customer, orderId };
  const revisionId = await committed(db, tx => approveRevision(tx, order, { mode: "payment", amountMinor: 100n, currency: "USD", terms: { features: ["download"] } }));
  const sessionId = await committed(db, tx => openCheckout(tx, order, revisionId, new Date(Date.now() + 120_000)));
  const dispatch = await committed(db, tx => claimCheckout(tx, { ...order, sessionId, binding, credentialVersion: 1 }));
  if (dispatch.kind !== "dispatch") throw new Error("expected dispatch");
  const target = { ...order, sessionId, attemptId: dispatch.claim.attemptId };
  const scope = { provider, merchantRef: binding.merchantRef, environment: binding.environment, apiVersion: envelope.apiVersion };
  const capture = id(), at = Date.now();
  const hint = { ...scope, reference: dispatch.reference, resource: "payment" as const, schemaVersion: 1 as const,
    source: "verified_webhook" as const, observedAt: at, effectiveAt: at,
    ids: { charge: capture, ...(provider === "stripe" ? { session: "cs_test_synthetic" } : {}) } };
  let enter!:()=>void, release!:()=>void;
  const entered=new Promise<void>(resolve=>{enter=resolve;});
  const blocked=new Promise<void>(resolve=>{release=resolve;});
  let first=true;
  const read = vi.fn(async (request: unknown) => {
    expect(request).toMatchObject({reference:dispatch.reference,amount:{amountMinor:100n,currency:"USD"},provider});
    if(first){first=false;enter();await blocked;}
    return ({ observations: [{ ...hint, source: "api_read" as const,
    outcome: "verified_success" as const, reason: "confirmed" as const, nextAction: "none" as const,
    amount: {kind: "canonical_money" as const, amountMinor: 100n, currency: "USD" as const},
    ids: { ...hint.ids, customer: remoteCustomerId, payment: capture } }] }); });
  const coordinator = createPaymentCoordinator(db, { destination: "synthetic-store", assignee: "synthetic-review" },
    async terms => {
      expect(terms.binding).toEqual(binding);
      expect(terms.target).toEqual(target);
      expect(terms.remoteCustomerId).toBe(remoteCustomerId);
      return { scope, region: "NG", method: "card", verifyPayment: read };
    });
  // Stripe has no reference endpoint; a persisted session ID enables the missed-event path.
  if (provider === "stripe") await h.client.query(`update ${schema}.provider_transactions set remote_session_id=$1 where id=$2`, ["cs_test_synthetic", target.attemptId]);
  const budget = { deadline: Date.now() + 15_000, reserveMs: 1000 };
  const pull=coordinator.observe(target,budget);
  await entered;
  await persistDelivery(db, binding, hash("a"), { ...envelope, hints: [hint] });
  const batch=()=>({scope:binding,limit:1,deadline:Date.now()+15_000,signal:new AbortController().signal,
    read:coordinator.readInbox,coordinate:coordinator.coordinate()});
  try {
    expect(await coordinator.observe(target,budget)).toBe("busy");
    expect((await processInbox(db,batch())).deferred).toBe(1);
    expect(read).toHaveBeenCalledTimes(1);
  } finally {release();}
  expect(await pull).toBe("applied");
  // Advance only the persisted admission clock (not the worker's clock) for a deterministic retry.
  await h.client.query(`update ${schema}.job_leases set started_at=clock_timestamp()-interval '5 seconds' where project_id=$1 and environment=$2`, [binding.projectId,binding.environment]);
  expect((await processInbox(db,batch())).processed).toBe(1);
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.calls[0]).toHaveLength(1);
  const counts = await committed(db, async tx => ({
    receipts: await tx.db.selectFrom("purchase_receipts").selectAll().where("order_id", "=", orderId).execute(),
    events: await tx.db.selectFrom("hook_deliveries").selectAll().where("receipt_id", "is not", null).execute()
  }));
  expect(counts.receipts).toHaveLength(1);
  expect(counts.events.filter(e => e.receipt_id === counts.receipts[0]!.id)).toHaveLength(1);
});

test("T11 runtime sweep discovers a missed Paystack notification by the stored reference", async () => {
  const { slice2Runtime } = await import("../../../src/interfaces/http/webhooks/runtime");
  const { binding, envelope } = await fixture("paystack", "live");
  const identity={externalId:id()};
  const customer=await committed(db,tx=>resolveCustomer(tx,binding,identity,{scope:binding,identity}));
  await insert(h.client,schema,"credential_versions",{id:id(),project_id:projectId,environment:"live",account_id:binding.accountId,
    purpose:"api",version:1,source:"environment",activated_at:new Date()});
  const orderId=await committed(db,tx=>createOrder(tx,customer,id()));
  const order={...customer,orderId};
  const revisionId=await committed(db,tx=>approveRevision(tx,order,{mode:"payment",amountMinor:100n,currency:"USD",terms:{features:["download"]}}));
  const sessionId=await committed(db,tx=>openCheckout(tx,order,revisionId,new Date(Date.now()+120_000)));
  const d=await committed(db,tx=>claimCheckout(tx,{...order,sessionId,binding,credentialVersion:1}));
  if(d.kind!=="dispatch") throw new Error("Expected dispatch");
  await h.client.query(`update ${schema}.provider_transactions set next_reconcile_at='2000-01-01' where id=$1`,[d.claim.attemptId]);
  const scope={provider:"paystack" as const,merchantRef:binding.merchantRef,environment:"live" as const,apiVersion:envelope.apiVersion};
  const captureId=id(),seen=new Set<string>(),at=Date.now();
  const read=vi.fn(async(request:unknown)=>{
    expect(request).toMatchObject({reference:d.reference,amount:{amountMinor:100n,currency:"USD"}});
    return {observations:[{...scope,reference:d.reference,resource:"payment" as const,source:"api_read" as const,
      schemaVersion:1 as const,observedAt:at,effectiveAt:at,ids:{charge:captureId,payment:captureId},
      outcome:"verified_success" as const,reason:"confirmed" as const,nextAction:"none" as const,
      amount:{kind:"canonical_money" as const,amountMinor:100n,currency:"USD" as const}}]};
  });
  const later={work:async()=>({processed:0,healed:0,skipped:0,error:null}),backlog:async()=>({remaining:0,oldestAt:null})};
  const runtime=slice2Runtime(db,binding,{policy:{destination:"synthetic-store",assignee:"synthetic-review"},
    resolvePayment:async terms=>{
      if(terms.target.attemptId!==d.claim.attemptId) throw new Error("Unrelated synthetic attempt");
      return {scope,verifyPayment:read,region:"NG",method:"card"};
    },destinations:new Map([["synthetic-store",async delivery=>{seen.add(delivery.deliveryKey);}]]),paused:()=>false,
    otherMoney:later,subscriptions:later,cleanup:later,readNonPayment:async()=>({kind:"review"})});
  try {
    const report=await runtime.sweep({deadline:Date.now()+30_000,requestMs:10_000,reserveMs:1000});
    expect(report.byClass.money.healed).toBeGreaterThanOrEqual(1);
    expect(read).toHaveBeenCalledTimes(1);
    const receipt=await committed(db,tx=>tx.db.selectFrom("purchase_receipts").select("id").where("order_id","=",orderId).executeTakeFirstOrThrow());
    const delivery=await committed(db,tx=>tx.db.selectFrom("hook_deliveries").select("delivery_key").where("receipt_id","=",receipt.id).executeTakeFirstOrThrow());
    expect(seen.has(delivery.delivery_key)).toBe(true);
  } finally {await runtime.close();}
});

test("Paystack first checkout dispatch approval is bound to exact local revision and survives a new consumer", async () => {
  const {approvePaystackDispatch,paystackDispatchConsumer}=await import("../../../src/orchestration/idempotency/paystack-dispatch");
  const {binding}=await fixture("paystack");
  const identity={externalId:id()};
  const customer=await committed(db,tx=>resolveCustomer(tx,binding,identity,{scope:binding,identity}));
  await insert(h.client,schema,"credential_versions",{id:id(),project_id:projectId,environment:"test",account_id:binding.accountId,
    purpose:"api",version:1,source:"environment",activated_at:new Date()});
  const orderId=await committed(db,tx=>createOrder(tx,customer,id()));
  const order={...customer,orderId};
  const revisionId=await committed(db,tx=>approveRevision(tx,order,{mode:"payment",amountMinor:5000n,currency:"NGN",terms:{features:["download"]}}));
  const sessionId=await committed(db,tx=>openCheckout(tx,order,revisionId,new Date(Date.now()+120_000)));
  const d=await committed(db,tx=>claimCheckout(tx,{...order,sessionId,binding,credentialVersion:1}));
  if(d.kind!=="dispatch") throw new Error("expected dispatch");
  const budget={integrationId:"42",credentialVersion:1,deadlineMs:Date.now()+10_000};
  const request={provider:"paystack",merchantRef:binding.merchantRef,environment:"test",apiVersion:"2026-12-20",
    operation:"initializeCheckout",reference:d.reference,region:"NG",method:"card",operationId:d.claim.attemptId,
    amount:{kind:"canonical_money",amountMinor:5000n,currency:"NGN"},requestDigest:"a".repeat(64)} as const;
  await expect(committed(db,tx=>approvePaystackDispatch(tx,binding,{...request,amount:{...request.amount,amountMinor:5001n}},budget,d.claim))).rejects.toThrow();
  // Hold the operation row explicitly while approval and two consumers compete.
  const blocker=await pool.connect();
  let approvals:Promise<unknown>, consumers:Promise<Awaited<ReturnType<ReturnType<typeof paystackDispatchConsumer>>>[]>;
  try {
    await blocker.query("begin");
    await blocker.query(`select id from ${schema}.provider_transactions where id=$1 for update`,[d.claim.attemptId]);
    approvals=committed(db,tx=>approvePaystackDispatch(tx,binding,request,budget,d.claim));
    const pid=(await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
    const limit=Date.now()+5000;
    while(!(await h.client.query("select 1 from pg_stat_activity where $1=any(pg_blocking_pids(pid))",[pid])).rowCount) {
      if(Date.now()>limit) throw new Error("Approval lock barrier timed out");
      await new Promise<void>(resolve=>setImmediate(resolve));
    }
    consumers=Promise.all([1,2].map(()=>paystackDispatchConsumer(db,binding)(request,budget)));
  } finally {await blocker.query("rollback");blocker.release();}
  await approvals!;
  expect((await consumers!).map(r=>r.decision).sort()).toEqual(["dispatch","recover"]);
  expect(await paystackDispatchConsumer(db,binding)(request,budget)).toEqual({decision:"recover",requestDigest:request.requestDigest});
});
