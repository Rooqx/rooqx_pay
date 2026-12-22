import { resolveCustomer } from "../../../src/domain/customers";
import { committed } from "../../../src/orchestration/webhooks/inbox";
import { approveRevision, createOrder, openCheckout } from "../../../src/domain/checkout/orders";
import { claimCheckout } from "../../../src/domain/checkout/attempts";
import { Pool } from "pg";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createDatabaseClientFromConfig, type DatabaseClient } from "../../../src/infra/database/client";
import { parseConfig } from "../../../src/foundation/config";
import type { DatabaseSchema } from "../../../src/infra/database/schema";
import { generateUuidV7 as id } from "../../../src/infra/database/uuid";
import { startPostgres, type PostgresHarness } from "../postgres";
import { install, provision, roles, insert } from "../initial-schema-fixtures";
import { closeSuiteResources, trackPoolRemovals, type PoolRemovals } from "../pool-cleanup";

const schema = "repair_contention_test";
let h: PostgresHarness;
let pool: Pool;
let db: DatabaseClient<DatabaseSchema>;
let removals: PoolRemovals;
let projectId: string;
beforeEach(async () => {
  h = await startPostgres();
  await provision(h);
  await install(h, schema);
  projectId = (await h.client.query<{ id: string }>(`select id from ${schema}.projects`)).rows[0]!.id;
  pool = new Pool({ connectionString: h.databaseUrl, max: 16, options: `-c role=${roles.runtime}` });
  removals = trackPoolRemovals(pool);
  db = createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({ environment: "test", deployment: "local", database: pool, schema }));
});
afterEach(() => closeSuiteResources({ label: "webhook", database: db, pool, removals, harness: h }));

import { slice2Runtime } from "../../../src/interfaces/http/webhooks/runtime";
import { acquireLease, resourceKey, releaseLease, type RepairLease } from "../../../src/orchestration/reconciliation/leases";
import { dueCandidates, dueBacklog } from "../../../src/orchestration/reconciliation/due";
import type { ProviderAdapter } from "../../../src/infra/providers/contract";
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

