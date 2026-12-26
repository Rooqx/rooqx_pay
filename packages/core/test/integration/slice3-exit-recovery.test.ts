import { expect, test } from "vitest";
import { Pool } from "pg";
import { sql as statement } from "kysely";
import { capacityPurchase } from "./capacity-purchase-fixture";
import { dueBacklog, dueBacklogStatement, dueCandidates } from "../../src/orchestration/reconciliation/due";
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
import { persistPlanRevision, startTrial, bindBillingAttempt, readSubscriptionLifecycle, type VerifiedBillingFact, type BillingTarget } from "../../src/domain/subscriptions";
import { check, list } from "../../src/domain/entitlements";
import type { VerifiedObservation } from "../../src/domain/settlement";

import { createHmac } from "node:crypto";
import { claimCheckout } from "../../src/domain/checkout/attempts";
import { stripe } from "../../src/infra/providers/stripe";
import { cancelSubscription, type VerifiedCancellationOutcome } from "../../src/domain/subscriptions";
import { acquireLease, releaseLease, resourceKey } from "../../src/orchestration/reconciliation/leases";
import { installedCleanup } from "../../src/orchestration/reconciliation/cleanup-installed";
import type { ResolvePaymentReader } from "../../src/orchestration/reconciliation/payment";
import { claimSubscriptionRecovery, releaseSubscriptionRecovery, type SubscriptionLookupOutcome } from "../../src/domain/subscriptions/recovery";
import { finishPendingCancellation, reservePendingCancellationRecovery } from "../../src/domain/subscriptions/cancellations";
import type { QualifiedSubscriptionReader } from "../../src/orchestration/reconciliation/subscriptions";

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
    const qualifiedReads:Pick<Parameters<QualifiedSubscriptionReader["lookup"]>[0],"binding"|"credentialVersion"|"subscriptionId"|"remoteSubscriptionId">[]=[];
    let transport:"absent"|"lookup"|"full"="full";
    const cancellations:string[]=[];
    const deliveryKeys:string[]=[];
    let resolvePayment:ResolvePaymentReader=async()=>{throw Error("unexpected money read");};
    let cancellationOutcome:()=>Promise<VerifiedCancellationOutcome|null>=async()=>{
      const at=new Date();return {kind:"revoked_immediately",accountId:binding.accountId,remoteSubscriptionId,revokedAt:at,effectiveAt:at};
    };
    let history:Parameters<typeof slice2Runtime>[2]["qualifiedCaseHistory"];
    const makeRuntime=()=>slice2Runtime(db,scope,{policy,cleanup,...(history?{qualifiedCaseHistory:history}:{}),resolvePayment:(terms,budget)=>resolvePayment(terms,budget),
      destinations:new Map([["synthetic",async d=>{deliveryKeys.push(d.deliveryKey);}]]),paused:()=>false,
      ...(transport==="absent"?{}:{subscriptionReader:{async lookup(input){
        reads.push(input.invoiceId);qualifiedReads.push({binding:input.binding,credentialVersion:input.credentialVersion,
          subscriptionId:input.subscriptionId,remoteSubscriptionId:input.remoteSubscriptionId});return read();},
        ...(transport==="full"?{async verifyCancellation(input:Parameters<NonNullable<QualifiedSubscriptionReader["verifyCancellation"]>>[0]){
          expect(input.binding).toEqual(binding);expect(input.credentialVersion).toBe(1);
          expect(input.target.remoteSubscriptionId).toBe(remoteSubscriptionId);
          cancellations.push(input.target.reference);
          return cancellationOutcome();
        }}:{})}})});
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
    async function deliver(invoice=billing.invoiceRef,eventId=id(),unsupported=false,remote=remoteSubscriptionId,customer=remoteCustomerId,amount=1000){
      const created=Math.floor(Date.now()/1000);
      const object=unsupported?{object:"customer",id:remoteCustomerId,livemode:false}:
        {object:"invoice",id:invoice,created,livemode:false,customer,status:"paid",currency:"usd",amount_paid:amount,
          amount_due:amount,billing_reason:"subscription_cycle",parent:{type:"subscription_details",subscription_details:{subscription:remote,metadata:{reference}}}};
      expect(await signed(unsupported?"customer.updated":"invoice.paid",object,eventId)).toBe(200);
      return (await sql("SELECT id FROM @webhook_events WHERE envelope->>'eventId'=$1",[eventId])).rows[0].id as string;
    }
    const sweep=(requestMs=5000)=>runtime.sweep({deadline:Date.now()+Math.max(15000,requestMs*2),requestMs,reserveMs:1000});
    const state=async(eventId:string)=>(await sql("SELECT state,attempts,generation,last_error_code FROM @webhook_events WHERE id=$1",[eventId])).rows[0];
    const financial=async()=>(await sql("SELECT (SELECT count(*)::int FROM @payments WHERE status='succeeded') payments,(SELECT count(*)::int FROM @purchase_receipts) receipts,(SELECT count(*)::int FROM @hook_deliveries) deliveries,(SELECT count(*)::int FROM @adjustment_cases) cases")).rows[0];
    const schedule=async()=>(await sql("SELECT state,attempts,generation,paid_through,next_reconcile_at,last_error_code FROM @subscriptions WHERE id=$1",[subscriptionId])).rows[0];
    return {h,db,tx,sql,scope,owner,binding,subscriptionId,billing,capture,evidence,reference,policy,plan,reads,qualifiedReads,remoteSubscriptionId,cancellations,deliver,sweep,state,financial,schedule,reopen,
      signed,setTransport:(mode:typeof transport)=>{transport=mode;},setHistory:(reader:typeof history)=>{history=reader;},poolPressure:()=>({total:pool.totalCount,idle:pool.idleCount,waiting:pool.waitingCount}),observe:(target:Parameters<typeof runtime.observe>[0])=>runtime.observe(target,Date.now()+10000,new AbortController().signal),restart:async()=>{await runtime.close();runtime=makeRuntime();},setCancellation:(fn:typeof cancellationOutcome)=>{cancellationOutcome=fn;},loseInboxAck:()=>{dropAck=true;},lostAcks:()=>lostAcks,setRead:(fn:typeof read)=>{read=fn;},setMoneyReader:(fn:ResolvePaymentReader)=>{resolvePayment=fn;},close:async()=>{await runtime.close();await Promise.all([db.close(),worker.close()]);await Promise.all([pool.end(),workerPool.end()]);}};
}


