import { resolveCustomer } from "../../../src/domain/customers";
import { committed } from "../../../src/orchestration/webhooks/inbox";
import { approveRevision, createOrder, openCheckout } from "../../../src/domain/checkout/orders";
import { claimCheckout } from "../../../src/domain/checkout/attempts";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createDatabaseClientFromConfig, type DatabaseClient } from "../../../src/infra/database/client";
import { parseConfig } from "../../../src/foundation/config";
import type { DatabaseSchema } from "../../../src/infra/database/schema";
import { generateUuidV7 as id } from "../../../src/infra/database/uuid";
import { startPostgres, type PostgresHarness } from "../postgres";
import { install, provision, roles, insert } from "../initial-schema-fixtures";
import { closeSuiteResources, trackPoolRemovals, type PoolRemovals } from "../pool-cleanup";

const schema = "coordinator_test";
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

import { slice2Runtime } from "../../../src/interfaces/http/webhooks/runtime";
import { acquireLease, resourceKey, releaseLease } from "../../../src/orchestration/reconciliation/leases";
import type { MerchantBinding } from "../../../src/infra/vault/eligibility";

async function seed(environment: "test"|"live", existing?: MerchantBinding) {
  const binding: MerchantBinding = existing ?? {projectId,environment,provider:"paystack",accountId:id(),merchantRef:id()};
  if (!existing) {
    await insert(h.client,schema,"merchant_provider_accounts",{id:binding.accountId,project_id:projectId,environment,provider:"paystack",merchant_ref:binding.merchantRef,verified_at:new Date()});
    await insert(h.client,schema,"credential_versions",{id:id(),project_id:projectId,environment,account_id:binding.accountId,purpose:"api",version:1,source:"environment",activated_at:new Date()});
  }
  const identity={externalId:id()};
  const customer=await committed(db,tx=>resolveCustomer(tx,binding,identity,{scope:binding,identity}));
  const orderId=await committed(db,tx=>createOrder(tx,customer,id()));
  const order={...customer,orderId};
  const revisionId=await committed(db,tx=>approveRevision(tx,order,{mode:"payment",amountMinor:100n,currency:"USD",terms:{features:["download"]}}));
  const sessionId=await committed(db,tx=>openCheckout(tx,order,revisionId,new Date(Date.now()+120_000)));
  const d=await committed(db,tx=>claimCheckout(tx,{...order,sessionId,binding,credentialVersion:1}));
  if(d.kind!=="dispatch") throw new Error("Expected dispatch");
  return {binding,d};
}

test.each([true,false])("Coordinator cooldown=%s protects progress and review across due rows", async blocked=>{
  const environment:"test"|"live"=blocked?"live":"test";
  const first=await seed(environment), second=await seed(environment);
  const peers=blocked?await Promise.all(Array.from({length:6},()=>seed(environment,first.binding))):[];
  // Only this disposable fixture can age immutable first-send timestamps.
  const fixtureClient=await h.connect();
  try {
    await fixtureClient.query("begin");
    await fixtureClient.query("SET LOCAL session_replication_role = replica");
    for(const row of [first,...peers]) {
      await fixtureClient.query(`UPDATE ${schema}.provider_transactions SET next_reconcile_at='2000-01-01',sent_at=clock_timestamp()-interval '73 hours' WHERE id=$1`,[row.d.claim.attemptId]);
    }
    await fixtureClient.query("commit");
  } finally {await h.close(fixtureClient);}
  await h.client.query(`UPDATE ${schema}.provider_transactions SET next_reconcile_at='2000-01-02' WHERE id=$1`,[second.d.claim.attemptId]);
  const future=blocked?new Date(Date.now()+3600000):undefined;
  if(future) {
    const peer=peers.at(-1)!;
    await h.client.query(`update ${schema}.provider_transactions set next_reconcile_at=$1 where id=$2`,[future,peer.d.claim.attemptId]);
    await h.client.query(`update ${schema}.payments set next_reconcile_at=$1 where attempt_id=$2`,[future,peer.d.claim.attemptId]);
  }
  if(blocked) {
    const account=await acquireLease(db,first.binding,resourceKey(first.binding.accountId,"account",""));
    expect(await releaseLease(db,account!,undefined,60000)).toBe(true);
  }
  const scope={provider:"paystack" as const,merchantRef:second.binding.merchantRef,environment,apiVersion:"v1"};
  const at=Date.now(),captureId=id();
  const read=vi.fn(async(request:unknown)=>{
    expect(request).toMatchObject({reference:second.d.reference,amount:{amountMinor:100n,currency:"USD"}});
    return {observations:[{...scope,reference:second.d.reference,resource:"payment" as const,source:"api_read" as const,
      schemaVersion:1 as const,observedAt:at,effectiveAt:at,ids:{charge:captureId,payment:captureId},
      outcome:"verified_success" as const,reason:"confirmed" as const,nextAction:"none" as const,
      amount:{kind:"canonical_money" as const,amountMinor:100n,currency:"USD" as const}}]};
  });
  const later={work:async()=>({processed:0,healed:0,skipped:0,error:null}),backlog:async()=>({remaining:0,oldestAt:null})};
  const runtime=slice2Runtime(db,second.binding,{policy:{destination:"synthetic-store",assignee:"synthetic-review"},
    resolvePayment:async terms=>{
      if(terms.target.attemptId!==second.d.claim.attemptId) throw new Error("Unrelated synthetic attempt");
      return {scope,verifyPayment:read,region:"NG",method:"card"};
    },destinations:new Map([["synthetic-store",async()=>{}]]),paused:()=>false,
    otherMoney:later,subscriptions:later,cleanup:later,readNonPayment:async()=>({kind:"review"})});
  try {
    const sweep=()=>runtime.sweep({deadline:Date.now()+30000,requestMs:10000,reserveMs:1000});
    const report=await sweep();
    for(const row of [first,...peers]) {
      const audit=await h.client.query(`SELECT id FROM ${schema}.audit_logs WHERE resource_ref=$1 AND action='payment.read.review'`,[row.d.claim.attemptId]);
      expect.soft(audit.rowCount).toBe(1);
    }
    expect.soft(read).toHaveBeenCalledTimes(1);
    if(blocked) {
      expect(report.byClass.money.skipped).toBeLessThanOrEqual(7);
      const peer=peers.at(-1)!;
      const saved=await h.client.query(`select next_reconcile_at from ${schema}.provider_transactions where id=$1`,[peer.d.claim.attemptId]);
      expect(saved.rows[0].next_reconcile_at).toEqual(future);
    }
    await sweep();
    const audit=await h.client.query(`SELECT id FROM ${schema}.audit_logs WHERE resource_ref=$1 AND action='payment.read.review'`,[first.d.claim.attemptId]);
    expect(audit.rowCount).toBe(1);
  } finally {await runtime.close();}
});