// Each case uses a new database; no prior sweep, lease, receipt or hook can affect the result.
test.each([1,26,54])("F19/T11 repeated sweeps reach an eligible payment behind %i busy rows and recover after expiry",async count=>{
  const environment="test" as const;
  const older=[];
  for(let i=0;i<count;i++) older.push(await seed(environment));
  const eligible=await seed(environment);
  for(const row of older) await h.client.query(
    `UPDATE ${schema}.provider_transactions SET next_reconcile_at='2000-01-01T00:00:00Z' WHERE id=$1`,[row.d.claim.attemptId]);
  await h.client.query(`UPDATE ${schema}.provider_transactions SET next_reconcile_at='2000-01-02T00:00:00Z' WHERE id=$1`,[eligible.d.claim.attemptId]);
  const aged=count===54?older[0]:undefined;
  if(aged) {
    // Only this disposable fixture can age the immutable initial send time.
    const c=await h.connect();
    try {
      await c.query("begin");
      await c.query("SET LOCAL session_replication_role = replica");
      await c.query(`UPDATE ${schema}.provider_transactions SET sent_at=clock_timestamp()-interval '73 hours' WHERE id=$1`,[aged.d.claim.attemptId]);
      await c.query("commit");
    } finally {await h.close(c);}
  }

  const claims:RepairLease[]=[];
  for(const [i,row] of older.entries()) {
    // The original 1/26 controls use resource claims only; the larger backlog mixes
    // independent merchant cooldowns and busy resources (including an overdue review).
    const accountCooldown=count===54 && i%3===1;
    const key=accountCooldown?resourceKey(row.binding.accountId,"account",""):
      resourceKey(row.binding.accountId,"payment",row.d.claim.attemptId);
    const claim=await acquireLease(db,row.binding,key,60000);
    if(!claim) throw new Error("Expected independent fixture claim");
    claims.push(claim);
    if(accountCooldown) expect(await releaseLease(db,claim,undefined,60000)).toBe(true);
  }
  // A foreign environment may contain the identical key without blocking this scope.
  const foreign=await acquireLease(db,{...eligible.binding,environment:"live"},
    resourceKey(eligible.binding.accountId,"payment",eligible.d.claim.attemptId),60000);
  expect(foreign).not.toBeNull();

  const scope={projectId,environment};
  const due=()=>committed(db,tx=>dueBacklog(tx,scope,"money"));
  const ready=()=>committed(db,tx=>dueCandidates(tx,scope,"money",25,undefined,true));
  const rows=[...older,eligible];
  const reads:string[]=[];
  const captureIds=new Map(rows.map(row=>[row.d.claim.attemptId,id()]));
  const noop={work:async()=>({processed:0,healed:0,skipped:0,error:null}),backlog:async()=>({remaining:0,oldestAt:null})};
  const effects=async()=> (await h.client.query<{order_id:string;receipts:string;hooks:string}>(`
    SELECT p.order_id,count(DISTINCT p.id)::text AS receipts,count(h.id)::text AS hooks
    FROM ${schema}.purchase_receipts p LEFT JOIN ${schema}.hook_deliveries h ON h.receipt_id=p.id
    WHERE p.project_id=$1 AND p.environment=$2 GROUP BY p.order_id ORDER BY p.order_id`,[projectId,environment])).rows;
  const run=async()=>{
    // Each sweep uses a new runtime, proving progress does not depend on an in-memory cursor.
    const runtime=slice2Runtime(db,scope,{policy:{destination:"synthetic-store",assignee:"synthetic-review"},
      resolvePayment:async terms=>{
        const row=rows.find(r=>r.d.claim.attemptId===terms.target.attemptId);
        if(!row) throw new Error("Unexpected fixture identity");
        expect(terms.binding).toEqual(row.binding);
        const providerScope={provider:"paystack",merchantRef:row.binding.merchantRef,environment,apiVersion:"v1"} as const;
        const verifyPayment:ProviderAdapter["verifyPayment"]=async request=>{
          expect(request).toMatchObject({reference:row.d.reference,amount:{amountMinor:100n,currency:"USD"}});
          reads.push(row.d.claim.attemptId);
          const at=Date.now(),captureId=captureIds.get(row.d.claim.attemptId)!;
          return {observations:[{...providerScope,reference:row.d.reference,resource:"payment",source:"api_read",
            schemaVersion:1,observedAt:at,effectiveAt:at,ids:{charge:captureId,payment:captureId},
            outcome:"verified_success",reason:"confirmed",nextAction:"none",
            amount:{kind:"canonical_money",amountMinor:100n,currency:"USD"}}]};
        };
        return {scope:providerScope,verifyPayment,region:"NG",method:"card"};
      },destinations:new Map([["synthetic-store",async()=>{}]]),paused:()=>false,
      otherMoney:noop,subscriptions:noop,cleanup:noop,readNonPayment:async()=>({kind:"review"})});
    try {
      const report=await runtime.sweep({deadline:Date.now()+30000,requestMs:10000,reserveMs:1000});
      expect(report.acquired).toBe(true);
      expect(report.processed+report.skipped+report.deferred).toBeLessThanOrEqual(25);
      return report;
    } finally {await runtime.close();}
  };
  expect((await due()).remaining).toBe(count+1);
  expect(await ready()).toMatchObject([
    ...(aged?[{id:aged.d.claim.attemptId,provider_due:false}]:[]),
    {id:eligible.d.claim.attemptId,provider_due:true}]);
  const first=await run();
  expect(first.byClass.money.healed).toBe(1);
  expect(reads).toEqual([eligible.d.claim.attemptId]);
  expect(await effects()).toEqual([{order_id:eligible.d.claim.orderId,receipts:"1",hooks:"1"}]);
  expect((await due()).remaining).toBe(count);
  for(let i=0;i<2;i++) {
    const report=await run();
    expect(report.byClass.money).toMatchObject({processed:0,healed:0,skipped:0,deferred:1,error:"unavailable"});
    expect(report.remaining).toBeGreaterThanOrEqual(count);
    expect(report.error).toBe("partial_failure");
  }
  expect(reads).toEqual([eligible.d.claim.attemptId]);
  if(aged) {
    expect(await h.client.query(`SELECT id FROM ${schema}.audit_logs WHERE resource_ref=$1 AND action='payment.read.review'`,[aged.d.claim.attemptId]))
      .toMatchObject({rowCount:1});
    expect((await h.client.query(`SELECT next_reconcile_at FROM ${schema}.provider_transactions WHERE id=$1`,[aged.d.claim.attemptId])).rows[0]!.next_reconcile_at)
      .toEqual(new Date("2000-01-01T00:00:00Z"));
  }
  // Simulate the passage of both lease expiry and spacing in the database, not a wall-clock sleep.
  // No production lease is shortened: this is a disposable fixture simulating a crashed worker.
  await h.client.query(`UPDATE ${schema}.job_leases SET lease_until=clock_timestamp()-interval '5 seconds',
    started_at=clock_timestamp()-interval '5 seconds' WHERE id=ANY($1::uuid[])`,[claims.map(c=>c.id)]);
  for(let i=0;i<5 && (await due()).remaining;i++) await run();
  expect((await due()).remaining).toBe(0);
  expect(reads).toHaveLength(rows.length);
  expect(new Set(reads).size).toBe(rows.length);
  expect(await effects()).toEqual(rows.map(row=>({order_id:row.d.claim.orderId,receipts:"1",hooks:"1"}))
    .sort((a,b)=>a.order_id.localeCompare(b.order_id)));
  expect(await releaseLease(db,claims[0]!)).toBe(false);
  expect(await releaseLease(db,foreign!)).toBe(true);
  await run();
  expect(reads).toHaveLength(rows.length);
});