// Synthetic lookups exercise installed routing, not live provider permission or a host reader.
test("E1 scheduled historical lookup then a distinct signed invoice after normal spacing",async()=>scenario(async f=>{
  await f.sql("UPDATE @subscriptions SET paid_from=now()-interval '1 day',paid_through=now()+interval '1 day' WHERE id=$1",[f.subscriptionId]);
  const old=f.plan,baseline=await f.schedule();
  const latest=await f.tx(t=>persistPlanRevision(t,{...f.scope,accountId:f.binding.accountId,planKey:old.planKey,revision:2,
    providerPlanId:id(),amountMinor:3000n,currency:"USD",interval:"month",productRevision:"new",features:["new"]}));
  const intervals=[["2024-01-31","2024-02-29"],["2024-02-29","2024-03-31"],["2024-04-10","2024-05-10"]] as const;
  const bills:Extract<SubscriptionLookupOutcome,{kind:"renewal"}>[]=[];
  for(const [start,end] of intervals){
    const orderId=await f.tx(t=>createOrder(t,f.owner,id()));
    const revisionId=await f.tx(t=>approveRevision(t,{...f.owner,orderId},{mode:"subscription",amountMinor:old.amountMinor,currency:old.currency,
      terms:{planKey:old.planKey,planRevisionId:old.id,planRevision:old.revision,productRevision:old.productRevision,features:old.features,billingInterval:old.interval}}));
    const reference=id();
    const bill:SubscriptionLookupOutcome={kind:"renewal",target:{...f.evidence.target,orderId,revisionId},policy:f.policy,evidence:{kind:"capture",
      billing:{...f.billing,orderId,revisionId,invoiceRef:id(),periodStart:new Date(start),periodEnd:new Date(end)},
      capture:{...f.capture,reference,revisionId,captureId:id(),factKey:id()},attempt:{reference}}};
    bills.push(bill);f.setRead(async()=>bill);
    // First one is scheduled recovery; following invoices traverse authenticated intake.
    if(bills.length===1){await f.sql("UPDATE @subscriptions SET next_reconcile_at=now()-interval '1 minute' WHERE id=$1",[f.subscriptionId]);await f.sweep();
      expect(await f.schedule()).toMatchObject({attempts:1,next_reconcile_at:baseline.paid_through,last_error_code:null});
      expect(f.reads).toEqual([undefined]);}
    else{await new Promise(resolve=>setTimeout(resolve,3500));await f.restart();const ev=await f.deliver(bill.evidence.billing.invoiceRef);await f.sweep();expect((await f.state(ev)).state).toBe("processed");}
  }
  const actual=(await f.sql("SELECT b.plan_revision_id,b.period_start,b.period_end,r.amount_minor,b.collection_state FROM @billing_occurrences b JOIN @order_revisions r ON r.id=b.revision_id ORDER BY b.period_start")).rows;
  expect(actual.map(x=>[x.plan_revision_id,x.period_start.toISOString().slice(0,10),x.period_end.toISOString().slice(0,10),x.amount_minor,x.collection_state]))
    .toEqual(intervals.map(([a,b])=>[old.id,a,b,"1000","paid"]));
  const sub=(await f.sql("SELECT plan_revision_id,paid_through FROM @subscriptions WHERE id=$1",[f.subscriptionId])).rows[0];
  expect(sub.plan_revision_id).toBe(old.id);expect(sub.paid_through).toEqual(baseline.paid_through);expect(sub.plan_revision_id).not.toBe(latest.id);
  expect(await f.financial()).toMatchObject({payments:3,receipts:3,cases:0});
  const before=await f.financial();
  for(const b of bills){f.setRead(async()=>b);await new Promise(resolve=>setTimeout(resolve,3500));const ev=await f.deliver(b.evidence.billing.invoiceRef);await f.sweep();expect((await f.state(ev)).state).toBe("processed");}
  expect(await f.financial()).toEqual(before);
  expect(f.reads).toHaveLength(6);
}));


