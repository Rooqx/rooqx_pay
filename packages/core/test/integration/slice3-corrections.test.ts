import { expect, test } from "vitest";
import { Pool } from "pg";
import { startPostgres } from "./postgres";
import { createDatabaseClientFromConfig, type PgPoolLike, type PgQueryConfig } from "../../src/infra/database/client";
import { install, provision, roles, insert } from "./owner-integration-fixtures";
import { parseConfig } from "../../src/foundation/config";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { slice2Runtime } from "../../src/interfaces/http/webhooks/runtime";

import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { runTransaction } from "../../src/infra/database/transaction";
import { resolveCustomer, bindProviderCustomer } from "../../src/domain/customers";
import { approveRevision, createOrder, openCheckout, type CheckoutTx } from "../../src/domain/checkout/orders";
import { persistPlanRevision, startTrial, confirmCardFirstTrial, bindBillingAttempt, type VerifiedBillingFact, type BillingTarget } from "../../src/domain/subscriptions";
import { claimCheckout } from "../../src/domain/checkout/attempts";
import { balance as creditBalance } from "../../src/domain/credits/ledger";
import { reserveRefund } from "../../src/domain/refunds";
import { type CaseEvidence } from "../../src/domain/payments/cases";
import { list } from "../../src/domain/entitlements";
import type { VerifiedObservation } from "../../src/domain/settlement";

import { createHmac } from "node:crypto";
import { stripeTrialFact } from "../../src/infra/providers/contract";
import { stripe } from "../../src/infra/providers/stripe";
import { claimInbox, releaseUnsentInbox } from "../../src/orchestration/webhooks/inbox";
import { cancelSubscription, type VerifiedCancellationOutcome } from "../../src/domain/subscriptions";
import { subscriptionBacklog } from "../../src/domain/subscriptions/recovery";
import { resourceKey } from "../../src/orchestration/reconciliation/leases";
import { installedCleanup } from "../../src/orchestration/reconciliation/cleanup-installed";
import { capacityPurchase } from "./capacity-purchase-fixture";
import type { ResolvePaymentReader } from "../../src/orchestration/reconciliation/payment";
import type { SubscriptionLookupOutcome } from "../../src/domain/subscriptions/recovery";