test("ready discovery respects both released admission gaps and their expiry",async()=>{
  const account=await seed("test"),resource=await seed("test"),eligible=await seed("test");
  for(const row of [account,resource,eligible]) await h.client.query(
    `UPDATE ${schema}.provider_transactions SET next_reconcile_at='2000-01-01T00:00:00Z' WHERE id=$1`,[row.d.claim.attemptId]);
  const a=await acquireLease(db,account.binding,resourceKey(account.binding.accountId,"account",""));
  const r=await acquireLease(db,resource.binding,resourceKey(resource.binding.accountId,"payment",resource.d.claim.attemptId));
  expect(await releaseLease(db,a!)).toBe(true);
  expect(await releaseLease(db,r!)).toBe(true);
  // Reset the admission timestamps together immediately before the snapshot.
  await h.client.query(`UPDATE ${schema}.job_leases SET started_at=clock_timestamp() WHERE id=ANY($1::uuid[])`,[[a!.id,r!.id]]);
  const ready=()=>committed(db,tx=>dueCandidates(tx,eligible.binding,"money",25,undefined,true));
  expect((await ready()).map(row=>row.id)).toEqual([eligible.d.claim.attemptId]);
  // After both database-time gaps have elapsed, both rows reappear.
  await h.client.query(`UPDATE ${schema}.job_leases SET started_at=clock_timestamp()-interval '4 seconds' WHERE id=ANY($1::uuid[])`,[[a!.id,r!.id]]);
  expect(new Set((await ready()).map(row=>row.id))).toEqual(new Set([account,resource,eligible].map(row=>row.d.claim.attemptId)));
});

import { checkoutCapabilityDigest } from "../../../src/orchestration/reconciliation/status";
import { randomBytes } from "node:crypto";