test.each(["account","subscription"] as const)("E1 busy %s leaves original recovery checkpoint and rotates unrelated work",async kind=>scenario(async f=>{
  const peer=await acquireLease(f.db,f.scope,resourceKey(f.binding.accountId,kind,kind==="account"?"":f.billing.remoteSubscriptionId),60000,0);
  expect(peer).toBeTruthy();
  await f.sql("UPDATE @subscriptions SET next_reconcile_at=now()-interval '3 minutes',last_error_code='unresolved' WHERE id=$1",[f.subscriptionId]);
  const otherAccount=id();
  await insert(f.h.client,"slice3_correction","merchant_provider_accounts",{id:otherAccount,project_id:f.scope.projectId,environment:"test",merchant_ref:id(),provider:"stripe",verified_at:new Date()});
  await insert(f.h.client,"slice3_correction","credential_versions",{id:id(),project_id:f.scope.projectId,environment:"test",account_id:otherAccount,purpose:"api",version:1,source:"environment",activated_at:new Date()});
  const otherPlan=await f.tx(t=>persistPlanRevision(t,{...f.scope,accountId:otherAccount,planKey:"unrelated",revision:1,providerPlanId:id(),amountMinor:1000n,currency:"USD",interval:"month",productRevision:"v1",features:[]}));
  const other=id();
  await insert(f.h.client,"slice3_correction","subscriptions",{id:other,project_id:f.scope.projectId,environment:"test",customer_id:f.owner.customerId,account_id:otherAccount,plan_key:otherPlan.planKey,plan_revision_id:otherPlan.id,remote_id:id(),paid_from:new Date(Date.now()-86400000),paid_through:new Date(Date.now()+86400000),auto_renew:true,state:"active",next_reconcile_at:new Date(Date.now()-60000)});
  const before=await f.schedule();
  const report=await f.sweep();
  const after=await f.schedule();
  expect(f.reads).toHaveLength(0);
  expect(after).toEqual({...before,generation:(BigInt(before.generation)+1n).toString()});
  expect(report.byClass.subscriptions.deferred).toBe(1);
  // The older blocked row stays due but must not starve another account.
  f.setRead(async()=>({kind:"none"}));await f.sweep();
  expect(f.reads).toHaveLength(1);
  expect((await f.sql("SELECT attempts FROM @subscriptions WHERE id=$1",[other])).rows[0].attempts).toBe(1);
  expect(await releaseLease(f.db,peer!)).toBe(true);
  await new Promise(resolve=>setTimeout(resolve,3500));
  f.setRead(async()=>f.evidence);
  await f.sweep();
  expect(f.reads).toHaveLength(2);
  expect(await f.financial()).toMatchObject({payments:1,receipts:1});
}));

test.each(["rate_limit","transport","credential"] as const)("E1 actual verification gap %s retains bounded retry policy",async kind=>scenario(async f=>{
  await f.sql("UPDATE @subscriptions SET next_reconcile_at=now()-interval '1 minute' WHERE id=$1",[f.subscriptionId]);
  if(kind==="credential")await f.sql("UPDATE @credential_versions SET revoked_at=now() WHERE account_id=$1",[f.binding.accountId]);
  f.setRead(async()=>{if(kind==="rate_limit")return {kind:"rate_limited",retryAfterMs:60000};throw Error("synthetic transport failure");});
  const before=await f.schedule();
  await f.sweep();
  const after=await f.schedule();
  if(kind==="credential"){
    expect(after).toEqual({...before,generation:(BigInt(before.generation)+1n).toString()});
  }else{
    expect(after.attempts).toBe(before.attempts+1);
    expect(after.next_reconcile_at.getTime()).toBeGreaterThan(Date.now());
    expect(after.last_error_code).toBe(kind==="rate_limit"?"rate_limited":"unresolved");
  }
  expect(f.reads).toHaveLength(kind==="credential"?0:1);
  if(kind==="rate_limit"){
    const event=await f.deliver();
    await f.restart();await f.sweep();
    expect(f.reads).toHaveLength(1);
    expect(await f.state(event)).toMatchObject({state:"pending",attempts:0,last_error_code:null});
  }
  expect(await f.financial()).toMatchObject({payments:0,receipts:0});
}));

test("E1 cancellation blocked before transport retains the pending command and its original retry",async()=>scenario(async f=>{
  expect(await cancelSubscription(f.db,{owner:f.owner,subscriptionId:f.subscriptionId,commandKey:id(),correlationId:id(),actor:"operator",reason:"test",mode:"immediate"},
    {supportsImmediateCancellation:true,async send(){throw Error("lost reply");},async verify(){return null;}})).toBe("pending");
  await f.sql("UPDATE @idempotency_keys SET next_reconcile_at=now()-interval '10 minutes' WHERE operation_kind='subscription.cancel'");
  const command=async()=>(await f.sql("SELECT state,generation,attempts,next_reconcile_at,last_error_code FROM @idempotency_keys WHERE operation_kind='subscription.cancel'")).rows[0];
  const before=await command();
  const peer=await acquireLease(f.db,f.scope,resourceKey(f.binding.accountId,"account",""),60000,0);
  expect(peer).toBeTruthy();
  await f.sweep();
  expect(f.cancellations).toHaveLength(0);
  expect(await command()).toEqual({...before,generation:(BigInt(before.generation)+1n).toString()});
  expect(await releaseLease(f.db,peer!)).toBe(true);
  await new Promise(resolve=>setTimeout(resolve,3500));
  await f.sweep();
  expect(f.cancellations).toHaveLength(1);
  expect(await command()).toMatchObject({state:"completed"});
}));

