import { expect, test } from "vitest";
import { Pool } from "pg";
import { startPostgres } from "./postgres";
import { createDatabaseClientFromConfig } from "../../src/infra/database/client";
import { install, provision, roles, financialGraph, insertGraph } from "./owner-integration-fixtures";
import { parseConfig } from "../../src/foundation/config";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { slice2Runtime } from "../../src/interfaces/http/webhooks/runtime";

test("normal host sweep runs local subscription cancellation without a supplied processor", async()=>{
  const h=await startPostgres();
  const schema="slice3_runtime";
  let pool:Pool|undefined;
  try {
    await provision(h);await install(h,schema);
    const projectId=(await h.client.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
    const g=financialGraph(projectId);await insertGraph(h.client,schema,g);
    await h.client.query(`UPDATE ${schema}.subscriptions SET cancel_at=now()-interval '1 second', paid_from=now()-interval '2 days',paid_through=now()-interval '1 second' WHERE id=$1`,[g.subscription]);
    pool=new Pool({connectionString:h.databaseUrl,max:4,options:`-c role=${roles.runtime}`});
    const db=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",schema,database:pool}));
    const cleanup={work:async()=>({processed:0,healed:0,skipped:0,error:null}),backlog:async()=>({remaining:0,oldestAt:null})};
    const runtime=slice2Runtime(db,{projectId,environment:"test"},{policy:{destination:"synthetic",assignee:"review"},
      resolvePayment:async()=>{throw Error("unexpected transport");},destinations:new Map(),paused:()=>false,cleanup});
    try {
      const report=await runtime.sweep({deadline:Date.now()+10000,requestMs:2000,reserveMs:1000});
      expect(report.byClass.subscriptions.healed).toBe(1);
      expect((await h.client.query(`SELECT state FROM ${schema}.subscriptions WHERE id=$1`,[g.subscription])).rows[0]!.state).toBe("canceled");
    } finally {await runtime.close();await db.close();}
  } finally {await pool?.end();await h.stop();}
});

test("qualified subscription read pins original account and persists retry pressure without financial effects", async()=>{
  const h=await startPostgres(),schema="slice3_qualified";
  let pool:Pool|undefined;
  try {
    await provision(h);await install(h,schema);
    const projectId=(await h.client.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
    const g=financialGraph(projectId);await insertGraph(h.client,schema,g);
    await h.client.query(`UPDATE ${schema}.merchant_provider_accounts SET verified_at=now() WHERE id=$1`,[g.account]);
    await h.client.query(`UPDATE ${schema}.credential_versions SET activated_at=now()-interval '1 second' WHERE account_id=$1`,[g.account]);
    await h.client.query(`UPDATE ${schema}.subscriptions SET remote_id='synthetic-subscription',state='incomplete',next_reconcile_at=now()-interval '1 second' WHERE id=$1`,[g.subscription]);
    // Isolate the subscription admission: payment/refund work on this same account
    // would legitimately take the shared account slot earlier in the rotation.
    await h.client.query(`UPDATE ${schema}.payments SET next_reconcile_at=now()+interval '1 day' WHERE id=$1`,[g.payment]);
    await h.client.query(`UPDATE ${schema}.refunds SET next_reconcile_at=now()+interval '1 day' WHERE id=$1`,[g.refund]);
    await h.client.query(`UPDATE ${schema}.adjustment_cases SET next_reconcile_at=now()+interval '1 day' WHERE id=$1`,[g.adjustment]);
    pool=new Pool({connectionString:h.databaseUrl,max:4,options:`-c role=${roles.runtime}`});
    const db=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",schema,database:pool}));
    const cleanup={work:async()=>({processed:0,healed:0,skipped:0,error:null}),backlog:async()=>({remaining:0,oldestAt:null})};
    let calls=0;
    const runtime=slice2Runtime(db,{projectId,environment:"test"},{policy:{destination:"synthetic",assignee:"review"},
      resolvePayment:async()=>{throw Error("unexpected transport");},destinations:new Map(),paused:()=>false,cleanup,
      subscriptionReader:{async lookup(input){
        expect(input.binding).toMatchObject({projectId,environment:"test",accountId:g.account,provider:"stripe"});
        expect(input.credentialVersion).toBe(1);
        expect(input.remoteSubscriptionId).toBe("synthetic-subscription");
        expect(input.subscriptionId).toBe(g.subscription);
        calls++;
        return {kind:"rate_limited",retryAfterMs:60000};
      }}});
    try {
      const sweep=()=>runtime.sweep({deadline:Date.now()+10000,requestMs:3000,reserveMs:1000});
      const report=await sweep();
      expect(report.byClass.subscriptions.error).toBe("rate_limited");
      expect(calls).toBe(1);
      const state=(await h.client.query(`SELECT state,last_error_code,next_reconcile_at > now()+interval '30 seconds' AS delayed FROM ${schema}.subscriptions WHERE id=$1`,[g.subscription])).rows[0];
      expect(state).toEqual({state:"incomplete",last_error_code:"rate_limited",delayed:true});
      await sweep();
      expect(calls).toBe(1);
      expect((await h.client.query(`SELECT count(*)::int AS n FROM ${schema}.purchase_receipts`)).rows[0]!.n).toBe(1);
    } finally {await runtime.close();await db.close();}
  } finally {await pool?.end();await h.stop();}
});

import { insert } from "./owner-integration-fixtures";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { runTransaction } from "../../src/infra/database/transaction";
import { resolveCustomer, bindProviderCustomer } from "../../src/domain/customers";
import { approveRevision, createOrder, type CheckoutTx } from "../../src/domain/checkout/orders";
import { persistPlanRevision, type VerifiedBillingFact, type BillingTarget } from "../../src/domain/subscriptions";
import { list } from "../../src/domain/entitlements";
import type { VerifiedObservation } from "../../src/domain/settlement";

test("scheduled authoritative renewal commits exactly one receipt, occurrence and delivery",async()=>{
  const h=await startPostgres(),schema="slice3_paid";
  let pool:Pool|undefined;
  try {
    await provision(h);await install(h,schema);
    const projectId=(await h.client.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
    const scope={projectId,environment:"test" as const};
    pool=new Pool({connectionString:h.databaseUrl,max:4,options:`-c role=${roles.runtime}`});
    const db=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",schema,database:pool}));
    const tx=async<T>(work:(t:CheckoutTx)=>Promise<T>)=>{
      const result=await runTransaction(db,work);
      if(result.status!=="committed")throw result.error;
      return result.value;
    };
    const identity={externalId:id()};
    const owner=await tx(t=>resolveCustomer(t,scope,identity,{scope,identity}));
    const binding={...scope,accountId:id(),merchantRef:id(),provider:"stripe" as const};
    const remoteCustomerId=id(),remoteSubscriptionId=id(),subscriptionId=id();
    await insert(h.client,schema,"merchant_provider_accounts",{id:binding.accountId,project_id:projectId,environment:"test",merchant_ref:binding.merchantRef,provider:"stripe",verified_at:new Date()});
    await insert(h.client,schema,"credential_versions",{id:id(),project_id:projectId,environment:"test",account_id:binding.accountId,purpose:"api",version:1,source:"environment",activated_at:new Date()});
    await tx(t=>bindProviderCustomer(t,owner,binding,remoteCustomerId,{customer:owner,binding,remoteId:remoteCustomerId}));
    const plan=await tx(t=>persistPlanRevision(t,{...scope,accountId:binding.accountId,planKey:"pro",revision:1,
      providerPlanId:id(),amountMinor:1000n,currency:"USD",interval:"month",productRevision:"v1",features:["read"]}));
    const now=await tx(t=>t.readClockTimestamp()),start=new Date(now.getTime()-1000),end=new Date(start.getTime()+30*86400000);
    await insert(h.client,schema,"subscriptions",{id:subscriptionId,project_id:projectId,environment:"test",customer_id:owner.customerId,account_id:binding.accountId,
      plan_key:plan.planKey,plan_revision_id:plan.id,remote_id:remoteSubscriptionId,paid_from:new Date(start.getTime()-30*86400000),
      paid_through:start,auto_renew:true,state:"active",next_reconcile_at:start});
    const orderId=await tx(t=>createOrder(t,owner,id()));
    const revisionId=await tx(t=>approveRevision(t,{...owner,orderId},{mode:"subscription",amountMinor:plan.amountMinor,currency:plan.currency,
      terms:{planKey:plan.planKey,planRevisionId:plan.id,planRevision:plan.revision,productRevision:plan.productRevision,
        features:plan.features,billingInterval:plan.interval}}));
    const target:BillingTarget={...owner,subscriptionId,orderId,revisionId,planRevisionId:plan.id};
    const billing:VerifiedBillingFact={source:"lookup",binding,customerId:owner.customerId,orderId,revisionId,remoteCustomerId,remoteSubscriptionId,
      providerPlanId:plan.providerPlanId,invoiceRef:id(),amountMinor:1000n,currency:"USD",periodStart:start,periodEnd:end,collection:"paid"};
    const reference=id();
    const capture:Extract<VerifiedObservation,{kind:"capture"}>={kind:"capture",binding,customerId:owner.customerId,remoteCustomerId,
      reference,revisionId,mode:"subscription",amountMinor:1000n,currency:"USD",factKey:id(),source:"lookup",correlationId:id(),generation:"0",captureId:id(),capturedAt:now};
    const policy={destination:"synthetic",assignee:"review"};const deliveryKeys:string[]=[];const invoiceReads:(string|undefined)[]=[];
    const runtime=slice2Runtime(db,scope,{policy,resolvePayment:async()=>{throw Error("unexpected transport");},paused:()=>false,
      destinations:new Map([["synthetic",async d=>{deliveryKeys.push(d.deliveryKey);}]]),
      cleanup:{work:async()=>({processed:0,healed:0,skipped:0,error:null}),backlog:async()=>({remaining:0,oldestAt:null})},
      subscriptionReader:{async lookup(input){invoiceReads.push(input.invoiceId);return {kind:"renewal",target,evidence:{kind:"capture",billing,capture,attempt:{reference}},policy};}}});
    try{
      const first=await runtime.sweep({deadline:Date.now()+15000,requestMs:5000,reserveMs:1000});
      expect(first.byClass.subscriptions.healed).toBe(1);
      const snapshot=async()=>({
        receipts:(await h.client.query(`SELECT id FROM ${schema}.purchase_receipts`)).rows,
        bills:(await h.client.query(`SELECT id,collection_state FROM ${schema}.billing_occurrences`)).rows,
        payments:(await h.client.query(`SELECT capture_id,amount_minor,status FROM ${schema}.payments`)).rows,
        grants:(await h.client.query(`SELECT id FROM ${schema}.entitlement_grants`)).rows,
        deliveries:(await h.client.query(`SELECT delivery_key FROM ${schema}.hook_deliveries ORDER BY delivery_key`)).rows,
      });
      const before=await snapshot();
      expect(before.receipts).toHaveLength(1);expect(before.bills).toMatchObject([{collection_state:"paid"}]);
      expect(before.payments).toEqual([{capture_id:capture.captureId,amount_minor:"1000",status:"succeeded"}]);
      // Subscriptions grant access through paid coverage, not one-time purchase grant rows.
      expect(before.grants).toHaveLength(0);expect((await list(db,owner)).features).toEqual(["read"]);expect(before.deliveries.length).toBeGreaterThan(0);
      expect((await h.client.query(`SELECT paid_from,paid_through FROM ${schema}.subscriptions WHERE id=$1`,[subscriptionId])).rows[0]).toEqual({paid_from:start,paid_through:end});
      // Replay only after resource admission becomes eligible again.
      await h.client.query(`UPDATE ${schema}.job_leases SET started_at=now()-interval '5 seconds',lease_until=now()-interval '1 second' WHERE job_key LIKE 'resource:%'`);
      const eventId=id(),observedAt=Date.now();
      await insert(h.client,schema,"webhook_events",{id:eventId,project_id:projectId,environment:"test",account_id:binding.accountId,
        kind:"observed",payload_digest:id(),state:"pending",envelope:JSON.stringify({version:1,provider:"stripe",merchantRef:binding.merchantRef,
          apiVersion:"synthetic-v1",eventId:null,effectiveAt:observedAt,webhookVersion:null,review:false,hints:[{schemaVersion:1,source:"verified_webhook",
            provider:"stripe",merchantRef:binding.merchantRef,environment:"test",apiVersion:"synthetic-v1",resource:"subscription",reference:billing.invoiceRef,
            observedAt,effectiveAt:observedAt,ids:{subscription:remoteSubscriptionId,invoice:billing.invoiceRef}}]})});
      await runtime.sweep({deadline:Date.now()+15000,requestMs:5000,reserveMs:1000});
      expect(await snapshot()).toEqual(before);
      expect(invoiceReads).toEqual([undefined,billing.invoiceRef]);
      expect((await h.client.query(`SELECT state FROM ${schema}.webhook_events WHERE id=$1`,[eventId])).rows[0]!.state).toBe("processed");
      expect((await list(db,owner)).features).toEqual(["read"]);
      expect(new Set(deliveryKeys).size).toBe(deliveryKeys.length);
    }finally{await runtime.close();await db.close();}
  }finally{await pool?.end();await h.stop();}
});