test("T26 four capability aliases and cron share a ten-second read, then terminal status never verifies",async()=>{
  const {binding,d}=await seed("test");
  const tokens=Array.from({length:4},()=>randomBytes(32).toString("base64url"));
  const scope={projectId,environment:"test" as const};
  for(const token of tokens) await insert(h.client,schema,"checkout_tokens",{id:id(),project_id:projectId,environment:"test",
    session_id:d.claim.sessionId,token_hash:checkoutCapabilityDigest(token),expires_at:new Date(Date.now()+120000)});
  await h.client.query(`UPDATE ${schema}.provider_transactions SET next_reconcile_at=NULL WHERE id=$1`,[d.claim.attemptId]);
  let entered!:()=>void,release!:()=>void,reads=0;
  const started=new Promise<void>(r=>{entered=r;});
  const barrier=new Promise<void>(r=>{release=r;});
  const providerScope={provider:"paystack",merchantRef:binding.merchantRef,environment:"test",apiVersion:"v1"} as const;
  const capture=id();
  const noop={work:async()=>({processed:0,healed:0,skipped:0,error:null}),backlog:async()=>({remaining:0,oldestAt:null})};
  const runtime=slice2Runtime(db,scope,{policy:{destination:"synthetic",assignee:"operator"},
    resolvePayment:async()=>({scope:providerScope,region:"NG",method:"card",verifyPayment:async request=>{
      expect(request.reference).toBe(d.reference);reads++;entered();await barrier;
      const at=Date.now();
      return {observations:[{...providerScope,reference:d.reference,resource:"payment",source:"api_read",schemaVersion:1,
        observedAt:at,effectiveAt:at,ids:{charge:capture,payment:capture},outcome:"verified_success",reason:"confirmed",nextAction:"none",
        amount:{kind:"canonical_money",amountMinor:100n,currency:"USD"}}]};
    }}),destinations:new Map(),paused:()=>false,otherMoney:noop,subscriptions:noop,cleanup:noop,
    readNonPayment:async()=>({kind:"review"})});
  const routes=runtime.recoveryRoutes({rateKey:Buffer.alloc(32,1),pullVerifyOnStatus:true,clientIp:()=>"192.0.2.2",
    cronSecret:"synthetic-cron",vercelSecret:"synthetic-vercel"});
  const status=(token:string)=>routes.status(new Request("https://example.invalid/status"),token);
  const first=status(tokens[0]!);
  try {
    await started;
    const losers=await Promise.all(tokens.slice(1).map(status));
    for(const response of losers) expect(await response.json()).toEqual({state:"pending",pollAfterMs:3000});
    await routes.cron(new Request("https://example.invalid/cron",{method:"POST",headers:{authorization:"Bearer synthetic-cron"}}));
    expect(reads).toBe(1);
    expect(await h.client.query(`SELECT id FROM ${schema}.purchase_receipts WHERE order_id=$1`,[d.claim.orderId])).toMatchObject({rowCount:0});
    // A real elapsed ten-second provider read, with a deterministic barrier for competing callers.
    await new Promise(resolve=>setTimeout(resolve,10000));
  } finally {release();}
  try {
    expect(await (await first).json()).toEqual({state:"completed",pollAfterMs:null});
    expect(await (await status(tokens[1]!)).json()).toEqual({state:"completed",pollAfterMs:null});
    expect(reads).toBe(1);
    expect(await h.client.query(`SELECT id FROM ${schema}.purchase_receipts WHERE order_id=$1`,[d.claim.orderId])).toMatchObject({rowCount:1});
    const unknown=await status(randomBytes(32).toString("base64url"));
    await h.client.query(`UPDATE ${schema}.checkout_tokens SET expires_at=clock_timestamp()-interval '1 second' WHERE token_hash=$1`,[checkoutCapabilityDigest(tokens[2]!)]);
    const expired=await status(tokens[2]!);
    expect([unknown.status,await unknown.text()]).toEqual([expired.status,await expired.text()]);
    for(let i=0;i<18;i++) expect((await status(tokens[1]!)).status).toBe(200);
    expect((await status(tokens[1]!)).status).toBe(429);
    expect(reads).toBe(1);
  } finally {await runtime.close();}
},30000);

import { RooqxError } from "../../../src/foundation/errors";