// Two approved checkouts and verified original merchant/customer evidence cannot create
// a durable conversion attempt before the remote subscription is bound. This is a
// contract gap, not permission to route an invoice by its customer/plan metadata.
test("E2 approved cardless conversion checkouts remain unbound without an authorized attempt mapping",async()=>scenario(async f=>{
  const base=await f.tx(t=>persistPlanRevision(t,{...f.scope,accountId:f.binding.accountId,planKey:"cardless-conversion",revision:1,
    providerPlanId:id(),amountMinor:1000n,currency:"USD",interval:"month",productRevision:"trial",features:["trial"]}));
  const subscriptionId=await f.tx(t=>startTrial(t,{kind:"cardless",owner:f.owner,accountId:f.binding.accountId,planKey:base.planKey,
    planRevisionId:base.id,commandKey:id(),correlationId:id(),duration:{days:7}}));
  await f.sql("UPDATE @subscriptions SET trial_end=trial_start+interval '1 millisecond' WHERE id=$1",[subscriptionId]);
  const trial=(await f.sql("SELECT trial_end FROM @subscriptions WHERE id=$1",[subscriptionId])).rows[0];
  const start=trial.trial_end as Date,end=new Date(start.getTime()+30*86400000);
  const bills:Extract<SubscriptionLookupOutcome,{kind:"renewal"}>[]=[];
  for(const revision of [2,3]){
    const plan=await f.tx(t=>persistPlanRevision(t,{...f.scope,accountId:f.binding.accountId,planKey:base.planKey,revision,
      providerPlanId:id(),amountMinor:BigInt(revision)*1000n,currency:"USD",interval:"month",productRevision:"upgrade-"+revision,features:["upgrade-"+revision]}));
    const orderId=await f.tx(t=>createOrder(t,f.owner,id()));
    const order={...f.owner,orderId};
    const revisionId=await f.tx(t=>approveRevision(t,order,{mode:"subscription",amountMinor:plan.amountMinor,currency:plan.currency,
      terms:{planKey:plan.planKey,planRevisionId:plan.id,planRevision:plan.revision,productRevision:plan.productRevision,features:plan.features,billingInterval:plan.interval}}));
    const sessionId=await f.tx(t=>openCheckout(t,order,revisionId,new Date(Date.now()+3600000)));
    const target={...order,revisionId,subscriptionId,planRevisionId:plan.id,changePolicy:"period_boundary" as const};
    const billing:VerifiedBillingFact={...f.billing,orderId,revisionId,providerPlanId:plan.providerPlanId,amountMinor:plan.amountMinor,
      remoteSubscriptionId:id(),invoiceRef:id(),periodStart:start,periodEnd:end};
    const reference=id();
    // The ordinary checkout claim refuses subscription mode. Bill-based binding also
    // requires a prior original account and remote subscription, absent by design.
    await expect(f.tx(t=>claimCheckout(t,{...order,sessionId,binding:f.binding,credentialVersion:1}))).rejects.toMatchObject({code:"UNSUPPORTED_CAPABILITY"});
    await expect(f.tx(t=>bindBillingAttempt(t,target,billing,{reference,sessionId}))).rejects.toMatchObject({code:"VALIDATION_ERROR"});
    bills.push({kind:"renewal" as const,target,policy:f.policy,evidence:{kind:"capture" as const,billing,
      capture:{...f.capture,reference,revisionId,amountMinor:plan.amountMinor,capturedAt:new Date(),captureId:id(),factKey:id()},attempt:{reference,sessionId}}});
  }
  const count=(await f.sql("SELECT count(*)::int n FROM @checkout_sessions")).rows[0].n;
  expect(count).toBe(2);
  expect((await f.sql("SELECT count(*)::int n FROM @provider_transactions")).rows[0].n).toBe(0);
  f.setRead(async()=>bills.find(b=>b.evidence.billing.invoiceRef===f.reads.at(-1))??bills[0]!);
  const events=await Promise.all(bills.map(b=>f.deliver(b.evidence.billing.invoiceRef,id(),false,b.evidence.billing.remoteSubscriptionId,b.evidence.billing.remoteCustomerId,Number(b.evidence.billing.amountMinor))));
  await f.sweep();
  expect(f.reads).toHaveLength(0);
  expect((await Promise.all(events.map(f.state))).map(x=>x.state)).toEqual(["failed","failed"]);
  expect(await f.financial()).toMatchObject({payments:0,receipts:0,cases:0});
  expect((await f.sql("SELECT account_id,remote_id,state FROM @subscriptions WHERE id=$1",[subscriptionId])).rows[0])
    .toEqual({account_id:null,remote_id:null,state:"expired"});
}));