// Each scenario uses a fresh installed schema and independent restricted runtime/worker connections.
async function scenario(run:(f:Awaited<ReturnType<typeof fixture>>)=>Promise<void>){
  const h=await startPostgres();
  try{
    const f=await fixture(h);
    try{await run(f);}finally{await f.close();}
  }finally{await h.stop();}
}
async function fixture(h:Awaited<ReturnType<typeof startPostgres>>){
    const schema="slice3_correction";
    await provision(h);await install(h,schema);
    const projectId=(await h.client.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
    const scope={projectId,environment:"test" as const};
    const pool=new Pool({connectionString:h.databaseUrl,max:4,options:`-c role=${roles.runtime}`});
    let dropAck=false,lostAcks=0;
    // Fault only the actual COMMIT that acknowledges a processed inbox, after PostgreSQL
    // has executed it. All other statements and all reads use the real restricted connection.
    const faultPool:PgPoolLike={query:()=>{throw Error("Use checked-out connection");},async connect(){
      const client=await pool.connect();let completedInbox=false;
      return {async query<Row>(config:PgQueryConfig){
        const q=await client.query({text:config.text,values:[...(config.values??[])],...(config.types===undefined?{}:{types:config.types})});
        if(/^update .*"webhook_events"/i.test(config.text) && config.values?.includes("processed")) completedInbox=true;
        if(config.text==="COMMIT"&&completedInbox&&dropAck){
          dropAck=false;lostAcks++;throw Object.assign(Error("synthetic lost inbox COMMIT reply"),{code:"ECONNRESET"});
        }
        return {command:q.command,rows:q.rows as Row[],rowCount:q.rowCount};
      },release:error=>client.release(error)};
    }};
    const db=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",schema,database:faultPool}));
    const tx=async<T>(work:(t:CheckoutTx)=>Promise<T>)=>{
      const result=await runTransaction(db,work);
      if(result.status!=="committed")throw result.error;
      return result.value;
    };
    const identity={externalId:id()};
    const owner=await tx(t=>resolveCustomer(t,scope,identity,{scope,identity}));
    const binding={...scope,accountId:id(),merchantRef:"acct_"+id().replaceAll("-",""),provider:"stripe" as const};
    const remoteCustomerId=id(),remoteSubscriptionId=id(),subscriptionId=id();
    await insert(h.client,schema,"merchant_provider_accounts",{id:binding.accountId,project_id:projectId,environment:"test",merchant_ref:binding.merchantRef,provider:"stripe",verified_at:new Date()});
    await insert(h.client,schema,"credential_versions",{id:id(),project_id:projectId,environment:"test",account_id:binding.accountId,purpose:"api",version:1,source:"environment",activated_at:new Date()});
    await tx(t=>bindProviderCustomer(t,owner,binding,remoteCustomerId,{customer:owner,binding,remoteId:remoteCustomerId}));
    const plan=await tx(t=>persistPlanRevision(t,{...scope,accountId:binding.accountId,planKey:"pro",revision:1,
      providerPlanId:id(),amountMinor:1000n,currency:"USD",interval:"month",productRevision:"v1",features:["read"]}));
    const now=await tx(t=>t.readClockTimestamp()),start=new Date(now.getTime()-1000),end=new Date(start.getTime()+30*86400000);
    await insert(h.client,schema,"subscriptions",{id:subscriptionId,project_id:projectId,environment:"test",customer_id:owner.customerId,account_id:binding.accountId,
      plan_key:plan.planKey,plan_revision_id:plan.id,remote_id:remoteSubscriptionId,paid_from:new Date(start.getTime()-30*86400000),
      paid_through:start,auto_renew:true,state:"active",next_reconcile_at:end});
    const orderId=await tx(t=>createOrder(t,owner,id()));
    const revisionId=await tx(t=>approveRevision(t,{...owner,orderId},{mode:"subscription",amountMinor:plan.amountMinor,currency:plan.currency,
      terms:{planKey:plan.planKey,planRevisionId:plan.id,planRevision:plan.revision,productRevision:plan.productRevision,
        features:plan.features,billingInterval:plan.interval}}));
    const target:BillingTarget={...owner,subscriptionId,orderId,revisionId,planRevisionId:plan.id};
    const billing:VerifiedBillingFact={source:"lookup",binding,customerId:owner.customerId,orderId,revisionId,remoteCustomerId,remoteSubscriptionId,
      providerPlanId:plan.providerPlanId,invoiceRef:id(),amountMinor:1000n,currency:"USD",periodStart:start,periodEnd:end,collection:"paid"};
    const reference="rqx-pay-"+id().replaceAll("-","");
    const capture:Extract<VerifiedObservation,{kind:"capture"}>={kind:"capture",binding,customerId:owner.customerId,remoteCustomerId,
      reference,revisionId,mode:"subscription",amountMinor:1000n,currency:"USD",factKey:id(),source:"lookup",correlationId:id(),generation:"0",captureId:id(),capturedAt:now};

    const policy={destination:"synthetic",assignee:"review"};
    const workerPool=new Pool({connectionString:h.databaseUrl,max:2,options:`-c role=${roles.cleanup}`});
    const worker=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",schema,database:workerPool}));
    const nonce=id(),installationId="synthetic-correction";
    await insert(h.client,schema,"privacy_scopes",{project_id:projectId,environment:"test",installation_id:installationId,ready:true,readiness_nonce:nonce});
    const cleanup=installedCleanup(db,worker,{...scope,installationId},()=>nonce);
    const sql=(statement:string,values:unknown[]=[])=>h.client.query(statement.replaceAll("@",schema+"."),values);
    const reopen=()=>sql("UPDATE @job_leases SET started_at=now()-interval '10 seconds',lease_until=now()-interval '1 second' WHERE job_key LIKE 'resource:%'");
    const evidence={kind:"renewal",target,evidence:{kind:"capture",billing,capture,attempt:{reference}},policy} satisfies SubscriptionLookupOutcome;
    let read:()=>Promise<SubscriptionLookupOutcome>=async()=>evidence;
    const reads:(string|undefined)[]=[];
    const cancellations:string[]=[];
    const deliveryKeys:string[]=[];
    let resolvePayment:ResolvePaymentReader=async()=>{throw Error("unexpected money read");};
    let cancellationOutcome:()=>Promise<VerifiedCancellationOutcome|null>=async()=>{
      const at=new Date();return {kind:"revoked_immediately",accountId:binding.accountId,remoteSubscriptionId,revokedAt:at,effectiveAt:at};
    };
    let history:Parameters<typeof slice2Runtime>[2]["qualifiedCaseHistory"];
    const makeRuntime=()=>slice2Runtime(db,scope,{policy,cleanup,...(history?{qualifiedCaseHistory:history}:{}),resolvePayment:(terms,budget)=>resolvePayment(terms,budget),
      destinations:new Map([["synthetic",async d=>{deliveryKeys.push(d.deliveryKey);}]]),paused:()=>false,
      subscriptionReader:{async lookup(input){reads.push(input.invoiceId);return read();},
        async verifyCancellation(input){
          expect(input.binding).toEqual(binding);expect(input.credentialVersion).toBe(1);
          expect(input.target.remoteSubscriptionId).toBe(remoteSubscriptionId);
          cancellations.push(input.target.reference);
          return cancellationOutcome();
        }}});
    let runtime=makeRuntime();
    const apiVersion="2025-03-31.basil";
    const providerScope={provider:binding.provider,environment:binding.environment,merchantRef:binding.merchantRef,apiVersion};
    const secret="whsec_synthetic-correction";
    const adapter=stripe({scope:providerScope,capabilities:[],credential:{scope:providerScope,readSecret:()=>"sk_test_synthetic"},
      webhookVersion:apiVersion,readWebhookSecret:()=>secret,authorize:()=>undefined});
    async function signed(type:string,object:Record<string,unknown>,eventId=id()){
      const hook=runtime.webhook({binding,adapter,admit:async()=>true});
      const created=Math.floor(Date.now()/1000);
      const body=JSON.stringify({id:eventId,object:"event",created,livemode:false,api_version:apiVersion,type,data:{object}});
      const signature=createHmac("sha256",secret).update(created+"."+body).digest("hex");
      return (await hook(new Request("http://localhost/webhook",{method:"POST",body,headers:{"Stripe-Signature":`t=${created},v1=${signature}`}}))).status;
    }
    async function deliver(invoice=billing.invoiceRef,eventId=id(),unsupported=false,remote=remoteSubscriptionId,customer=remoteCustomerId){
      const created=Math.floor(Date.now()/1000);
      const object=unsupported?{object:"customer",id:remoteCustomerId,livemode:false}:
        {object:"invoice",id:invoice,created,livemode:false,customer,status:"paid",currency:"usd",amount_paid:1000,
          amount_due:1000,billing_reason:"subscription_cycle",parent:{type:"subscription_details",subscription_details:{subscription:remote,metadata:{reference}}}};
      expect(await signed(unsupported?"customer.updated":"invoice.paid",object,eventId)).toBe(200);
      return (await sql("SELECT id FROM @webhook_events WHERE envelope->>'eventId'=$1",[eventId])).rows[0].id as string;
    }
    const sweep=(requestMs=5000)=>runtime.sweep({deadline:Date.now()+Math.max(15000,requestMs*2),requestMs,reserveMs:1000});
    const state=async(eventId:string)=>(await sql("SELECT state,generation,last_error_code FROM @webhook_events WHERE id=$1",[eventId])).rows[0];
    const financial=async()=>(await sql("SELECT (SELECT count(*)::int FROM @payments WHERE status='succeeded') payments,(SELECT count(*)::int FROM @purchase_receipts) receipts,(SELECT count(*)::int FROM @hook_deliveries) deliveries,(SELECT count(*)::int FROM @adjustment_cases) cases")).rows[0];
    const schedule=async()=>(await sql("SELECT state,paid_through,next_reconcile_at,last_error_code FROM @subscriptions WHERE id=$1",[subscriptionId])).rows[0];
    return {h,db,tx,sql,scope,owner,binding,subscriptionId,billing,capture,evidence,reference,policy,plan,reads,cancellations,deliver,sweep,state,financial,schedule,reopen,
      signed,setHistory:(reader:typeof history)=>{history=reader;},poolPressure:()=>({total:pool.totalCount,idle:pool.idleCount,waiting:pool.waitingCount}),observe:(target:Parameters<typeof runtime.observe>[0])=>runtime.observe(target,Date.now()+10000,new AbortController().signal),restart:async()=>{await runtime.close();runtime=makeRuntime();},setCancellation:(fn:typeof cancellationOutcome)=>{cancellationOutcome=fn;},loseInboxAck:()=>{dropAck=true;},lostAcks:()=>lostAcks,setRead:(fn:typeof read)=>{read=fn;},setMoneyReader:(fn:ResolvePaymentReader)=>{resolvePayment=fn;},close:async()=>{await runtime.close();await Promise.all([db.close(),worker.close()]);await Promise.all([pool.end(),workerPool.end()]);}};
}

test.each(["takeover","expiry during customer lock wait","suppressed update","expiry during completion"] as const)("C1 %s rolls back money and successor settles once",async fault=>scenario(async f=>{
  const event=await f.deliver();
  const baseline=await f.schedule();
  expect(await f.financial()).toEqual({payments:0,receipts:0,deliveries:0,cases:0});
  f.setRead(async()=>{
    if(fault==="takeover"){
      await f.sql("UPDATE @webhook_events SET lease_until=now()-interval '1 second' WHERE id=$1",[event]);
      expect(await claimInbox(f.db,f.scope)).toMatchObject({id:event,generation:"2"});
    }else if(fault==="expiry during customer lock wait"){
      const blocker=await f.h.connect();
      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM slice3_correction.customers WHERE id=$1 FOR UPDATE",[f.owner.customerId]);
      await f.sql("UPDATE @webhook_events SET lease_until=clock_timestamp()+interval '300 milliseconds' WHERE id=$1",[event]);
      // The worker receives evidence while a separate connection holds its canonical lock.
      // Release only after the lease expiry, not by moving an application clock.
      void (async()=>{
        try{await blocker.query("SELECT pg_sleep(0.5)");await blocker.query("COMMIT");}
        finally{await f.h.close(blocker);}
      })();
    }else{
      // A database trigger simulates a failed acknowledgement or elapsed lease after domain writes.
      const body=fault==="suppressed update"?"RETURN NULL;":"PERFORM pg_sleep(0.3); RETURN NEW;";
      await f.sql(`CREATE FUNCTION @fail_ack() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} END $$;
        CREATE TRIGGER fail_ack BEFORE UPDATE ON @webhook_events FOR EACH ROW WHEN (NEW.state='processed') EXECUTE FUNCTION @fail_ack()`);
      if(fault==="expiry during completion") await f.sql("UPDATE @webhook_events SET lease_until=clock_timestamp()+interval '200 milliseconds' WHERE id=$1",[event]);
    }
    return f.evidence;
  });
  await f.sweep();
  expect(await f.financial()).toEqual({payments:0,receipts:0,deliveries:0,cases:0});
  expect(await f.schedule()).toEqual(baseline);
  expect((await f.state(event)).state).toBe("claimed");
  if(fault==="suppressed update"||fault==="expiry during completion") await f.sql("DROP TRIGGER fail_ack ON @webhook_events; DROP FUNCTION @fail_ack()");
  await f.sql("UPDATE @webhook_events SET lease_until=now()-interval '1 second' WHERE id=$1",[event]);
  await f.reopen();f.setRead(async()=>f.evidence);
  await f.sweep();
  expect((await f.state(event)).state).toBe("processed");
  const paid=await f.financial();expect(paid).toMatchObject({payments:1,receipts:1,cases:0});
  expect(paid.deliveries).toBeGreaterThan(0);
  // Re-delivery after successful commit (e.g. the sender missed acknowledgement) is harmless.
  await f.reopen();const replay=await f.deliver();await f.sweep();
  expect((await f.state(replay)).state).toBe("processed");
  expect(await f.financial()).toEqual(paid);
}));

test.each(["canceled","expired"] as const)("C2 %s late invoice retains genuine captures in review without access",async terminal=>scenario(async f=>{
  await f.sql("UPDATE @subscriptions SET state=$2,cancel_at=now()-interval '6 hours',paid_through=now()-interval '6 hours',auto_renew=false,next_reconcile_at=NULL WHERE id=$1",[f.subscriptionId,terminal]);
  const baseline=await f.schedule();
  const first=await f.deliver();await f.sweep();
  expect(await f.state(first)).toMatchObject({state:"review",last_error_code:"verification_required"});
  const paid=await f.financial();expect(paid).toMatchObject({payments:1,receipts:0});expect(paid.cases).toBeGreaterThan(0);
  await f.reopen();await f.deliver();await f.sweep();expect(await f.financial()).toEqual(paid);
  const other={...f.evidence,evidence:{...f.evidence.evidence,capture:{...f.capture,captureId:id(),factKey:id()}}} satisfies SubscriptionLookupOutcome;
  f.setRead(async()=>other);await f.reopen();await f.deliver();await f.sweep();
  expect(await f.financial()).toMatchObject({payments:2,receipts:0});
  expect(await f.schedule()).toEqual(baseline);
  expect((await list(f.db,f.owner)).features).toEqual([]);
  f.setRead(async()=>({kind:"none"}));await f.reopen();
  const missing=await f.deliver(id());await f.sweep();expect((await f.state(missing)).state).toBe("review");
  f.setRead(async()=>f.evidence);await f.reopen();
  const wrong=await f.deliver(id());await f.sweep();expect((await f.state(wrong)).state).toBe("review");
  expect(await f.schedule()).toEqual(baseline);
}));

test("C3/C5 signed invoice replay preserves checkpoint and lookup-only provenance; unsupported intake remains review",async()=>scenario(async f=>{
  const invalid={...f.evidence,evidence:{...f.evidence.evidence,capture:{...f.capture,source:"review" as const}}} satisfies SubscriptionLookupOutcome;
  f.setRead(async()=>invalid);
  const rejected=await f.deliver();await f.sweep();
  expect((await f.state(rejected)).state).toBe("review");
  expect(await f.financial()).toEqual({payments:0,receipts:0,deliveries:0,cases:0});
  const mixedFailure:SubscriptionLookupOutcome={kind:"renewal",target:f.evidence.target,policy:f.policy,
    evidence:{kind:"failure",billing:{...f.billing,collection:"failed"},effectiveAt:f.billing.periodStart,
      failure:{...f.capture,kind:"failure",source:"review"},attempt:{reference:f.reference}}};
  const scheduled=await f.schedule();
  f.setRead(async()=>mixedFailure);await f.reopen();
  const failedProof=await f.deliver();await f.sweep();
  expect((await f.state(failedProof)).state).toBe("review");
  expect(await f.schedule()).toEqual(scheduled);
  expect(await f.financial()).toEqual({payments:0,receipts:0,deliveries:0,cases:0});
  f.setRead(async()=>f.evidence);await f.reopen();const accepted=await f.deliver();
  await f.sweep();expect((await f.state(accepted)).state).toBe("processed");
  const checkpoint=await f.schedule(),paid=await f.financial();
  await f.reopen();const duplicate=await f.deliver();await f.sweep();expect((await f.state(duplicate)).state).toBe("processed");
  await f.reopen();await f.sweep();expect(f.reads).toHaveLength(4);
  expect(await f.schedule()).toEqual(checkpoint);expect(await f.financial()).toEqual(paid);
  const immutableMismatch={...f.evidence,target:{...f.evidence.target,planRevisionId:id()}};
  f.setRead(async()=>immutableMismatch);await f.reopen();
  const mismatch=await f.deliver();await f.sweep();expect((await f.state(mismatch)).state).toBe("review");
  expect(await f.financial()).toEqual(paid);expect(await f.schedule()).toEqual(checkpoint);
  const unsupported=await f.deliver(undefined,undefined,true);await f.sweep();
  expect((await f.state(unsupported)).state).toBe("review");expect(f.reads).toHaveLength(5);
}));

test("C4 owned due cancellation retains its age, cannot be double claimed, and completes through read-only verification",async()=>scenario(async f=>{
  expect(await cancelSubscription(f.db,{owner:f.owner,subscriptionId:f.subscriptionId,commandKey:id(),correlationId:id(),actor:"operator",reason:"test",mode:"immediate",destination:"synthetic"},
    {supportsImmediateCancellation:true,async send(){throw Error("lost reply");},async verify(){return null;}})).toBe("pending");
  await f.sql("UPDATE @idempotency_keys SET next_reconcile_at=now()-interval '10 minutes' WHERE operation_kind='subscription.cancel'");
  const before=await f.tx(t=>subscriptionBacklog(t,f.scope));expect(before.remaining).toBe(1);
  await f.sql("UPDATE @idempotency_keys SET lease_owner=$1,lease_until=now()+interval '1 minute' WHERE operation_kind='subscription.cancel'",[id()]);
  expect(await f.tx(t=>subscriptionBacklog(t,f.scope))).toEqual(before);
  expect(await f.tx(t=>subscriptionBacklog(t,{...f.scope,environment:"live"}))).toEqual({remaining:0,oldestAt:null});
  await f.sweep();expect(f.reads).toHaveLength(0);expect(f.cancellations).toHaveLength(0);
  expect(await f.tx(t=>subscriptionBacklog(t,f.scope))).toEqual(before);
  await f.sql("UPDATE @idempotency_keys SET lease_until=now()-interval '1 second' WHERE operation_kind='subscription.cancel'");
  await f.sweep();
  expect(f.cancellations).toHaveLength(1);
  expect((await f.schedule()).state).toBe("canceled");
  expect(await f.tx(t=>subscriptionBacklog(t,f.scope))).toEqual({remaining:0,oldestAt:null});
  await f.sweep();expect(f.cancellations).toHaveLength(1);
}));


test("T25/T26 installed limit-one rotation advances all five classes under one shared budget",async()=>scenario(async f=>{
  const t=await capacityPurchase(f.h,"slice3_correction",f.db,f.scope,f.owner.customerId);
  await f.sql("UPDATE @provider_transactions SET next_reconcile_at=now()-interval '1 minute',remote_intent_id=$2 WHERE id=$1",[t.dispatch.claim.attemptId,"pi_"+t.dispatch.claim.attemptId]);
  await f.sql("UPDATE @payments SET next_reconcile_at=now()-interval '1 minute' WHERE attempt_id=$1",[t.dispatch.claim.attemptId]);
  const local=id();
  await f.sql("INSERT INTO @subscriptions (id,project_id,environment,customer_id,plan_key,state,trial_terms,trial_start,trial_end,auto_renew) VALUES($1,$2,'test',$3,'local-trial','trialing','{}',now()-interval '2 days',now()-interval '1 day',false)",[local,f.scope.projectId,f.owner.customerId]);
  const diagnostic=id();
  await f.sql("INSERT INTO @privacy_diagnostics VALUES ($1,$2,'test',now()-interval '3 days',now()-interval '2 days',$3,$4)",[diagnostic,f.scope.projectId,id(),Buffer.from("synthetic")]);
  const moneyReads:string[]=[];
  f.setMoneyReader(async terms=>{
    expect(terms.target.attemptId).toBe(t.dispatch.claim.attemptId);
    const scope={provider:"stripe",merchantRef:t.fact.binding.merchantRef,environment:"test",apiVersion:"2025-03-31.basil"} as const;
    return {scope,region:"US",method:"card",async verifyPayment(){
      moneyReads.push(terms.target.attemptId);const at=Date.now();
      return {observations:[{...scope,reference:t.dispatch.reference,resource:"payment",source:"api_read",
        schemaVersion:1,observedAt:at,effectiveAt:at,ids:{charge:t.fact.captureId,payment:t.fact.captureId,intent:terms.remoteIntentId!},
        outcome:"verified_success",reason:"confirmed",nextAction:"none",amount:{kind:"canonical_money",amountMinor:100n,currency:"USD"}}]};
    }};
  });
  const event=await f.deliver();
  // The hook dispatcher reserves its full ten-second transport budget before admission.
  const report=await f.sweep(15000);
  console.info(JSON.stringify({report,state:await f.state(event),moneyReads,subscriptionReads:f.reads,financial:await f.financial()}));
  expect(report.acquired).toBe(true);
  expect(report.byClass.inbox.processed).toBeGreaterThanOrEqual(1);
  expect(report.byClass.money.healed).toBeGreaterThanOrEqual(1);
  expect(report.byClass.subscriptions.healed).toBe(1);
  expect(report.byClass.hooks.healed).toBeGreaterThan(0);
  expect(report.byClass.cleanup.healed).toBe(1);
  expect(report.processed+report.skipped+report.deferred).toBeLessThanOrEqual(25);
  expect(await f.state(event)).toMatchObject({state:"processed"});
  expect(moneyReads).toEqual([t.dispatch.claim.attemptId]);expect(f.reads).toEqual([f.billing.invoiceRef]);
  expect((await f.sql("SELECT state FROM @subscriptions WHERE id=$1",[local])).rows[0].state).toBe("expired");
  expect(await f.financial()).toMatchObject({payments:2,receipts:2});
  expect((await f.sql("SELECT id FROM @privacy_diagnostics WHERE id=$1",[diagnostic])).rowCount).toBe(0);
  expect(report.remaining).not.toBeNull();
  console.info(JSON.stringify({classes:report.byClass,remaining:report.remaining,backlogAgeMs:report.backlogAgeMs,durationMs:report.durationMs,moneyReads:moneyReads.length,subscriptionReads:f.reads.length}));
}));


test("C3 distinct invoice and stale failure preserve the newer paid authority",async()=>scenario(async f=>{
  const eventKey=id(),first=await f.deliver(f.billing.invoiceRef,eventKey);await f.sweep();
  expect((await f.state(first)).state).toBe("processed");
  const paid=await f.financial(),checkpoint=await f.schedule();
  // A lost delivery response can repeat the exact signed event; it creates no fresh claim.
  expect(await f.deliver(f.billing.invoiceRef,eventKey)).toBe(first);
  await f.sweep();expect(f.reads).toHaveLength(1);
  await f.reopen();
  const stale:SubscriptionLookupOutcome={kind:"renewal",target:f.evidence.target,policy:f.policy,
    evidence:{kind:"failure",billing:{...f.billing,collection:"failed"},effectiveAt:f.billing.periodStart}};
  f.setRead(async()=>stale);const delayed=await f.deliver();await f.sweep();
  expect((await f.state(delayed)).state).toBe("processed");
  expect(await f.schedule()).toEqual(checkpoint);expect(await f.financial()).toEqual(paid);
  // A real adjacent future bill is independent economic work, not suppressed as replay.
  const orderId=await f.tx(t=>createOrder(t,f.owner,id()));
  const plan=f.plan;
  const revisionId=await f.tx(t=>approveRevision(t,{...f.owner,orderId},{mode:"subscription",amountMinor:plan.amountMinor,currency:plan.currency,
    terms:{planKey:plan.planKey,planRevisionId:plan.id,planRevision:plan.revision,productRevision:plan.productRevision,features:plan.features,billingInterval:plan.interval}}));
  const reference="rqx-pay-"+id().replaceAll("-","");
  const invoiceRef=id(),periodStart=f.billing.periodEnd,periodEnd=new Date(periodStart.getTime()+30*86400000);
  const adjacent:SubscriptionLookupOutcome={kind:"renewal",target:{...f.evidence.target,orderId,revisionId},policy:f.policy,
    evidence:{kind:"capture",billing:{...f.billing,invoiceRef,orderId,revisionId,periodStart,periodEnd},
      capture:{...f.capture,reference,revisionId,captureId:id(),factKey:id()},attempt:{reference}}};
  f.setRead(async()=>adjacent);await f.reopen();const second=await f.deliver(invoiceRef);await f.sweep();
  expect((await f.state(second)).state).toBe("processed");
  expect(await f.financial()).toMatchObject({payments:2,receipts:2,cases:0});
  expect((await f.schedule()).paid_through).toEqual(checkpoint.paid_through);
  expect(f.reads).toEqual([f.billing.invoiceRef,f.billing.invoiceRef,invoiceRef]);
}));


test("C1 actual PostgreSQL commit with lost acknowledgement leaves one completed inbox and economic effect",async()=>scenario(async f=>{
  const source=id(),event=await f.deliver(f.billing.invoiceRef,source);
  f.loseInboxAck();
  const report=await f.sweep();
  expect(f.lostAcks()).toBe(1);
  expect(report.byClass.inbox.error).toBe("partial_failure");
  expect((await f.state(event)).state).toBe("processed");
  const before=await f.financial(),schedule=await f.schedule();
  expect(before).toMatchObject({payments:1,receipts:1,cases:0});
  expect(await f.deliver(f.billing.invoiceRef,source)).toBe(event);
  await f.reopen();const replay=await f.deliver();await f.sweep();
  expect((await f.state(replay)).state).toBe("processed");
  expect(await f.financial()).toEqual(before);expect(await f.schedule()).toEqual(schedule);
}));

test.each(["canceled","expired"] as const)("C6 %s local access ends independently of remote confirmation",async terminal=>scenario(async f=>{
  let sends=0;
  await f.sql("UPDATE @subscriptions SET paid_through=now()+interval '1 hour',auto_renew=false WHERE id=$1",[f.subscriptionId]);
  expect(await cancelSubscription(f.db,{owner:f.owner,subscriptionId:f.subscriptionId,commandKey:id(),correlationId:id(),actor:"operator",reason:"test",mode:"immediate"},
    {supportsImmediateCancellation:true,async send(){sends++;throw Error("lost reply");},async verify(){return null;}})).toBe("pending");
  const peer=id();
  const command=async()=>(await f.sql("SELECT state,generation,lease_owner,attempts,next_reconcile_at FROM @idempotency_keys WHERE operation_kind='subscription.cancel'")).rows[0];
  await f.sql("UPDATE @idempotency_keys SET next_reconcile_at=now()-interval '10 minutes',lease_owner=$1,lease_until=now()+interval '1 minute' WHERE operation_kind='subscription.cancel'",[peer]);
  const original=await command();
  // Exercise the real local boundary for cancellation, and an already expired slot for expiry.
  if(terminal==="canceled") {
    await f.sql("UPDATE @subscriptions SET cancel_at=now()-interval '1 minute',paid_through=now()-interval '1 minute' WHERE id=$1",[f.subscriptionId]);
  }else{
    await f.sql("UPDATE @subscriptions SET state='expired',paid_through=now()-interval '1 minute',next_reconcile_at=NULL WHERE id=$1",[f.subscriptionId]);
  }
  const health=()=>f.tx(t=>subscriptionBacklog(t,f.scope));
  const due=await health();expect(due).toEqual({remaining:1,oldestAt:original.next_reconcile_at.getTime()});
  await f.sweep();expect((await f.schedule()).state).toBe(terminal);
  expect(await health()).toEqual(due);expect(await command()).toEqual(original);
  expect((await list(f.db,f.owner)).features).toEqual([]);
  await f.restart();await f.sweep();expect(f.cancellations).toHaveLength(0);
  expect(await f.tx(t=>subscriptionBacklog(t,{...f.scope,environment:"live"}))).toEqual({remaining:0,oldestAt:null});
  await f.sql("UPDATE @idempotency_keys SET lease_until=now()-interval '1 second',next_reconcile_at=now()+interval '1 hour' WHERE operation_kind='subscription.cancel'");
  expect(await health()).toEqual({remaining:0,oldestAt:null});
  await f.sweep();expect(f.cancellations).toHaveLength(0);
  await f.sql("UPDATE @idempotency_keys SET next_reconcile_at=$1 WHERE operation_kind='subscription.cancel'",[original.next_reconcile_at]);
  expect(await health()).toEqual(due);
  if(terminal==="expired") f.setCancellation(async()=>({kind:"revoked_immediately",accountId:id(),remoteSubscriptionId:f.billing.remoteSubscriptionId,revokedAt:new Date(),effectiveAt:new Date()}));
  await f.sweep();expect((await command()).state).toBe(terminal==="expired"?"review":"completed");
  expect(f.cancellations).toHaveLength(1);expect(sends).toBe(1);
  expect(await health()).toEqual({remaining:0,oldestAt:null});
  expect((await list(f.db,f.owner)).features).toEqual([]);
  expect(await f.financial()).toMatchObject({payments:0,receipts:0,cases:0});
  await f.restart();await f.sweep();expect(f.reads).toHaveLength(0);expect(f.cancellations).toHaveLength(1);
}));

test("C6 replaced command owner cannot acknowledge a remote verification",async()=>scenario(async f=>{
  expect(await cancelSubscription(f.db,{owner:f.owner,subscriptionId:f.subscriptionId,commandKey:id(),correlationId:id(),actor:"operator",reason:"test",mode:"immediate"},
    {supportsImmediateCancellation:true,async send(){throw Error("lost reply");},async verify(){return null;}})).toBe("pending");
  await f.sql("UPDATE @subscriptions SET state='canceled',auto_renew=false,next_reconcile_at=NULL WHERE id=$1",[f.subscriptionId]);
  await f.sql("UPDATE @idempotency_keys SET next_reconcile_at=now()-interval '10 minutes' WHERE operation_kind='subscription.cancel'");
  const successor=id();
  f.setCancellation(async()=>{
    await f.sql("UPDATE @idempotency_keys SET generation=generation+1,lease_owner=$1,lease_until=now()+interval '1 minute' WHERE operation_kind='subscription.cancel'",[successor]);
    const at=new Date();return {kind:"revoked_immediately",accountId:f.binding.accountId,remoteSubscriptionId:f.billing.remoteSubscriptionId,revokedAt:at,effectiveAt:at};
  });
  const health=await f.tx(t=>subscriptionBacklog(t,f.scope));
  await f.sweep();
  expect((await f.sql("SELECT state,lease_owner FROM @idempotency_keys WHERE operation_kind='subscription.cancel'")).rows[0]).toEqual({state:"pending",lease_owner:successor});
  expect(await f.tx(t=>subscriptionBacklog(t,f.scope))).toEqual(health);
  expect((await list(f.db,f.owner)).features).toEqual([]);
  await f.sweep();expect(f.cancellations).toHaveLength(1);
}));

test.each(["active","canceled"] as const)("C7 %s peer contention preserves age and allows ready invoice through a restart",async terminal=>scenario(async f=>{
  const held=id(),remote=id(),customer=id(),peer=id();
  const identity={externalId:id()};
  const owner=await f.tx(t=>resolveCustomer(t,f.scope,identity,{scope:f.scope,identity}));
  await f.tx(t=>bindProviderCustomer(t,owner,f.binding,customer,{customer:owner,binding:f.binding,remoteId:customer}));
  await f.sql("INSERT INTO @subscriptions (id,project_id,environment,customer_id,account_id,plan_key,plan_revision_id,remote_id,paid_from,paid_through,auto_renew,state,lease_owner,lease_until,next_reconcile_at) SELECT $1,project_id,environment,$2,account_id,plan_key,plan_revision_id,$3,paid_from,paid_through,true,$4,$5,now()+interval '1 minute',next_reconcile_at FROM @subscriptions WHERE id=$6",[held,owner.customerId,remote,terminal,peer,f.subscriptionId]);
  const blockedInvoice=id(),blocked=await f.deliver(blockedInvoice,id(),false,remote,customer),ready=await f.deliver();
  await f.sql("UPDATE @webhook_events SET next_reconcile_at=CASE WHEN id=$1 THEN now()-interval '4 minutes' ELSE now()-interval '1 minute' END",[blocked]);
  const metadata=async()=>(await f.sql("SELECT attempts,next_reconcile_at,created_at,lease_owner,last_admitted_at,generation,state FROM @webhook_events WHERE id=$1",[blocked])).rows[0];
  const original=await metadata();
  const first=await f.sweep();
  expect(first.byClass.inbox).toMatchObject({deferred:1,error:"unavailable"});
  expect(f.reads).toHaveLength(0);
  expect(await metadata()).toMatchObject({attempts:original.attempts,next_reconcile_at:original.next_reconcile_at,created_at:original.created_at,lease_owner:null,state:"pending"});
  await f.restart();
  const competing=await Promise.all([f.sweep(),f.sweep()]);expect(competing.some(x=>x.acquired)).toBe(true);
  expect((await f.state(ready)).state).toBe("processed");expect(f.reads).toEqual([f.billing.invoiceRef]);
  expect((await f.sql("SELECT lease_owner,lease_until>now() AS live FROM @subscriptions WHERE id=$1",[held])).rows[0]).toEqual({lease_owner:peer,live:true});
  expect(await metadata()).toMatchObject({attempts:original.attempts,next_reconcile_at:original.next_reconcile_at,state:"pending"});
  expect(await f.financial()).toMatchObject({payments:1,receipts:1,cases:0});
  // Release the peer, then return unavailable evidence: terminal is review; active retains retry authority.
  await f.sql("UPDATE @subscriptions SET lease_until=now()-interval '1 second' WHERE id=$1",[held]);
  f.setRead(async()=>({kind:"none"}));await f.reopen();await f.sweep();
  expect((await f.state(blocked)).state).toBe(terminal==="canceled"?"review":"failed");
  expect(f.reads).toEqual([f.billing.invoiceRef,blockedInvoice]);
  expect(await f.financial()).toMatchObject({payments:1,receipts:1,cases:0});
}));

test("C7 expired inbox owner cannot rotate a successor or change original age",async()=>scenario(async f=>{
  const event=await f.deliver();
  const old=(await claimInbox(f.db,f.scope))!;
  await f.sql("UPDATE @webhook_events SET lease_until=now()-interval '1 second' WHERE id=$1",[event]);
  const expiration=(await f.sql("SELECT lease_until FROM @webhook_events WHERE id=$1",[event])).rows[0].lease_until;
  expect(await releaseUnsentInbox(f.db,old,"contention")).toBe(false);
  const fresh=(await claimInbox(f.db,f.scope))!;
  expect(await releaseUnsentInbox(f.db,old,"contention")).toBe(false);
  expect(await releaseUnsentInbox(f.db,fresh,"contention")).toBe(true);
  expect((await f.sql("SELECT state,attempts,next_reconcile_at,generation,lease_owner FROM @webhook_events WHERE id=$1",[event])).rows[0])
    .toEqual({state:"failed",attempts:old.attempts,next_reconcile_at:expiration,generation:fresh.generation,lease_owner:null});
}));

// Confirm a real native trial through the domain's original checkout and item binding.
async function installedNativeTrial(f:Awaited<ReturnType<typeof fixture>>){
  const plan=await f.tx(t=>persistPlanRevision(t,{...f.scope,accountId:f.binding.accountId,planKey:"native",revision:1,providerPlanId:id(),
    amountMinor:1000n,currency:"USD",interval:"month",productRevision:"trial-v1",features:["native-read"]}));
  const orderId=await f.tx(t=>createOrder(t,f.owner,id()));
  const order={...f.owner,orderId};
  const revisionId=await f.tx(t=>approveRevision(t,order,{mode:"subscription",amountMinor:plan.amountMinor,currency:plan.currency,
    terms:{planKey:plan.planKey,planRevisionId:plan.id,planRevision:plan.revision,productRevision:plan.productRevision,
      features:plan.features,billingInterval:plan.interval,trialDays:7}}));
  const sessionId=await f.tx(t=>openCheckout(t,order,revisionId,new Date(Date.now()+3600000)));
  const session={...order,sessionId};
  const attemptId=id(),reference=id(),remoteSessionId=id(),remoteSubscriptionId=id(),itemId=id();
  const start=Math.floor(Date.now()/1000)*1000-1000,end=new Date(start+7*86400000);
  const revision=await f.tx(t=>t.db.selectFrom("order_revisions").select("terms_hash").where("id","=",revisionId).executeTakeFirstOrThrow());
  await f.sql("INSERT INTO @provider_transactions (id,project_id,environment,customer_id,order_id,revision_id,account_id,session_id,reference,request_hash,remote_session_id,credential_version,sent_at,state) VALUES($1,$2,'test',$3,$4,$5,$6,$7,$8,$9,$10,1,$11,'usable')",
    [attemptId,f.scope.projectId,f.owner.customerId,orderId,revisionId,f.binding.accountId,sessionId,reference,revision.terms_hash,remoteSessionId,new Date(start)]);
  const common={schemaVersion:1 as const,provider:"stripe" as const,merchantRef:f.binding.merchantRef,environment:"test" as const,
    apiVersion:"2025-03-31.basil",source:"api_read" as const,reference,observedAt:start+500,effectiveAt:start};
  const customer=f.billing.remoteCustomerId;
  const subscriptionId=await f.tx(t=>startTrial(t,{kind:"card-first",owner:f.owner,accountId:f.binding.accountId,planKey:plan.planKey,planRevisionId:plan.id,
    commandKey:id(),correlationId:id(),destination:f.policy.destination,session,attemptId,end,itemId,
    checkout:{...common,resource:"payment",outcome:"pending",nextAction:"verify",reason:"processing",
      ids:{session:remoteSessionId,subscription:remoteSubscriptionId,customer}}}));
  const identities={customerId:customer,subscriptionId:remoteSubscriptionId,planRevision:plan.id,trialEnd:end.getTime()};
  const trial=stripeTrialFact({...common,resource:"subscription",outcome:"verified_success",nextAction:"none",reason:"confirmed",
    billingPeriod:{start,end:end.getTime()},ids:{subscription:remoteSubscriptionId,customer,item:itemId,plan:plan.providerPlanId}},
    {...identities,itemIds:[itemId],status:"trialing"},{...identities,itemId});
  if(trial.kind!=="trial")throw Error("Synthetic trial not qualified");
  await f.tx(t=>confirmCardFirstTrial(t,{owner:f.owner,session,subscriptionId,correlationId:id()},trial));
  expect(await f.financial()).toMatchObject({payments:0,receipts:0});
  expect((await list(f.db,f.owner)).features).toContain("native-read");
  const due=new Date(start+1);
  // Persist an elapsed boundary; no application clock override or transport shortcut.
  await f.sql("UPDATE @subscriptions SET trial_end=$2,next_reconcile_at=$2 WHERE id=$1",[subscriptionId,due]);
  const makeBill=async(chosen=plan,withSession=false)=>{
    const orderId=await f.tx(t=>createOrder(t,f.owner,id())),order={...f.owner,orderId};
    const revisionId=await f.tx(t=>approveRevision(t,order,{mode:"subscription",amountMinor:chosen.amountMinor,currency:chosen.currency,
      terms:{planKey:chosen.planKey,planRevisionId:chosen.id,planRevision:chosen.revision,productRevision:chosen.productRevision,
        features:chosen.features,billingInterval:chosen.interval}}));
    const target:BillingTarget={...order,revisionId,subscriptionId,planRevisionId:chosen.id,...(chosen.id===plan.id?{}:{changePolicy:"period_boundary" as const})};
    const billing:VerifiedBillingFact={...f.billing,orderId,revisionId,remoteSubscriptionId,remoteItemId:itemId,providerPlanId:chosen.providerPlanId,
      amountMinor:chosen.amountMinor,invoiceRef:id(),periodStart:due,periodEnd:new Date(due.getTime()+30*86400000)};
    const reference=id(),sessionId=withSession?await f.tx(t=>openCheckout(t,order,revisionId,new Date(Date.now()+3600000))):undefined;
    const attempt={reference,...(sessionId?{sessionId}:{})};
    if(withSession)await f.tx(t=>bindBillingAttempt(t,target,billing,attempt));
    const capture={...f.capture,reference,revisionId,amountMinor:chosen.amountMinor,captureId:id(),factKey:id(),capturedAt:new Date()};
    return {kind:"renewal" as const,target,policy:f.policy,evidence:{kind:"capture" as const,billing,capture,attempt}};
  };
  return {plan,subscriptionId,remoteSubscriptionId,due,makeBill};
}

test("T20 installed native trial missed first collection, exact replay and stale failure",async()=>scenario(async f=>{
  const trial=await installedNativeTrial(f),bill=await trial.makeBill();
  const disposition=async()=>(await f.sql("SELECT collection_state FROM @billing_occurrences WHERE invoice_ref=$1",[bill.evidence.billing.invoiceRef])).rows[0]?.collection_state;
  const freeInvoice=id(),freeEvent=id(),created=Math.floor(Date.now()/1000);
  await f.sql("UPDATE @subscriptions SET next_reconcile_at=now()+interval '1 hour' WHERE id=$1",[trial.subscriptionId]);
  f.setRead(async()=>({kind:"none"}));
  expect(await f.signed("invoice.paid",{object:"invoice",id:freeInvoice,created,livemode:false,customer:f.billing.remoteCustomerId,
    status:"paid",currency:"usd",amount_paid:0,amount_due:0,billing_reason:"subscription_create",
    parent:{type:"subscription_details",subscription_details:{subscription:trial.remoteSubscriptionId,metadata:{reference:f.reference}}}},freeEvent)).toBe(200);
  await f.sweep();
  expect(await f.financial()).toMatchObject({payments:0,receipts:0,cases:0});
  expect((await f.sql("SELECT state FROM @webhook_events WHERE event_id=$1",[freeEvent])).rows[0].state).toBe("failed");
  await f.reopen();await f.sql("UPDATE @subscriptions SET next_reconcile_at=$2 WHERE id=$1",[trial.subscriptionId,trial.due]);
  f.setRead(async()=>bill);
  // Missed webhook: scheduled lookup must collect against the confirmed native item.
  await f.sweep();
  expect(await f.financial()).toMatchObject({payments:1,receipts:1,cases:0});
  expect(await disposition()).toBe("paid");
  const paid=(await f.sql("SELECT state,paid_from,paid_through FROM @subscriptions WHERE id=$1",[trial.subscriptionId])).rows[0];
  expect(paid).toEqual({state:"active",paid_from:trial.due,paid_through:bill.evidence.billing.periodEnd});
  await f.reopen();const replay=await f.deliver(bill.evidence.billing.invoiceRef,id(),false,trial.remoteSubscriptionId);
  await f.sweep();expect((await f.state(replay)).state).toBe("processed");
  expect(await disposition()).toBe("paid");
  f.setRead(async()=>({kind:"renewal",target:bill.target,policy:f.policy,evidence:{kind:"failure",billing:{...bill.evidence.billing,collection:"failed"},effectiveAt:trial.due}}));
  await f.reopen();const stale=await f.deliver(bill.evidence.billing.invoiceRef,id(),false,trial.remoteSubscriptionId);await f.sweep();
  expect((await f.state(stale)).state).toBe("processed");
  expect(await disposition()).toBe("paid");
  expect(await f.financial()).toMatchObject({payments:1,receipts:1,cases:0});
  expect((await f.sql("SELECT state,paid_from,paid_through FROM @subscriptions WHERE id=$1",[trial.subscriptionId])).rows[0]).toEqual(paid);
}));

test("T23 installed concurrent paid trial upgrades retain both captures and one selected receipt",async()=>scenario(async f=>{
  const trial=await installedNativeTrial(f);
  // Two independently approved upgrades of the same original native trial.
  const revisions=await Promise.all([2,3].map(revision=>f.tx(t=>persistPlanRevision(t,{...f.scope,accountId:f.binding.accountId,
    planKey:trial.plan.planKey,revision,providerPlanId:id(),amountMinor:BigInt(revision)*1000n,currency:"USD",interval:"month",
    productRevision:"up-"+revision,features:["upgrade-"+revision]}))));
  const [a,b]=await Promise.all(revisions.map(plan=>trial.makeBill(plan,true)));
  if(!a||!b)throw Error("Expected two paid orders");
  // Suppress ordinary due polling before the signed arrivals; the installed runner owns their race.
  await f.sql("UPDATE @subscriptions SET next_reconcile_at=now()+interval '1 hour' WHERE id=$1",[trial.subscriptionId]);
  const bills=new Map([[a.evidence.billing.invoiceRef,a],[b.evidence.billing.invoiceRef,b]]);
  const events=await Promise.all([a,b].map(x=>f.deliver(x.evidence.billing.invoiceRef,id(),false,trial.remoteSubscriptionId)));
  let index=0;
  f.setRead(async()=>bills.get(f.reads.at(-1)!)??[a,b][index++%2]!);
  await Promise.all([f.sweep(),f.sweep()]);
  await f.reopen();await f.sweep();
  const inbox=await Promise.all(events.map(e=>f.state(e)));
  expect(inbox.map(e=>e.state).sort()).toEqual(["processed","review"]);
  expect(await f.financial()).toMatchObject({payments:2,receipts:1,cases:1});
  const paid=(await f.sql("SELECT amount_minor FROM @payments WHERE status='succeeded' ORDER BY amount_minor")).rows;
  expect(paid.map(r=>r.amount_minor)).toEqual(["2000","3000"]);
  const rows=(await f.sql("SELECT collection_state FROM @billing_occurrences WHERE subscription_id=$1 ORDER BY collection_state",[trial.subscriptionId])).rows;
  expect(rows.map(r=>r.collection_state)).toEqual(["paid","review"]);
  expect((await f.sql("SELECT kind,state,assigned_to FROM @adjustment_cases")).rows).toEqual([{kind:"surplus_payment",state:"open",assigned_to:f.policy.assignee}]);
  const converted=(await f.sql("SELECT facts FROM @subscription_events WHERE subscription_id=$1 AND kind='trial_converted'",[trial.subscriptionId])).rows;
  expect(converted).toHaveLength(1);
  const winner=revisions.find(p=>p.id===converted[0].facts.planRevisionId)!;
  expect((await list(f.db,f.owner)).features).toContain(winner.features[0]);
  const before=await f.financial();
  for(const x of [a,b]){
    await f.reopen();await f.deliver(x.evidence.billing.invoiceRef,id(),false,trial.remoteSubscriptionId);await f.sweep();
  }
  expect(await f.financial()).toEqual(before);
}));

test("T24 installed qualified history overlaps external refund with open dispute and rejects unqualified notification",async()=>scenario(async f=>{
  const orderId=await f.tx(t=>createOrder(t,f.owner,id())),order={...f.owner,orderId};
  const revisionId=await f.tx(t=>approveRevision(t,order,{mode:"credits",amountMinor:100n,currency:"USD",terms:{units:"100",reverseUnits:true}}));
  const sessionId=await f.tx(t=>openCheckout(t,order,revisionId,new Date(Date.now()+3600000)));
  const dispatch=await f.tx(t=>claimCheckout(t,{...order,sessionId,binding:f.binding,credentialVersion:1}));
  if(dispatch.kind!=="dispatch")throw Error("Expected credit dispatch");
  const captureId=id(),intent=id();
  await f.sql("UPDATE @provider_transactions SET remote_intent_id=$2 WHERE id=$1",[dispatch.claim.attemptId,intent]);
  f.setMoneyReader(async terms=>{
    const scope={provider:"stripe",merchantRef:f.binding.merchantRef,environment:"test",apiVersion:"2025-03-31.basil"} as const;
    expect(terms.target.attemptId).toBe(dispatch.claim.attemptId);
    return {scope,region:"US",method:"card",async verifyPayment(){
      const at=Date.now();return {observations:[{...scope,reference:dispatch.reference,resource:"payment",source:"api_read",schemaVersion:1,
        observedAt:at,effectiveAt:at,ids:{charge:captureId,payment:captureId,intent,customer:f.billing.remoteCustomerId},outcome:"verified_success",reason:"confirmed",nextAction:"none",
        amount:{kind:"canonical_money",amountMinor:100n,currency:"USD"}}]};
    }};
  });
  expect(await f.observe({...order,sessionId,attemptId:dispatch.claim.attemptId})).toBe("applied");
  const payment=(await f.sql("SELECT id FROM @payments WHERE capture_id=$1",[captureId])).rows[0];
  expect(payment).toBeDefined();
  expect(await f.tx(t=>creditBalance(t,f.owner))).toMatchObject({available:100n,held:0n});
  const before=await f.financial(),at=new Date(),deadline=new Date(at.getTime()+600000);
  const dispute:CaseEvidence={providerId:id(),revision:"1",kind:"dispute",state:"open",accountId:f.binding.accountId,provider:"stripe",
    merchantRef:f.binding.merchantRef,captureId,amountMinor:40n,currency:"USD",source:"lookup",evidenceRef:"synthetic-dispute",
    verifiedAt:at,assignedTo:"review",deadline,nextCheck:new Date(at.getTime()+300000),actorRef:"review",destination:"synthetic",resolution:null};
  const external:CaseEvidence={...dispute,providerId:id(),kind:"external_refund",state:"lost",amountMinor:25n,resolution:"confirmed",evidenceRef:"synthetic-refund"};
  // A signed unqualified adjustment is not authority to mutate money or acknowledge supported work.
  expect(await f.signed("charge.dispute.created",{object:"dispute",id:dispute.providerId,created:Math.floor(at.getTime()/1000),livemode:false,charge:captureId,payment_intent:intent,amount:40,currency:"usd",status:"needs_response",evidence_details:{due_by:Math.floor(deadline.getTime()/1000)}})).toBe(400);
  expect(await f.financial()).toEqual(before);
  const refundEvent=id();
  expect(await f.signed("refund.updated",{object:"refund",id:external.providerId,created:Math.floor(at.getTime()/1000),
    livemode:false,charge:captureId,payment_intent:intent,amount:25,currency:"usd",status:"succeeded",
    metadata:{reference:dispatch.reference}},refundEvent)).toBe(200);
  expect(await f.financial()).toEqual(before);
  let records:CaseEvidence[]=[dispute,external],pages=0,caseReads=0;
  const win:CaseEvidence={...dispute,revision:"2",state:"won",resolution:"won",verifiedAt:new Date()};
  f.setHistory({async readPage(input){
    expect(input.binding).toEqual(f.binding);expect(input.credentialVersion).toBe(1);pages++;
    return {kind:"page",records,nextCursor:null,coveredThrough:new Date()};
  },async readCase(input){
    expect(input.binding).toEqual(f.binding);expect(input.credentialVersion).toBe(1);
    expect(input.providerId).toBe(dispute.providerId);expect(input.captureId).toBe(captureId);
    caseReads++;return {kind:"evidence",evidence:win};
  }});
  await f.restart();await f.reopen();await f.sweep();
  expect(pages).toBe(1);
  expect((await f.sql("SELECT state FROM @webhook_events WHERE event_id=$1",[refundEvent])).rows[0].state).toBe("review");
  expect(await f.tx(t=>creditBalance(t,f.owner))).toMatchObject({available:0n,held:75n});
  expect((await f.sql("SELECT kind,state,assigned_to,deadline FROM @adjustment_cases ORDER BY kind")).rows).toEqual([
    {kind:"dispute",state:"open",assigned_to:f.policy.assignee,deadline},
    {kind:"external_refund",state:"lost",assigned_to:f.policy.assignee,deadline}]);
  expect((await f.sql("SELECT status,amount_minor FROM @refunds WHERE payment_id=$1",[payment.id])).rows).toEqual([{status:"succeeded",amount_minor:"25"}]);
  expect((await f.sql("SELECT count(*)::int AS n FROM @refund_assessments WHERE payment_id=$1",[payment.id])).rows[0].n).toBe(1);
  const financial=await f.financial(),receipt=(await f.sql("SELECT id FROM @purchase_receipts WHERE payment_id=$1",[payment.id])).rows;
  // Restart, replay the exact page, then import the authoritative dispute win.
  await f.sql("UPDATE @job_leases SET lease_until=now()-interval '1 second',started_at=now()-interval '1 hour' WHERE job_key LIKE 'coverage:%'");
  await f.reopen();await f.restart();await f.sweep();
  expect(await f.financial()).toEqual(financial);
  // A changed existing case requires an independently claimed case-specific API read.
  // Listing alone cannot advance an already imported dispute revision.
  await f.sql("UPDATE @adjustment_cases SET next_reconcile_at=now()-interval '1 minute' WHERE kind='dispute'");
  await f.reopen();await f.sweep();
  expect(caseReads).toBe(1);
  expect(await f.tx(t=>creditBalance(t,f.owner))).toMatchObject({available:75n,held:0n});
  records=[win,external];
  expect((await f.sql("SELECT id FROM @purchase_receipts WHERE payment_id=$1",[payment.id])).rows).toEqual(receipt);
  expect((await f.sql("SELECT count(*)::int AS n FROM @audit_logs WHERE action='case.import'")).rows[0].n).toBeGreaterThanOrEqual(3);
  expect(await f.financial()).toMatchObject({payments:1,receipts:1,cases:2});
  // Principal remaining after an imported refund is exactly 75; over-reservation is rejected.
  const scope={...f.owner,paymentId:payment.id};
  const reservation={...scope,businessKey:id(),currency:"USD",reverseUnits:true,reason:"test",actorRef:"review",destination:"synthetic"};
  await expect(f.tx(t=>reserveRefund(t,{...reservation,amountMinor:76n}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  expect(await f.tx(t=>reserveRefund(t,{...reservation,businessKey:id(),amountMinor:75n}))).toMatchObject({amount_minor:"75",status:"pending"});
}));

test("F30 bounded mixed pressure with continuing arrivals and a live contended invoice",async()=>scenario(async f=>{
  const held=id(),remote=id(),peer=id();
  await f.sql("INSERT INTO @subscriptions (id,project_id,environment,customer_id,account_id,plan_key,plan_revision_id,remote_id,paid_from,paid_through,auto_renew,state,lease_owner,lease_until) SELECT $1,project_id,environment,customer_id,account_id,plan_key,plan_revision_id,$2,paid_from,paid_through,false,'canceled',$3,now()+interval '10 minutes' FROM @subscriptions WHERE id=$4",[held,remote,peer,f.subscriptionId]);
  const busy=await f.deliver(id(),id(),false,remote);
  await f.sql("UPDATE @webhook_events SET next_reconcile_at=now()-interval '10 minutes' WHERE id=$1",[busy]);
  const event=await f.deliver();let peakWaiting=0,peakActive=0;
  const polls=setInterval(()=>{const p=f.poolPressure();peakWaiting=Math.max(peakWaiting,p.waiting);peakActive=Math.max(peakActive,p.total-p.idle);},5);
  const samples:unknown[]=[];let arrivals=2,processed=0;
  const wall=performance.now();
  try{
    for(let round=0;round<5;round++){
      const started=performance.now(),p=await capacityPurchase(f.h,"slice3_correction",f.db,f.scope,f.owner.customerId);
      f.setMoneyReader(async terms=>{
        expect(terms.target.attemptId).toBe(p.dispatch.claim.attemptId);
        const scope={provider:"stripe",merchantRef:p.fact.binding.merchantRef,environment:"test",apiVersion:"2025-03-31.basil"} as const;
        return {scope,region:"US",method:"card",async verifyPayment(){const at=Date.now();return {observations:[{
          ...scope,reference:p.dispatch.reference,resource:"payment",source:"api_read",schemaVersion:1,observedAt:at,effectiveAt:at,
          ids:{charge:p.fact.captureId,payment:p.fact.captureId,intent:terms.remoteIntentId!},outcome:"verified_success",reason:"confirmed",
          nextAction:"none",amount:{kind:"canonical_money",amountMinor:100n,currency:"USD"}}]};}};
      });
      await f.sql("UPDATE @provider_transactions SET next_reconcile_at=now()-interval '1 minute',remote_intent_id=$2 WHERE id=$1",[p.dispatch.claim.attemptId,"pi_"+p.dispatch.claim.attemptId]);
      await f.sql("UPDATE @payments SET next_reconcile_at=now()-interval '1 minute' WHERE attempt_id=$1",[p.dispatch.claim.attemptId]);
      await f.sql("INSERT INTO @subscriptions (id,project_id,environment,customer_id,plan_key,state,trial_terms,trial_start,trial_end,auto_renew) VALUES($1,$2,'test',$3,$4,'trialing','{}',now()-interval '2 days',now()-interval '1 day',false)",[id(),f.scope.projectId,f.owner.customerId,"pressure-"+round]);
      await f.sql("INSERT INTO @privacy_diagnostics VALUES ($1,$2,'test',now()-interval '3 days',now()-interval '2 days',$3,$4)",[id(),f.scope.projectId,id(),Buffer.from("synthetic")]);
      // Independent connections contend for the four-client pool while arrivals and repair coexist.
      const [report,arrival]=await Promise.all([f.sweep(15000),f.deliver(),...Array.from({length:6},()=>f.tx(t=>t.readClockTimestamp()))]);
      arrivals+=4;processed+=report.processed;
      expect(report.acquired).toBe(true);
      expect(report.processed+report.skipped+report.deferred+(report.coverageCounts?.processed??0)).toBeLessThanOrEqual(25);
      expect(report.byClass.money.healed).toBeGreaterThanOrEqual(1);
      expect(report.byClass.subscriptions.healed).toBeGreaterThanOrEqual(1);
      expect(report.byClass.cleanup.healed).toBeGreaterThanOrEqual(1);
      expect(report.remaining).not.toBeNull();
      expect((await f.sql("SELECT lease_owner FROM @subscriptions WHERE id=$1",[held])).rows[0].lease_owner).toBe(peer);
      samples.push({round,arrivals,processed,remaining:report.remaining,oldestAgeMs:report.backlogAgeMs,latencyMs:performance.now()-started,
        sweepMs:report.durationMs,deadlineMarginMs:30000-report.durationMs,classes:report.byClass,arrival:(await f.state(arrival)).state,pressure:f.poolPressure()});
      await f.reopen();
    }
    expect((await f.state(event)).state).toBe("processed");
    expect((await f.state(busy)).state).toBe("pending");
    expect(await f.financial()).toMatchObject({payments:6,receipts:6,cases:0});
    expect((await f.sql("SELECT count(*)::int AS n FROM @subscriptions WHERE plan_key LIKE 'pressure-%' AND state='expired'")).rows[0].n).toBe(5);
    const elapsedMs=performance.now()-wall;
    console.info(JSON.stringify({F30:{samples,elapsedMs,arrivalRatePerSec:arrivals*1000/elapsedMs,repairRatePerSec:processed*1000/elapsedMs,
      peakWaiting,peakActive,peakRssKiB:process.resourceUsage().maxRSS,pressure:"six independent transaction arrivals per sweep",financial:await f.financial()}}));
  }finally{clearInterval(polls);}
}),60000);

test("C7 account cooldown and genuine read failures consume only actual reads",async()=>scenario(async f=>{
  const limited=await f.deliver(),waiting=await f.deliver();
  await f.sql("UPDATE @webhook_events SET next_reconcile_at=CASE WHEN id=$1 THEN now()-interval '2 minutes' ELSE now()-interval '1 minute' END",[limited]);
  f.setRead(async()=>({kind:"rate_limited",retryAfterMs:60000}));await f.sweep();
  expect(f.reads).toHaveLength(1);
  const metadata=async(event:string)=>(await f.sql("SELECT state,attempts,next_reconcile_at,last_error_code FROM @webhook_events WHERE id=$1",[event])).rows[0];
  expect(await metadata(limited)).toMatchObject({state:"failed",attempts:1,last_error_code:"unresolved"});
  const before=await metadata(waiting);expect(before).toMatchObject({state:"pending",attempts:0,last_error_code:null});
  const accountKey=resourceKey(f.binding.accountId,"account","");
  const cooldown=(await f.sql("SELECT lease_until FROM @job_leases WHERE job_key=$1 AND lease_until>now()",[accountKey])).rows;
  expect(cooldown).toHaveLength(1);
  await f.restart();await f.sweep();
  expect(f.reads).toHaveLength(1);expect(await metadata(waiting)).toEqual(before);
  expect((await f.sql("SELECT lease_until FROM @job_leases WHERE job_key=$1 AND lease_until>now()",[accountKey])).rows).toEqual(cooldown);
  await f.reopen();f.setRead(async()=>{throw Error("synthetic provider outage");});await f.sweep();
  expect(f.reads).toHaveLength(2);expect(await metadata(waiting)).toMatchObject({state:"failed",attempts:1,last_error_code:"unresolved"});
  expect(await f.financial()).toMatchObject({payments:0,receipts:0,cases:0});
}));

test("C6 cancellation completion crossing its command lease while blocked rolls back",async()=>scenario(async f=>{
  expect(await cancelSubscription(f.db,{owner:f.owner,subscriptionId:f.subscriptionId,commandKey:id(),correlationId:id(),actor:"operator",reason:"test",mode:"immediate"},
    {supportsImmediateCancellation:true,async send(){throw Error("lost reply");},async verify(){return null;}})).toBe("pending");
  await f.sql("UPDATE @subscriptions SET state='canceled',auto_renew=false,next_reconcile_at=NULL WHERE id=$1",[f.subscriptionId]);
  await f.sql("UPDATE @idempotency_keys SET next_reconcile_at=now()-interval '10 minutes' WHERE operation_kind='subscription.cancel'");
  const blocker=await f.h.connect();
  let release:Promise<void>|undefined;
  try{
    f.setCancellation(async()=>{
      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM slice3_correction.customers WHERE id=$1 FOR UPDATE",[f.owner.customerId]);
      const pid=(await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const due=(await f.sql("UPDATE @idempotency_keys SET lease_until=clock_timestamp()+interval '500 milliseconds' WHERE operation_kind='subscription.cancel' RETURNING lease_until")).rows[0].lease_until;
      release=(async()=>{
        try{
          await expect.poll(async()=>(await f.sql("SELECT 1 FROM pg_stat_activity WHERE $1=any(pg_blocking_pids(pid))",[pid])).rowCount,{timeout:3000}).toBeGreaterThan(0);
          await expect.poll(async()=>(await f.sql("SELECT clock_timestamp()>$1 AS expired",[due])).rows[0].expired,{timeout:3000}).toBe(true);
        }finally{await blocker.query("ROLLBACK");}
      })();
      const at=new Date();return {kind:"revoked_immediately",accountId:f.binding.accountId,remoteSubscriptionId:f.billing.remoteSubscriptionId,revokedAt:at,effectiveAt:at};
    });
    const report=await f.sweep();await release;
    expect(report.byClass.subscriptions.error).toBe("partial_failure");
    expect((await f.sql("SELECT state FROM @idempotency_keys WHERE operation_kind='subscription.cancel'")).rows[0].state).toBe("pending");
    expect((await f.sql("SELECT revoked_at FROM @subscriptions WHERE id=$1",[f.subscriptionId])).rows[0].revoked_at).toBeNull();
    expect(await f.tx(t=>subscriptionBacklog(t,f.scope))).toMatchObject({remaining:1});
  }finally{await release;await f.h.close(blocker);}
  await f.reopen();f.setCancellation(async()=>{const at=new Date();return {kind:"revoked_immediately",accountId:f.binding.accountId,remoteSubscriptionId:f.billing.remoteSubscriptionId,revokedAt:at,effectiveAt:at};});
  await f.sweep();expect((await f.sql("SELECT state FROM @idempotency_keys WHERE operation_kind='subscription.cancel'")).rows[0].state).toBe("completed");
}));

test("C7 resource taken during account admission rotates the unsent claim",async()=>scenario(async f=>{
  const event=await f.deliver(),key=resourceKey(f.binding.accountId,"account","");
  await f.sql("INSERT INTO @job_leases (id,project_id,environment,job_key) VALUES($1,$2,'test',$3)",[id(),f.scope.projectId,key]);
  const blocker=await f.h.connect(),peer=id();
  let sweep:ReturnType<typeof f.sweep>|undefined;
  const original=(await f.sql("SELECT next_reconcile_at FROM @webhook_events WHERE id=$1",[event])).rows[0].next_reconcile_at;
  try{
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM slice3_correction.job_leases WHERE job_key=$1 FOR UPDATE",[key]);
    const pid=(await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    sweep=f.sweep();
    await expect.poll(async()=>(await f.sql("SELECT 1 FROM pg_stat_activity WHERE $1=any(pg_blocking_pids(pid))",[pid])).rowCount,{timeout:3000}).toBeGreaterThan(0);
    await f.sql("UPDATE @subscriptions SET lease_owner=$2,lease_until=now()+interval '1 minute',generation=generation+1 WHERE id=$1",[f.subscriptionId,peer]);
  }finally{await blocker.query("ROLLBACK");await f.h.close(blocker);}
  const report=await sweep;
  expect(report?.byClass.inbox).toMatchObject({deferred:1,error:"unavailable"});
  expect((await f.sql("SELECT state,attempts,next_reconcile_at,lease_owner FROM @webhook_events WHERE id=$1",[event])).rows[0])
    .toEqual({state:"pending",attempts:0,next_reconcile_at:original,lease_owner:null});
  expect(f.reads).toHaveLength(0);
  expect(await f.financial()).toMatchObject({payments:0,receipts:0,cases:0});
}));