test("T11 local scheduler alone recovers a lost reply by original reference; unsupported stays assigned",async()=>{
  const recoverable=await seed("test"), unsupported=await seed("test");
  const scope={projectId,environment:"test" as const};
  const ids=[recoverable.d.claim.attemptId,unsupported.d.claim.attemptId];
  await h.client.query(`UPDATE ${schema}.provider_transactions SET next_reconcile_at=NULL WHERE id=ANY($1::uuid[])`,[ids]);
  let outage=true,reads=0;
  const noop={work:async()=>({processed:0,healed:0,skipped:0,error:null}),backlog:async()=>({remaining:0,oldestAt:null})};
  const capture=id();
  const runtime=slice2Runtime(db,scope,{policy:{destination:"synthetic",assignee:"review-operator"},
    resolvePayment:async terms=>{
      if(terms.target.attemptId===unsupported.d.claim.attemptId) throw new RooqxError("UNSUPPORTED_CAPABILITY");
      expect(terms.reference).toBe(recoverable.d.reference);
      const providerScope={provider:"paystack",environment:"test",merchantRef:recoverable.binding.merchantRef,apiVersion:"v1"} as const;
      return {scope:providerScope,region:"NG",method:"card",verifyPayment:async request=>{
        reads++;expect(request.reference).toBe(recoverable.d.reference);
        if(outage) throw new Error("synthetic outage");
        const at=Date.now();
        return {observations:[{...providerScope,resource:"payment",source:"api_read",schemaVersion:1,
          reference:recoverable.d.reference,observedAt:at,effectiveAt:at,ids:{charge:capture,payment:capture},
          outcome:"verified_success",reason:"confirmed",nextAction:"none",amount:{kind:"canonical_money",currency:"USD",amountMinor:100n}}]};
      }};
    },destinations:new Map([["synthetic",async()=>{}]]),paused:()=>false,otherMoney:noop,subscriptions:noop,cleanup:noop,
    readNonPayment:async()=>({kind:"review"})});
  try {
    expect((await runtime.recoveryHealth(60000)).healthy).toBe(false);
    expect((await runtime.reconcile()).partialFailures).toBeGreaterThan(0);
    expect((await runtime.recoveryHealth(60000)).lastSuccessAt).toBeNull();
    const state=await h.client.query(`SELECT state,next_reconcile_at FROM ${schema}.provider_transactions WHERE id=$1`,[recoverable.d.claim.attemptId]);
    expect(state.rows[0]).toMatchObject({state:"sending",next_reconcile_at:expect.any(Date)});
    expect(await h.client.query(`SELECT id FROM ${schema}.adjustment_cases WHERE project_id=$1 AND assigned_to='review-operator'`,[projectId])).toMatchObject({rowCount:1});
    outage=false;
    // Move the fixture to its next due checkpoint without waiting five real minutes.
    await h.client.query(`UPDATE ${schema}.provider_transactions SET next_reconcile_at=clock_timestamp() WHERE id=$1`,[recoverable.d.claim.attemptId]);
    await h.client.query(`UPDATE ${schema}.payments SET next_reconcile_at=clock_timestamp() WHERE attempt_id=$1`,[recoverable.d.claim.attemptId]);
    await h.client.query(`UPDATE ${schema}.job_leases SET started_at=clock_timestamp()-interval '4 seconds' WHERE project_id=$1`,[projectId]);
    expect((await runtime.reconcile()).healed).toBeGreaterThanOrEqual(1);
    await runtime.reconcile();
    expect(reads).toBe(2);
    expect(await h.client.query(`SELECT id FROM ${schema}.purchase_receipts WHERE order_id=$1`,[recoverable.d.claim.orderId])).toMatchObject({rowCount:1});
    expect(await h.client.query(`SELECT id FROM ${schema}.purchase_receipts WHERE order_id=$1`,[unsupported.d.claim.orderId])).toMatchObject({rowCount:0});
  } finally {await runtime.close();}
},30000);

import { createStatusReader } from "../../../src/orchestration/reconciliation/status";