test("E1 an actual scheduled transport failure does not block a distinct signed invoice after normal spacing",async()=>scenario(async f=>{
  await f.sql("UPDATE @subscriptions SET next_reconcile_at=now()-interval '1 minute' WHERE id=$1",[f.subscriptionId]);
  f.setRead(async()=>{throw Error("synthetic transport failure");});
  await f.sweep();
  const retry=await f.schedule();
  expect(retry.attempts).toBe(1);expect(retry.last_error_code).toBe("unresolved");
  expect(retry.next_reconcile_at.getTime()).toBeGreaterThan(Date.now()+60000);
  await new Promise(resolve=>setTimeout(resolve,3500));
  await f.restart();
  f.setRead(async()=>f.evidence);
  const event=await f.deliver();
  await f.sweep();
  expect(await f.state(event)).toMatchObject({state:"processed",attempts:1});
  expect(f.reads).toEqual([undefined,f.billing.invoiceRef]);
  expect(await f.financial()).toMatchObject({payments:1,receipts:1,cases:0});
}));

// A small real checkout cohort makes the dense discovery regression structural rather
// than timing-sensitive. The actual plan may vary, but it must not rescan payments
// per attempt, and all three financially distinct eligibility cases remain visible.
test("F19 dense money discovery preserves due identities without per-attempt payment scans",async()=>scenario(async f=>{
  const expected:string[]=[];
  for(let i=0;i<48;i++){
    const purchase=await capacityPurchase(f.h,"slice3_correction",f.db,f.scope,f.owner.customerId);
    const attemptId=purchase.dispatch.claim.attemptId;
    const due="2020-01-01T00:00:00.123456Z",future="2099-01-01T00:00:00Z";
    await f.sql("UPDATE @provider_transactions SET next_reconcile_at=$1 WHERE id=$2",[i%4===1||i%4===2?due:future,attemptId]);
    await f.sql("UPDATE @payments SET next_reconcile_at=$1 WHERE attempt_id=$2",[i%4===0?due:future,attemptId]);
    // A non-pending payment cannot hide its independently due original attempt.
    if(i%4===2)await f.sql("UPDATE @payments SET status='failed' WHERE attempt_id=$1",[attemptId]);
    if(i%4!==3)expected.push(attemptId);
  }
  expect((await f.tx(t=>dueBacklog(t,f.scope,"money"))).remaining).toBe(expected.length);
  const seen:string[]=[];
  let cursor:Parameters<typeof dueCandidates>[4];
  for(;;){
    const batch=await f.tx(t=>dueCandidates(t,f.scope,"money",25,cursor));
    if(!batch.length)break;
    seen.push(...batch.map(x=>x.id));
    const tail=batch.at(-1)!;cursor={id:tail.id,kind:tail.kind,dueAt:tail.due_at};
  }
  expect(seen.sort()).toEqual(expected.sort());
  const raw=await f.tx(t=>statement`EXPLAIN (ANALYZE, FORMAT JSON) ${dueBacklogStatement(f.scope,"money")}`.execute(t.db));
  type PlanNode={"Relation Name"?:string;"Actual Loops"?:number;Plans?:PlanNode[]};
  const root=(raw.rows[0] as {"QUERY PLAN":Array<{Plan:PlanNode}>})["QUERY PLAN"][0]!.Plan;
  const scans:number[]=[];
  function visit(node:PlanNode){if(node["Relation Name"]==="payments")scans.push(node["Actual Loops"]??0);node.Plans?.forEach(visit);}
  visit(root);
  expect(scans.length).toBeGreaterThan(0);
  expect(scans.every(loops=>loops<=1)).toBe(true);
}),30000);

// The installed reader reserves one second for the commit. This admission budget
// cannot start a provider request but is sufficient to release the claimed row.
test("E1 insufficient request deadline defers the scheduled read without changing due age",async()=>scenario(async f=>{
  await f.sql("UPDATE @subscriptions SET next_reconcile_at=now()-interval '2 minutes',last_error_code='unresolved' WHERE id=$1",[f.subscriptionId]);
  const before=await f.schedule();
  const report=await f.sweep(900);
  expect(f.reads).toHaveLength(0);
  expect(await f.schedule()).toEqual({...before,generation:(BigInt(before.generation)+1n).toString()});
  expect(report.byClass.subscriptions.deferred).toBe(1);
  expect(await f.financial()).toMatchObject({payments:0,receipts:0,cases:0});
}));