test("Actual Paystack 429 persists account cooldown and never performs an early retry",async()=>{
  const {paystack}=await import("../../../src/infra/providers/paystack");
  const {API_VERSION,endpoints}=await import("../../../src/infra/providers/paystack/manifest");
  const {createPaymentCoordinator}=await import("../../../src/orchestration/reconciliation/payment");
  const {binding,d}=await seed("test");
  const scope={provider:"paystack",environment:"test",merchantRef:binding.merchantRef,apiVersion:API_VERSION} as const;
  const capability={operation:"verifyPayment",region:"NG",method:"card",currency:"USD",minMinor:1n,maxMinor:1000n,apiVersion:API_VERSION,
    endpoints:[endpoints.verifyPayment!]} as const;
  const fetcher=vi.fn<typeof globalThis.fetch>(async()=>new Response(null,{status:429,headers:{"Retry-After":"7200"}}));
  vi.stubGlobal("fetch",fetcher);
  const coordinator=createPaymentCoordinator(db,{destination:"synthetic",assignee:"review"},async(_terms,budget)=>({
    ...paystack({scope,capabilities:[capability],resolveAccount:()=>({credential:{scope,readSecret:()=>"sk_test_synthetic"},
      integrationId:"42",verification:{method:"operator_attested_binding",evidenceRef:"synthetic",verifiedAtMs:Date.now()-1,credentialVersion:1},
      capabilities:[capability],startsEnabled:true}),operationContext:()=>({deadlineMs:budget.deadline,signal:budget.signal}),
      consumeDispatch:async()=>({decision:"denied"}),resolveSigning:()=>({scope,integrationId:"42",policy:{mode:"current"},keys:[]})}),region:"NG",method:"card"}));
  try {
    expect(await coordinator.observe(d.claim,{deadline:Date.now()+10000,reserveMs:1000})).toBe("rate_limited");
    expect(fetcher).toHaveBeenCalledTimes(1);
    const lease=await h.client.query(`select lease_until,lease_owner from ${schema}.job_leases where job_key=$1 and environment='test'`,[resourceKey(binding.accountId,"account","")]);
    expect(lease.rows[0].lease_owner).toBeNull();
    expect(lease.rows[0].lease_until.getTime()).toBeGreaterThan(Date.now()+7000000);
    expect(await coordinator.observe(d.claim,{deadline:Date.now()+10000,reserveMs:1000})).toBe("busy");
    expect(fetcher).toHaveBeenCalledTimes(1);
    const row=await h.client.query(`select state,next_reconcile_at from ${schema}.provider_transactions where id=$1`,[d.claim.attemptId]);
    expect(row.rows[0].state).toBe("sending");
    expect(row.rows[0].next_reconcile_at.getTime()).toBeGreaterThan(Date.now()+7000000);
  } finally {vi.unstubAllGlobals();}
});