test("status capability scope, disabled pull, revoked token and per-IP admission are enforced",async()=>{
  const {d}=await seed("test");
  const token=randomBytes(32).toString("base64url"),digest=checkoutCapabilityDigest(token)!;
  const scope={projectId,environment:"test" as const};
  await insert(h.client,schema,"checkout_tokens",{id:id(),project_id:projectId,environment:"test",session_id:d.claim.sessionId,
    token_hash:digest,expires_at:new Date(Date.now()+120000)});
  let reads=0;
  const options={rateKey:Buffer.alloc(32,2),pullVerifyOnStatus:false,observe:async()=>{reads++;}};
  const reader=createStatusReader(db,scope,options);
  const foreign=createStatusReader(db,{...scope,environment:"live"},options);
  const signal=new AbortController().signal;
  expect(await foreign(token,"192.0.2.3",signal)).toEqual({state:"denied"});
  expect(await reader(token,"192.0.2.3",signal)).toEqual({state:"pending",pollAfterMs:3000});
  expect(reads).toBe(0);
  await h.client.query(`UPDATE ${schema}.checkout_tokens SET revoked_at=clock_timestamp() WHERE token_hash=$1`,[digest]);
  expect(await reader(token,"192.0.2.3",signal)).toEqual({state:"denied"});
  for(let i=0;i<58;i++) expect(await reader("malformed","192.0.2.3",signal)).toEqual({state:"denied"});
  expect(await reader("malformed","192.0.2.3",signal)).toEqual({state:"limited"});
  expect(await reader("malformed","192.0.2.4",signal)).toEqual({state:"denied"});
},30000);

test("F19 unresolved dispute review remains scheduled and overdue notification is idempotent",async()=>{
  const {binding,d}=await seed("test");
  const scope={projectId,environment:"test" as const};
  const payment=await committed(db,tx=>tx.db.selectFrom("payments").select(["id","customer_id"])
    .where("attempt_id","=",d.claim.attemptId).executeTakeFirstOrThrow());
  const caseId=id(),deadline=new Date(Date.now()-60000);
  await insert(h.client,schema,"adjustment_cases",{id:caseId,project_id:projectId,environment:"test",account_id:binding.accountId,
    customer_id:payment.customer_id,payment_id:payment.id,kind:"dispute",case_ref:"synthetic-dispute",state:"review",assigned_to:"operator",
    amount_minor:"100",currency:"USD",deadline,next_reconcile_at:null});
  await h.client.query(`UPDATE ${schema}.provider_transactions SET next_reconcile_at=clock_timestamp()+interval '1 hour' WHERE id=$1`,[d.claim.attemptId]);
  await h.client.query(`UPDATE ${schema}.payments SET next_reconcile_at=clock_timestamp()+interval '1 hour' WHERE attempt_id=$1`,[d.claim.attemptId]);
  const noop={work:async()=>({processed:0,healed:0,skipped:0,error:null}),backlog:async()=>({remaining:0,oldestAt:null})};
  const runtime=slice2Runtime(db,scope,{policy:{destination:"synthetic",assignee:"operator"},
    resolvePayment:async()=>{throw new Error("Unexpected provider read");},destinations:new Map([["synthetic",async()=>{}]]),
    paused:()=>false,otherMoney:noop,subscriptions:noop,cleanup:noop,readNonPayment:async()=>({kind:"review"})});
  try {
    expect(await committed(db,tx=>dueCandidates(tx,scope,"money",25))).toContainEqual(expect.objectContaining({id:caseId,kind:"case"}));
    const result=await runtime.reconcile();
    expect(result.processed).toBeGreaterThanOrEqual(1);
    const row=await committed(db,tx=>tx.db.selectFrom("adjustment_cases").selectAll().where("id","=",caseId).executeTakeFirstOrThrow());
    expect(row).toMatchObject({state:"review",resolution:null,assigned_to:"operator",deadline,last_error_code:"verification_required"});
    expect(row.next_reconcile_at!.getTime()).toBeGreaterThan(Date.now());
    await runtime.reconcile();
    expect(await h.client.query(`SELECT id FROM ${schema}.audit_logs WHERE resource_ref=$1 AND action='case.review.overdue'`,[caseId])).toMatchObject({rowCount:1});
    expect((await runtime.recoveryHealth(60000)).healthy).toBe(true);
    expect(await h.client.query(`SELECT id FROM ${schema}.purchase_receipts WHERE order_id=$1`,[d.claim.orderId])).toMatchObject({rowCount:0});
  } finally {await runtime.close();}
},30000);