// Unsent claims rotate and retain the original checkpoint; a restart restores the
// qualified read without inventing an attempt or bypassing a local access boundary.
test("E1b an absent subscription reader preserves due age, fences and independent local progress",async()=>scenario(async f=>{
  const trialPlan=await f.tx(t=>persistPlanRevision(t,{...f.scope,accountId:f.binding.accountId,planKey:"local-only",revision:1,
    providerPlanId:id(),amountMinor:1000n,currency:"USD",interval:"month",productRevision:"v1",features:["read"]}));
  const trial=await f.tx(t=>startTrial(t,{kind:"cardless",owner:f.owner,accountId:f.binding.accountId,planKey:trialPlan.planKey,
    planRevisionId:trialPlan.id,commandKey:id(),correlationId:id(),duration:{days:7}}));
  // A stale schedule must not turn a still-valid unbound trial into provider polling.
  await f.sql("UPDATE @subscriptions SET next_reconcile_at=now()-interval '20 minutes' WHERE id=$1",[trial]);
  await f.sql("UPDATE @subscriptions SET next_reconcile_at=now()-interval '10 minutes',last_error_code='unresolved' WHERE id=$1",[f.subscriptionId]);
  // Simulate takeover of a real earlier claim; its owner must never release this generation.
  const stale=await f.tx(t=>claimSubscriptionRecovery(t,f.owner,f.subscriptionId));
  expect(stale).not.toBeNull();
  await f.sql("UPDATE @subscriptions SET lease_until=now()-interval '1 second' WHERE id=$1",[f.subscriptionId]);
  f.setTransport("absent");await f.restart();
  const before=await f.schedule();
  const report=await f.sweep();
  const after=await f.schedule();
  expect(after).toEqual({...before,generation:(BigInt(before.generation)+1n).toString()});
  expect(report.byClass.subscriptions).toMatchObject({processed:0,deferred:1,error:"unavailable"});
  expect(report.backlogAgeMs).toBeGreaterThanOrEqual(9*60_000);
  expect((await f.sql("SELECT state,attempts,generation FROM @subscriptions WHERE id=$1",[trial])).rows[0])
    .toEqual({state:"trialing",attempts:0,generation:"0"});
  expect(f.qualifiedReads).toHaveLength(0);
  expect(await f.tx(t=>releaseSubscriptionRecovery(t,f.owner,stale!,null))).toBe(false);
  expect(await f.schedule()).toEqual(after);

  // A due cardless boundary still expires locally while the host has no reader.
  await f.sql("UPDATE @subscriptions SET trial_end=trial_start+interval '1 millisecond' WHERE id=$1",[trial]);
  await f.sweep();
  expect((await f.sql("SELECT state,attempts FROM @subscriptions WHERE id=$1",[trial])).rows[0])
    .toEqual({state:"expired",attempts:0});
  f.setTransport("full");await f.restart();
  await f.sweep();
  expect(f.qualifiedReads).toEqual([{binding:f.binding,credentialVersion:1,subscriptionId:f.subscriptionId,remoteSubscriptionId:f.remoteSubscriptionId}]);
  expect((await f.schedule()).attempts).toBe(before.attempts+1);
  expect(await f.financial()).toMatchObject({payments:1,receipts:1,cases:0});
}));

test("E1b an absent cancellation verifier defers the command, rotates to another bound resource and verifies without resending",async()=>scenario(async f=>{
  let sends=0;
  expect(await cancelSubscription(f.db,{owner:f.owner,subscriptionId:f.subscriptionId,commandKey:id(),correlationId:id(),actor:"operator",reason:"test",mode:"immediate"},
    {supportsImmediateCancellation:true,async send(){sends++;throw Error("lost reply");},async verify(){return null;}})).toBe("pending");
  await f.sql("UPDATE @idempotency_keys SET next_reconcile_at=now()-interval '10 minutes' WHERE operation_kind='subscription.cancel'");
  const command=async()=>(await f.sql("SELECT state,generation,attempts,next_reconcile_at,last_error_code,lease_owner,lease_until FROM @idempotency_keys WHERE operation_kind='subscription.cancel'")).rows[0];
  f.setRead(async()=>({kind:"rate_limited",retryAfterMs:1000}));
  const stale=await f.tx(t=>reservePendingCancellationRecovery(t,f.owner,f.subscriptionId,{respectCooldown:true}));
  expect(stale).not.toBeNull();
  await f.sql("UPDATE @idempotency_keys SET lease_until=now()-interval '1 second' WHERE operation_kind='subscription.cancel'");
  f.setTransport("lookup");await f.restart();
  const before=await command();
  const report=await f.sweep();
  expect(report.byClass.subscriptions).toMatchObject({processed:0,deferred:1,error:"unavailable"});
  expect(report.backlogAgeMs).toBeGreaterThanOrEqual(9*60_000);
  expect(await command()).toEqual({...before,generation:(BigInt(before.generation)+1n).toString(),lease_owner:null,lease_until:null});
  expect(f.qualifiedReads).toHaveLength(0);expect(f.cancellations).toHaveLength(0);
  const deferred=await command();
  expect(await f.tx(t=>finishPendingCancellation(t,f.owner,stale!,null))).toBe("pending");
  expect(await command()).toEqual(deferred);
  const otherPlan=await f.tx(t=>persistPlanRevision(t,{...f.scope,accountId:f.binding.accountId,planKey:"independent",revision:1,
    providerPlanId:id(),amountMinor:1000n,currency:"USD",interval:"month",productRevision:"v1",features:["read"]}));
  const other=id(),otherRemote=id();
  await insert(f.h.client,"slice3_correction","subscriptions",{id:other,project_id:f.scope.projectId,environment:"test",
    customer_id:f.owner.customerId,account_id:f.binding.accountId,plan_key:otherPlan.planKey,plan_revision_id:otherPlan.id,
    remote_id:otherRemote,paid_from:new Date(Date.now()-86400000),paid_through:new Date(Date.now()+86400000),
    auto_renew:true,state:"active",next_reconcile_at:new Date(Date.now()-60_000)});
  await f.sweep();
  expect(f.qualifiedReads).toEqual([{binding:f.binding,credentialVersion:1,subscriptionId:other,remoteSubscriptionId:otherRemote}]);
  expect((await f.sql("SELECT attempts,last_error_code FROM @subscriptions WHERE id=$1",[other])).rows[0])
    .toEqual({attempts:1,last_error_code:"rate_limited"});
  expect((await command()).attempts).toBe(before.attempts);
  await new Promise(resolve=>setTimeout(resolve,3500));
  f.setTransport("full");await f.restart();
  await f.sweep();
  expect(f.cancellations).toHaveLength(1);
  expect(await command()).toMatchObject({state:"completed",attempts:before.attempts+1,lease_owner:null,lease_until:null});
  expect((await f.schedule()).state).toBe("canceled");
  expect(sends).toBe(1);
}));

// A diagnosis is durable metadata, not a healed subscription. Restarting an
// absent-reader worker must neither re-age the work nor spend another attempt.
for (const diagnosed of [false, true]) {
  test("E1c missing paid dates preserve overdue work across restart (diagnosed=" + diagnosed + ")", async () => scenario(async f => {
    await f.sql("UPDATE @subscriptions SET paid_from=NULL,paid_through=NULL,next_reconcile_at=now()-interval '10 minutes',renewal_state=$2,last_error_code=$2 WHERE id=$1",
      [f.subscriptionId, diagnosed ? "missing_dates" : null]);
    const stale = await f.tx(t => claimSubscriptionRecovery(t,f.owner,f.subscriptionId));
    expect(stale).not.toBeNull();
    await f.sql("UPDATE @subscriptions SET lease_until=now()-interval '1 second' WHERE id=$1",[f.subscriptionId]);
    f.setTransport("absent");
    const before = await f.schedule();
    const exactDue = async () => (await f.sql("SELECT next_reconcile_at::text AS due FROM @subscriptions WHERE id=$1",[f.subscriptionId])).rows[0].due;
    const originalDue = await exactDue();
    for (let round=1;round<=2;round++) {
      await f.restart();
      const report = await f.sweep();
      expect(report.byClass.subscriptions).toMatchObject({processed:0,healed:0,deferred:1,error:"unavailable"});
      expect(report.remaining).toBe(1);
      expect(report.backlogAgeMs).toBeGreaterThanOrEqual(600000);
      expect(await f.schedule()).toEqual({...before,last_error_code:"missing_dates",generation:(BigInt(before.generation)+BigInt(round)).toString()});
      expect(await exactDue()).toBe(originalDue);
      expect((await f.sql("SELECT renewal_state FROM @subscriptions WHERE id=$1",[f.subscriptionId])).rows[0].renewal_state).toBe("missing_dates");
      expect(await f.tx(t=>readSubscriptionLifecycle(t,f.owner,f.subscriptionId))).toMatchObject({hasAccess:false,missingDates:true});
    }
    expect(f.qualifiedReads).toHaveLength(0);
    expect(await f.financial()).toMatchObject({payments:0,receipts:0,cases:0});
    const deferred = await f.schedule();
    expect(await f.tx(t => releaseSubscriptionRecovery(t,f.owner,stale!,null))).toBe(false);
    expect(await f.schedule()).toEqual(deferred);

    f.setTransport("full");
    await f.restart();
    await f.sweep();
    expect(f.qualifiedReads).toEqual([{binding:f.binding,credentialVersion:1,subscriptionId:f.subscriptionId,remoteSubscriptionId:f.remoteSubscriptionId}]);
    expect((await f.schedule()).attempts).toBe(before.attempts+1);
    expect(await f.financial()).toMatchObject({payments:1,receipts:1,cases:0});
  }));
}

for (const autoRenew of [false, true]) {
  test("E1c a partial paid interval cannot outrank a due local trial (autoRenew=" + autoRenew + ")", async () => scenario(async f => {
    await f.sql("UPDATE @subscriptions SET paid_from=NULL,paid_through=now()-interval '2 days',next_reconcile_at=now()-interval '10 minutes',renewal_state='missing_dates',last_error_code='missing_dates',auto_renew=$2 WHERE id=$1",[f.subscriptionId,autoRenew]);
    const plan = await f.tx(t => persistPlanRevision(t,{...f.scope,accountId:f.binding.accountId,planKey:"e1c-local",revision:1,
      providerPlanId:id(),amountMinor:1000n,currency:"USD",interval:"month",productRevision:"v1",features:["read"]}));
    const trial = await f.tx(t => startTrial(t,{kind:"cardless",owner:f.owner,accountId:f.binding.accountId,planKey:plan.planKey,
      planRevisionId:plan.id,commandKey:id(),correlationId:id(),duration:{days:7}}));
    await f.sql("UPDATE @subscriptions SET trial_end=trial_start+interval '1 millisecond' WHERE id=$1",[trial]);
    f.setTransport("absent"); await f.restart();
    const before = await f.schedule();
    const first = await f.sweep();
    expect(first.byClass.subscriptions).toMatchObject({processed:1,healed:1,deferred:1,error:"unavailable"});
    expect((await f.sql("SELECT state,attempts,generation FROM @subscriptions WHERE id=$1",[trial])).rows[0])
      .toEqual({state:"expired",attempts:0,generation:"0"});
    const report = await f.sweep();
    expect(report.byClass.subscriptions).toMatchObject({processed:0,healed:0,deferred:1,error:"unavailable"});
    expect(report.backlogAgeMs).toBeGreaterThanOrEqual(600000);
    expect(await f.schedule()).toEqual({...before,generation:(BigInt(before.generation)+2n).toString()});
    expect(f.qualifiedReads).toHaveLength(0);
    expect(await f.financial()).toMatchObject({payments:0,receipts:0,cases:0});
  }));
}

test("E1c first diagnosis preserves a provider cooldown; a later real throttle survives repeated sweeps",async()=>scenario(async f=>{
  await f.sql("UPDATE @subscriptions SET paid_from=NULL,paid_through=now()-interval '2 days',next_reconcile_at=now()+interval '1 hour',last_error_code='rate_limited' WHERE id=$1",[f.subscriptionId]);
  const before=await f.schedule();
  const diagnosis=await f.sweep();
  expect(diagnosis.byClass.subscriptions).toMatchObject({processed:1,healed:0,deferred:0,error:null});
  expect(await f.schedule()).toEqual(before);
  expect((await f.sql("SELECT renewal_state FROM @subscriptions WHERE id=$1",[f.subscriptionId])).rows[0].renewal_state).toBe("missing_dates");
  expect(f.qualifiedReads).toHaveLength(0);
  await f.sql("UPDATE @subscriptions SET next_reconcile_at=now()-interval '1 second' WHERE id=$1",[f.subscriptionId]);
  f.setRead(async()=>({kind:"rate_limited",retryAfterMs:120000}));
  await f.sweep();
  const throttled=await f.schedule();
  expect(throttled.attempts).toBe(before.attempts+1);
  expect(throttled.next_reconcile_at.getTime()).toBeGreaterThan(Date.now()+110000);
  expect(throttled.last_error_code).toBe("rate_limited");
  await f.restart(); await f.sweep();
  expect(await f.schedule()).toEqual(throttled);
  expect(f.qualifiedReads).toHaveLength(1);
  expect(await f.financial()).toMatchObject({payments:0,receipts:0,cases:0});
}));

// A host may check access frequently. Those local reads must not accelerate a
// genuine provider retry or 72-hour review follow-up, even across a restart.
for (const escalated of [false,true]) {
  test("E1d repeated entitlement checks preserve " + (escalated ? "72h escalation" : "provider cooldown"), async()=>scenario(async f=>{
    await f.sql("UPDATE @subscriptions SET paid_from=NULL,paid_through="+(escalated?"now()-interval '4 days'":"NULL")+",next_reconcile_at=now()-interval '10 minutes' WHERE id=$1",[f.subscriptionId]);
    f.setRead(async()=>escalated?{kind:"unavailable"}:{kind:"rate_limited",retryAfterMs:1000});
    const first=await f.sweep();
    expect(first.byClass.subscriptions).toMatchObject({processed:1,healed:0});
    const state=async()=>(await f.sql("SELECT next_reconcile_at::text AS due, last_error_code, renewal_state, generation, attempts, lease_owner, lease_until::text AS expiry FROM @subscriptions WHERE id=$1",[f.subscriptionId])).rows[0];
    const audits=async()=>Number((await f.sql("SELECT count(*) n FROM @audit_logs WHERE resource_ref=$1 AND action='subscription.read.review'",[f.subscriptionId])).rows[0].n);
    const original=await state();
    expect(original.last_error_code).toBe(escalated?"verification_required":"rate_limited");
    expect(new Date(original.due).getTime()).toBeGreaterThan(Date.now()+120000);
    expect(await audits()).toBe(escalated?1:0);
    expect(f.qualifiedReads).toHaveLength(1);
    for(let n=0;n<3;n++){
      expect(await check(f.db,f.owner,"read")).toBe(false);
      expect(await list(f.db,f.owner)).toEqual({features:[],spendableCredits:0n});
      expect(await state()).toEqual(original);
    }
    // Let the actual short transport admission gap elapse; the saved longer
    // F19 schedule still controls the next read.
    await new Promise(resolve=>setTimeout(resolve,4000));
    await f.restart(); await f.sweep();
    expect(await state()).toEqual(original);
    expect(await audits()).toBe(escalated?1:0);
    expect(f.qualifiedReads).toHaveLength(1);
    expect(f.cancellations).toHaveLength(0);
    expect(await f.financial()).toMatchObject({payments:0,receipts:0,deliveries:0,cases:0});

    // Controlled synthetic time advance: make only the saved row due after
    // proving no premature read. Do not bypass account/resource transport gaps.
    await f.sql("UPDATE @subscriptions SET next_reconcile_at=now()-interval '1 second' WHERE id=$1",[f.subscriptionId]);
    const due=await state();
    expect(await check(f.db,f.owner,"read")).toBe(false);
    expect((await list(f.db,f.owner)).features).toEqual([]);
    expect(await state()).toEqual(due);
    const next=await f.sweep();
    expect(next.byClass.subscriptions).toMatchObject({processed:1,healed:0});
    expect(f.qualifiedReads).toHaveLength(2);
    expect(await audits()).toBe(escalated?2:0);
    const retry=await state();
    expect(retry.attempts).toBe(original.attempts+1);
    expect(retry.generation).toBe((BigInt(original.generation)+1n).toString());
    expect(retry.last_error_code).toBe(original.last_error_code);
    expect(await check(f.db,f.owner,"read")).toBe(false);
    expect(await state()).toEqual(retry);
    expect(f.cancellations).toHaveLength(0);
    expect(await f.financial()).toMatchObject({payments:0,receipts:0,deliveries:0,cases:0});
  }));
}
