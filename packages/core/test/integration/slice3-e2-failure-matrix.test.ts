import { Pool } from "pg";
import { sql } from "kysely";
import { z } from "zod";
import { routeProvider } from "../../src/infra/providers/router";
import { createCanonicalMoney } from "../../src/foundation/money";
import { createHmac,randomBytes } from "node:crypto";
import { afterAll,beforeAll,describe,expect,test } from "vitest";
import { generateReference } from "../../src/foundation/reference";
import type { QualifiedSubscriptionReader } from "../../src/orchestration/reconciliation/subscriptions";
import { RooqxError } from "../../src/foundation/errors";
import { parseConfig } from "../../src/foundation/config";
import { createDatabaseClientFromConfig,type DatabaseClient,type PgPoolLike,type PgQueryConfig } from "../../src/infra/database/client";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { runTransaction } from "../../src/infra/database/transaction";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { resolveCustomer,bindProviderCustomer } from "../../src/domain/customers";
import { approveRevision,createOrder,openCheckout,type CheckoutTx } from "../../src/domain/checkout/orders";
import { persistPlanRevision,startTrial,cancelSubscription,expireSubscriptionAtBoundary } from "../../src/domain/subscriptions";
import { check } from "../../src/domain/entitlements";
import { createConversionEndpoint,type ConversionRequest,type ConversionServices } from "../../src/interfaces/hosted-checkout/conversion";
import { claimCardlessConversion,gateConversionDispatch,recordConversionDispatch,type ConversionApproval } from "../../src/domain/checkout/conversion";
import type { ConversionSend,ConversionCaptureGraph,ConversionCaptureProof,ConversionCapturePendingCoverage,ConversionReadRequest,SyntheticConversionReader } from "../../src/infra/providers/contract";
import { asRole,insert,installConversionSchema,provision,roles } from "./owner-integration-fixtures";
import { startPostgres,type PostgresHarness } from "./postgres";
import { closeSuiteResources,trackPoolRemovals,type PoolRemovals } from "./pool-cleanup";
import { slice2Runtime } from "../../src/interfaces/http/webhooks/runtime";
import { stripe } from "../../src/infra/providers/stripe";
import { installedCleanup } from "../../src/orchestration/reconciliation/cleanup-installed";
import { checkoutCapabilityDigest } from "../../src/orchestration/reconciliation/status";
import { createProviderHttpClient } from "../../src/infra/providers/http-client";
import { conversionTimeEligible,conversionCaptureWindowOpen } from "../../src/domain/settlement";
import { resourceKey } from "../../src/orchestration/reconciliation/leases";

// A sweep admits at most 25 items. Older due rows from the matrix can use
// those slots before the one attempt this single-sweep test must recover.
describe("scheduled recovery",()=>registerConversionTests("scheduled"));
describe("conversion matrix",()=>registerConversionTests("matrix"));

function registerConversionTests(suite:"scheduled"|"matrix") {
const schema="e2_stage3";
let h:PostgresHarness, pool:Pool, db:DatabaseClient<DatabaseSchema>, removals:PoolRemovals, projectId:string;
const epoch={installationId:"synthetic-stage3",nonce:id()};
const iso=(d:Date)=>d.toISOString().replace("Z","000Z");
const time=(ms:number)=>iso(new Date(Date.now()+ms));
beforeAll(async()=>{
  h=await startPostgres(); await provision(h); await installConversionSchema(h,schema);
  projectId=(await h.client.query(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
  await h.client.query(`INSERT INTO ${schema}.privacy_scopes(project_id,environment,installation_id,ready,readiness_nonce) VALUES($1,'test',$2,true,$3)`,[projectId,epoch.installationId,epoch.nonce]);
  pool=new Pool({connectionString:h.databaseUrl,max:12,options:`-c role=${roles.runtime}`});
  removals=trackPoolRemovals(pool);
  db=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:pool,schema}));
});
afterAll(()=>closeSuiteResources({label:"stage3",database:db,pool,removals,harness:h}));
async function tx<T>(fn:(t:CheckoutTx)=>Promise<T>) {
  const r=await runTransaction(db,fn);
  if(r.status!=="committed") throw r.error;
  return r.value;
}
async function fixture(trialMs=5000) {
  const scope={projectId,environment:"test" as const}, identity={externalId:id()};
  const owner=await tx(t=>resolveCustomer(t,scope,identity,{scope,identity}));
  const binding={...scope,accountId:id(),provider:"stripe" as const,merchantRef:"acct_"+id().replaceAll("-","")};
  await insert(h.client,schema,"merchant_provider_accounts",{id:binding.accountId,project_id:projectId,environment:"test",
    provider:"stripe",merchant_ref:binding.merchantRef,verified_at:new Date(Date.now()-60_000)});
  await insert(h.client,schema,"credential_versions",{id:id(),project_id:projectId,environment:"test",account_id:binding.accountId,
    purpose:"api",version:1,source:"environment",activated_at:new Date(Date.now()-60_000)});
  const remoteCustomerId="cus_"+id().replaceAll("-","");
  await tx(t=>bindProviderCustomer(t,owner,binding,remoteCustomerId,{customer:owner,binding,remoteId:remoteCustomerId}));
  const plan=await tx(t=>persistPlanRevision(t,{...scope,accountId:binding.accountId,providerPlanId:"price_"+id().replaceAll("-",""),
    planKey:"pro",revision:1,amountMinor:1000n,currency:"USD",interval:"month",productRevision:"v1",features:["read"]}));
  const subscriptionId=await tx(t=>startTrial(t,{owner,commandKey:id(),correlationId:id(),accountId:binding.accountId,
    planKey:plan.planKey,planRevisionId:plan.id,kind:"cardless",duration:{end:new Date(Date.now()+trialMs)}}));
  const trialClaimId=(await pool.query(`SELECT id FROM ${schema}.trial_claims WHERE subscription_id=$1`,[subscriptionId])).rows[0]!.id;
  const end=async()=> (await pool.query(`SELECT to_char(trial_end AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS t FROM ${schema}.subscriptions WHERE id=$1`,[subscriptionId])).rows[0]!.t as string;
  const purchase=async(overlap=false):Promise<ConversionApproval>=>{
    const orderId=await tx(t=>createOrder(t,owner,id()));
    const revisionId=await tx(t=>approveRevision(t,{...owner,orderId},{mode:"subscription",amountMinor:plan.amountMinor,currency:plan.currency,
      terms:{planKey:plan.planKey,planRevisionId:plan.id,planRevision:plan.revision,productRevision:plan.productRevision,
        features:plan.features,billingInterval:plan.interval,planId:plan.providerPlanId}}));
    const sessionId=await tx(t=>openCheckout(t,{...owner,orderId},revisionId,new Date(Date.now()+3600_000)));
    const revisionHash=(await pool.query(`SELECT terms_hash FROM ${schema}.order_revisions WHERE id=$1`,[revisionId])).rows[0]!.terms_hash;
    return {...scope,customerId:owner.customerId,orderId,sessionId,revisionId,revisionHash,trialClaimId,subscriptionId,trialEnd:await end(),
      planKey:plan.planKey,originalPlanRevisionId:plan.id,planRevisionId:plan.id,planHash:plan.hash,amountMinor:plan.amountMinor.toString(),
      currency:plan.currency,binding,remoteCustomerId,credentialVersion:1,route:{method:"card",region:"US",apiVersion:"2025-03-31.basil"},
      commandKey:id(),consentId:id(),actorRef:"trusted-host",correlationId:id(),operation:"subscription.convert",policy:"bounded_preexpiry_v1",
      explicitConsent:true,noRecurringDebits:true,allowOverlap:overlap,changePolicy:"original",credentialEvidence:{
        binding,purpose:"api",version:1,source:"environment",status:"verified",verifiedAt:time(-30_000),expiresAt:time(1800_000)}};
  };
  return {owner,binding,plan,subscriptionId,trialClaimId,purchase,end};
}
const req=(a:ConversionApproval):ConversionRequest=>({projectId:a.projectId,environment:"test",customerId:a.customerId,approvalId:a.consentId});
function service(a:ConversionApproval,send:(input:ConversionSend)=>Promise<void>,authorize?:ConversionServices["authorize"]):ConversionServices {
  return {epoch,authorize:authorize??(async r=>r.approvalId===a.consentId?a:null),provider:{
    kind:"synthetic-trial-conversion-v1",noFutureDebits:true,qualification:{projectId:a.projectId,accountId:a.binding.accountId,
      merchantRef:a.binding.merchantRef,credentialVersion:a.credentialVersion,...a.route},send}};
}
const policy={destination:"synthetic",assignee:"review"};
async function sent(a:ConversionApproval) {
  let s!:ConversionSend,calls=0;
  const result=await createConversionEndpoint(db,service(a,async data=>{
    calls++;s=data;
    await asRole(h,roles.runtime,async c=>{
      const row=await c.query(`SELECT a.id,p.status,k.resource_id FROM ${schema}.provider_transactions a
        JOIN ${schema}.payments p ON p.attempt_id=a.id JOIN ${schema}.idempotency_keys k ON k.id=a.conversion_command_id WHERE a.id=$1`,[s.attemptId]);
      expect(row.rows[0]).toMatchObject({id:s.attemptId,status:"pending",resource_id:s.attemptId});
    });
  }))(req(a));
  expect(result.kind).toBe("sent");expect(calls).toBe(1);
  return s;
}
function graph(s:ConversionSend,overrides?:Partial<ConversionCaptureGraph["invoice"]>):ConversionCaptureGraph {
  const key=(p:string)=>p+id().replaceAll("-","");
  const customer=s.remoteCustomerId,session=key("cs_"),subscription=key("sub_"),item=key("si_"),invoice=key("in_"),intent=key("pi_"),charge=key("ch_");
  return {kind:"captured_first_invoice",scope:{projectId:s.projectId,environment:"test",accountId:s.accountId,merchantRef:s.merchantRef,provider:"stripe",apiVersion:s.route.apiVersion},
    session:{id:session,reference:s.reference,requestKey:s.requestKey,customerId:customer,subscriptionId:subscription},
    subscription:{id:subscription,customerId:customer,itemId:item,noFutureDebits:true},
    item:{id:item,subscriptionId:subscription,providerPlanId:s.providerPlanId,quantity:1},
    invoice:{id:invoice,subscriptionId:subscription,customerId:customer,itemId:item,intentId:intent,reason:"subscription_create",paid:true,prorated:false,
      amountMinor:s.amountMinor,currency:s.currency,periodStart:s.trialEnd,periodEnd:iso(new Date(Date.parse(s.trialEnd)+30*86400000)),...overrides},
    intent:{id:intent,invoiceId:invoice,customerId:customer,chargeId:charge},
    charge:{id:charge,intentId:intent,customerId:customer,captured:true,amountMinor:s.amountMinor,currency:s.currency,capturedAt:s.trialEnd}};
}
const target=(a:ConversionApproval,s:ConversionSend)=>({projectId:a.projectId,environment:a.environment,customerId:a.customerId,orderId:a.orderId,sessionId:a.sessionId,attemptId:s.attemptId});
const credential=(a:ConversionApproval)=>({...a.credentialEvidence,verifiedAt:time(-10000),expiresAt:time(1800000)});
async function waitFor(t:string){await h.client.query("SELECT pg_sleep_until($1::timestamptz)",[t]);}
async function gap(a:ConversionApproval,s:ConversionSend) {
  // Actual timestamps/leases are never overwritten: wait for persisted resource/account gap.
  const r=await h.client.query(`SELECT greatest(coalesce(max(started_at+interval '3 seconds'),clock_timestamp()),coalesce(max(lease_until),clock_timestamp())) AS at
    FROM ${schema}.job_leases WHERE project_id=$1 AND environment='test' AND job_key IN ($2,$3)`,
    [a.projectId,resourceKey(a.binding.accountId,"payment",s.attemptId),resourceKey(a.binding.accountId,"account","")]);
  const until=new Date(Math.max(Date.now(),new Date(r.rows[0]!.at).getTime())+50);
  await waitFor(until.toISOString());
}
async function runtime(a:ConversionApproval,read:(r:ConversionReadRequest)=>Promise<ConversionCaptureProof|{kind:"pending"|"review"}>,readerCredential=()=>credential(a),database=db,subscriptionReader?:QualifiedSubscriptionReader) {
  const workerPool=new Pool({connectionString:h.databaseUrl,max:2,options:`-c role=${roles.cleanup}`});
  const worker=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:workerPool,schema}));
  const cleanup=installedCleanup(db,worker,{projectId,environment:"test",installationId:epoch.installationId},()=>epoch.nonce);
  let reads=0;
  const make=()=>slice2Runtime(database,{projectId,environment:"test"},{policy,cleanup,resolvePayment:async()=>{throw new RooqxError("UNSUPPORTED_CAPABILITY");},
    resolveConversion:async request=>({kind:"synthetic-trial-conversion-read-v1",noFutureDebits:true,credential:readerCredential(),
      qualification:request.route,async read(r){reads++;return read(r);}} satisfies SyntheticConversionReader),
    destinations:new Map([["synthetic",async()=>{}]]),paused:()=>false,...(subscriptionReader?{subscriptionReader}:{})});
  let rt=make();
  const apiVersion=a.route.apiVersion, providerScope={provider:"stripe" as const,environment:"test" as const,merchantRef:a.binding.merchantRef,apiVersion};
  const secret="whsec_synthetic_e2_stage3";
  const adapter=stripe({scope:providerScope,capabilities:[],credential:{scope:providerScope,readSecret:()=>"sk_test_synthetic"},
    webhookVersion:apiVersion,readWebhookSecret:()=>secret,authorize:()=>undefined});
  async function invoice(g:ConversionCaptureGraph,reason="subscription_create") {
    const created=Math.floor(Date.now()/1000),eventId="evt_"+id().replaceAll("-","");
    const body=JSON.stringify({id:eventId,object:"event",created,livemode:false,api_version:apiVersion,type:"invoice.paid",data:{object:{
      object:"invoice",id:g.invoice.id,created,livemode:false,customer:g.session.customerId,status:"paid",currency:"usd",
      amount_paid:Number(g.invoice.amountMinor),amount_due:Number(g.invoice.amountMinor),billing_reason:reason,
      parent:{type:"subscription_details",subscription_details:{subscription:g.subscription.id,metadata:{reference:g.session.reference}}}}}});
    const signature=createHmac("sha256",secret).update(created+"."+body).digest("hex");
    const response=await rt.webhook({binding:a.binding,adapter,admit:async()=>true})(new Request("http://localhost/webhook",{method:"POST",body,headers:{"Stripe-Signature":`t=${created},v1=${signature}`}}));
    expect(response.status).toBe(200);return eventId;
  }
  async function status(approved:ConversionApproval) {
    const token=randomBytes(32).toString("base64url");
    await insert(h.client,schema,"checkout_tokens",{id:id(),project_id:projectId,environment:"test",session_id:approved.sessionId,
      token_hash:checkoutCapabilityDigest(token),expires_at:new Date(Date.now()+60000)});
    const handlers=rt.recoveryRoutes({rateKey:Buffer.alloc(32,8),pullVerifyOnStatus:true,clientIp:()=>"127.0.0.1"});
    const res=await handlers.status(new Request("http://localhost/status"),token);
    expect(res.status).toBe(200);return res.json();
  }
  return {reads:()=>reads,invoice,status,sweep:()=>rt.sweep({deadline:Date.now()+15000,requestMs:5000,reserveMs:1000}),
    observe:(approved:ConversionApproval,s:ConversionSend)=>rt.observe(target(approved,s),Date.now()+10000,new AbortController().signal),
    restart:async()=>{await rt.close();rt=make();},close:async()=>{await rt.close();await worker.close();await workerPool.end();}};
}
async function snapshot(a:ConversionApproval) {
  const result=(await pool.query(`SELECT
      (SELECT count(*)::int FROM ${schema}.payments WHERE customer_id=$1 AND status='succeeded') payments,
      (SELECT count(*)::int FROM ${schema}.purchase_receipts WHERE customer_id=$1) receipts,
      (SELECT count(*)::int FROM ${schema}.adjustment_cases WHERE customer_id=$1 AND kind='surplus_payment') surplus,
      (SELECT count(*)::int FROM ${schema}.subscription_events WHERE customer_id=$1 AND kind='trial_converted') conversions,
      (SELECT count(*)::int FROM ${schema}.subscription_events WHERE customer_id=$1 AND kind='trial_conversion_vetoed') veto,
      (SELECT count(*)::int FROM ${schema}.entitlement_grants WHERE customer_id=$1) grants,
      (SELECT count(*)::int FROM ${schema}.refunds WHERE customer_id=$1) refunds,
      (SELECT count(*)::int FROM ${schema}.subscriptions WHERE customer_id=$1 AND state='active') active`,[a.customerId])).rows[0];
  console.info({case:"stage3",claim:a.trialClaimId,...result});return result;
}
const canceled=(f:Awaited<ReturnType<typeof fixture>>,mode:"immediate"|"period_end")=>cancelSubscription(db,{owner:f.owner,
  subscriptionId:f.subscriptionId,commandKey:id(),correlationId:id(),actor:"synthetic-host",reason:"synthetic cancel",mode});
async function expire(f:Awaited<ReturnType<typeof fixture>>) {
  expect((await tx(t=>expireSubscriptionAtBoundary(t,f.owner,f.subscriptionId,id()))).outcome).toBe("expired");
}
async function two(f:Awaited<ReturnType<typeof fixture>>) {
  const a=await f.purchase(),b=await f.purchase(true);
  // Both genuinely admitted commands committed before either transport.
  let r1!:()=>void,r2!:()=>void,g1!:()=>void,g2!:()=>void;
  const hold1=new Promise<void>(r=>r1=r),hold2=new Promise<void>(r=>r2=r),ready1=new Promise<void>(r=>g1=r),ready2=new Promise<void>(r=>g2=r);
  let s1!:ConversionSend,s2!:ConversionSend,c1=0,c2=0,sends=0;
  const p1=createConversionEndpoint(db,service(a,async s=>{s1=s;sends++;},async()=>{if(++c1===2){g1();await hold1;}return a;}))(req(a));
  await Promise.race([ready1,p1.then(()=>{throw Error("first claim returned before barrier");})]);
  const p2=createConversionEndpoint(db,service(b,async s=>{s2=s;sends++;},async()=>{if(++c2===2){g2();await hold2;}return b;}))(req(b));
  try{
    await Promise.race([ready2,p2.then(()=>{throw Error("second claim returned before barrier");})]);
    const r=await pool.query(`SELECT count(*)::int AS n FROM ${schema}.provider_transactions WHERE conversion_trial_claim_id=$1 AND state='sending'`,[a.trialClaimId]);
    expect(r.rows[0]!.n).toBe(2);expect(sends).toBe(0);
  }finally{r1();r2();}
  expect((await Promise.all([p1,p2])).map(r=>r.kind)).toEqual(["sent","sent"]);expect(sends).toBe(2);
  expect(s1.requestKey).not.toBe(s2.requestKey);
  return {a,b,s1,s2,g1:graph(s1),g2:graph(s2)};
}

if(suite==="scheduled") {
test("scheduled money recovery of original committed attempt without invoice hint, no fallback send",async()=>{
  const f=await fixture(4000),a=await f.purchase(),s=await sent(a),g=graph(s);
  const rt=await runtime(a,async r=>r.attemptId===s.attemptId?g:{kind:"review"});
  try{
    await waitFor(s.trialEnd);await rt.sweep();
    expect(await snapshot(a)).toMatchObject({payments:1,receipts:1,active:1,conversions:1,surplus:0});
    expect((await pool.query(`SELECT request_key,attempts FROM ${schema}.provider_transactions WHERE id=$1`,[s.attemptId])).rows[0])
      .toEqual({request_key:s.requestKey,attempts:1});
  }finally{await rt.close();}
});
  return;
}

for(const reverse of [false,true]) test(`two verified captures via installed routes, expiry ${reverse?"before":"after"} settlement, order ${reverse?"B/A":"A/B"}`,async()=>{
  const f=await fixture(6500), x=await two(f), first=reverse?{a:x.b,s:x.s2,g:x.g2}:{a:x.a,s:x.s1,g:x.g1},second=reverse?{a:x.a,s:x.s1,g:x.g1}:{a:x.b,s:x.s2,g:x.g2};
  let entered!:()=>void,release!:()=>void,held=true;
  const duringRead=new Promise<void>(r=>entered=r),readBarrier=new Promise<void>(r=>release=r);
  const rt=await runtime(x.a,async r=>{
    if(held&&r.attemptId===first.s.attemptId){held=false;entered();await readBarrier;}
    return r.attemptId===x.s1.attemptId?x.g1:x.g2;
  });
  try{
    await waitFor(first.s.trialEnd);if(reverse) await expire(f);
    // Use actual capability status pull for first, signed invoice intake/sweep for second.
    const statusPromise=rt.status(first.a);
    await Promise.race([duringRead,statusPromise.then(()=>{throw Error("status completed before held read");})]);
    try{expect(await rt.observe(second.a,second.s)).toBe("busy");}finally{release();}
    const status=await statusPromise;expect(status.state).toBe("completed");
    expect(await snapshot(x.a)).toMatchObject({payments:1,receipts:1,active:1,conversions:1,surplus:0,grants:0});
    await gap(first.a,first.s);
    await rt.invoice(second.g);await rt.sweep();
    expect(await snapshot(x.a)).toMatchObject({payments:2,receipts:1,active:1,conversions:1,surplus:1,refunds:0,grants:0});
    // Replays after restart and opposite surface retain same durable graph.
    await rt.restart();await gap(second.a,second.s);await rt.invoice(first.g);await rt.sweep();
    await gap(first.a,first.s);expect(await rt.observe(second.a,second.s)).toBe("applied");
    expect(await snapshot(x.a)).toMatchObject({payments:2,receipts:1,active:1,conversions:1,surplus:1,refunds:0});
    const row=(await pool.query(`SELECT remote_id,auto_renew,to_char(paid_through AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS paid FROM ${schema}.subscriptions WHERE id=$1`,[f.subscriptionId])).rows[0];
    expect(row).toEqual({remote_id:first.g.subscription.id,auto_renew:false,paid:first.g.invoice.periodEnd});
  }finally{await rt.close();}
});

for(const mode of ["immediate","period_end"] as const) test(`E2-17a terminal ${mode} commits veto before two real attributed captures`,async()=>{
  const f=await fixture(6500),x=await two(f);
  await waitFor(x.a.trialEnd);await expire(f);
  expect(await canceled(f,mode)).toBe("completed");
  const command=(await pool.query(`SELECT id,state,outcome FROM ${schema}.idempotency_keys WHERE owner_scope=$1
    AND operation_kind='subscription.cancel' AND resource_id=$2`,[x.a.customerId,f.subscriptionId])).rows[0];
  expect(command).toMatchObject({state:"completed",outcome:"applied"});
  if(mode==="immediate") {
    // Test-only projected command drift cannot remove append-only veto authority.
    await h.client.query(`UPDATE ${schema}.idempotency_keys SET resource_id=NULL,outcome=NULL,state='review' WHERE id=$1`,[command.id]);
  }
  const rt=await runtime(x.a,async r=>r.attemptId===x.s1.attemptId?x.g1:x.g2);
  try{
    expect(await rt.observe(x.a,x.s1)).toBe("applied");await gap(x.a,x.s1);
    expect(await rt.observe(x.b,x.s2)).toBe("applied");
    expect(await snapshot(x.a)).toMatchObject({payments:2,receipts:0,active:0,surplus:2,conversions:0,veto:1,refunds:0,grants:0});
    await rt.restart();await gap(x.b,x.s2);await rt.observe(x.a,x.s1);
    expect(await snapshot(x.a)).toMatchObject({payments:2,receipts:0,surplus:2,veto:1});
  }finally{await rt.close();}
});

test("missing gate and known not_sent never read or account a capture",async()=>{
  const f=await fixture(),a=await f.purchase(),b=await f.purchase(true);
  const ra=await tx(t=>claimCardlessConversion(t,a,epoch));if(ra.kind!=="dispatch")throw Error("claim");
  const rb=await tx(t=>claimCardlessConversion(t,b,epoch));if(rb.kind!=="dispatch")throw Error("claim");
  const gate=await tx(t=>gateConversionDispatch(t,b,epoch,rb.claim));await tx(t=>recordConversionDispatch(t,b,rb.claim,"not_sent"));
  const rt=await runtime(a,async()=>graph(gate.send));
  try{
    expect(await rt.observe(a,{...gate.send,attemptId:ra.claim.attemptId})).toBe("review");await gap(a,gate.send);
    expect(await rt.observe(b,gate.send)).toBe("review");expect(rt.reads()).toBe(0);
    expect(await snapshot(a)).toMatchObject({payments:0,receipts:0,active:0,surplus:0});
  }finally{await rt.close();}
});

test("paid period ended before decision, valid attributable money is final surplus; conflicting replay cannot reactivate",async()=>{
  const f=await fixture(4000),a=await f.purchase(),s=await sent(a);
  const g=graph(s,{periodEnd:iso(new Date(Date.parse(s.trialEnd)+1))});
  await waitFor(g.invoice.periodEnd);
  const rt=await runtime(a,async()=>g);
  try{
    expect(await rt.observe(a,s)).toBe("applied");expect(await snapshot(a)).toMatchObject({payments:1,receipts:0,surplus:1,active:0});
    await gap(a,s);
    // A contradictory period for the same charge is never a second effect.
    g.invoice.periodEnd=iso(new Date(Date.parse(s.trialEnd)+86400000));
    expect(await rt.observe(a,s)).toBe("review");expect(await snapshot(a)).toMatchObject({payments:1,receipts:0,surplus:1,active:0});
  }finally{await rt.close();}
});

test("authentic read proof wrong customer/request graph and stale credential remain review; 429 preserves cooldown",async()=>{
  const f=await fixture(3500),a=await f.purchase(),s=await sent(a),g=graph(s);
  await waitFor(s.trialEnd);
  let mode:"wrong"|"429"|"stale"|"good"="wrong";
  const rt=await runtime(a,async()=>{
    if(mode==="429") {
      const scope={provider:"stripe" as const,environment:"test" as const,merchantRef:a.binding.merchantRef,apiVersion:a.route.apiVersion};
      const decision=routeProvider([{scope,startsEnabled:false,capabilities:[{operation:"verifyPayment",method:"card",region:"US",
        currency:"USD",minMinor:1n,maxMinor:100000n,apiVersion:scope.apiVersion,endpoints:[{method:"GET",path:"/v1/payment_intents/:id"}]}]}],
        {byCurrency:{}},{...scope,reference:s.reference,operation:"verifyPayment",region:"US",method:"card",amount:createCanonicalMoney(1000n,"USD"),
          pinned:{...scope,reference:s.reference}});
      const http=createProviderHttpClient({fetch:async()=>new Response(null,{status:429,headers:{"Retry-After":"4"}})});
      await http({decision,path:"/v1/payment_intents/"+g.intent.id,method:"GET",credential:{scope,readSecret:()=>"synthetic"},schema:z.object({ok:z.boolean()}),deadlineMs:Date.now()+1000});
      throw Error("429 fixture returned");
    }
    if(mode==="wrong") return {...g,session:{...g.session,requestKey:"wrong"}};
    if(mode==="stale") await h.client.query(`UPDATE ${schema}.credential_versions SET revoked_at=clock_timestamp() WHERE account_id=$1 AND version=1`,[a.binding.accountId]);
    return g;
  },()=>({...credential(a),version:mode==="good"?2:1}));
  try{
    expect(await rt.observe(a,s)).toBe("review");await gap(a,s);mode="429";
    expect(await rt.observe(a,s)).toBe("rate_limited");
    const reads=rt.reads();expect(await rt.observe(a,s)).toBe("busy");expect(rt.reads()).toBe(reads);
    await gap(a,s);mode="stale";expect(await rt.observe(a,s)).toBe("review");
    expect(await snapshot(a)).toMatchObject({payments:0,receipts:0});
    await insert(h.client,schema,"credential_versions",{id:id(),project_id:projectId,environment:"test",account_id:a.binding.accountId,
      purpose:"api",version:2,source:"environment",activated_at:new Date(Date.now()-1000)});
    await gap(a,s);mode="good";expect(await rt.observe(a,s)).toBe("applied");
    expect(await snapshot(a)).toMatchObject({payments:1,receipts:1,active:1});
  }finally{await rt.close();}
});

test("E2-16a/b exact PostgreSQL boundary predicate at microsecond equality and actual paid end",async()=>{
  const T="2026-01-01T00:00:00.000001Z",C="2026-01-01T00:15:00.000001Z",
    H="2026-01-04T00:15:00.000001Z",P="2026-02-01T00:00:00.000001Z",short="2026-01-01T00:10:00.000001Z";
  const expr=(value:string)=>sql<Date>`${value}::timestamptz`;
  async function evaluate(capture:string,decision:string,end=P,start=T){
    return tx(async t=>(await sql<{ok:boolean}>`SELECT ${conversionTimeEligible(expr(T),expr(start),expr(capture),expr(C),expr(H),expr(end),expr(decision))} AS ok`.execute(t.db)).rows[0]!.ok);
  }
  // Synthetic fixed instants, same production SQL expression, not forged authority or a changed DB clock.
  expect(await evaluate(T,"2026-01-04T00:15:00.000000Z")).toBe(true);
  expect(await evaluate(T,H)).toBe(false);
  expect(await evaluate("2026-01-01T00:15:00.000000Z","2026-01-01T00:15:00.000000Z")).toBe(true);
  expect(await evaluate(C,C)).toBe(false);
  expect(await evaluate(T,"2026-01-01T00:10:00.000000Z",short)).toBe(true);
  expect(await evaluate(T,short,short)).toBe(false);
  expect(await evaluate(T,"2026-01-01T00:10:00.000002Z",short)).toBe(false);
  expect(await evaluate("2026-01-01T00:00:00.000000Z",T,P,"2026-01-01T00:00:00.000000Z")).toBe(false);
  expect(await evaluate("2026-01-01T00:00:00.000002Z",T)).toBe(false);
  async function partialWindow(capture:string,decision:string){
    return tx(async t=>(await sql<{ok:boolean}>`SELECT ${conversionCaptureWindowOpen(expr(T),expr(capture),expr(C),expr(H),expr(decision))} AS ok`.execute(t.db)).rows[0]!.ok);
  }
  expect(await partialWindow(T,"2026-01-04T00:15:00.000000Z")).toBe(true);
  expect(await partialWindow(T,H)).toBe(false);
  expect(await partialWindow(C,C)).toBe(false);
});

test("E2-16d valid winner replays after actual shorter paid interval ends, no retroactive entitlement",async()=>{
  const f=await fixture(4000),a=await f.purchase(),s=await sent(a),g=graph(s,{periodEnd:iso(new Date(Date.parse(s.trialEnd)+4500))});
  const rt=await runtime(a,async()=>g);
  try{
    await waitFor(s.trialEnd);expect(await check(db,f.owner,"read")).toBe(false);
    expect(await rt.observe(a,s)).toBe("applied");
    expect(await snapshot(a)).toMatchObject({payments:1,receipts:1,active:1});
    expect(await check(db,f.owner,"read")).toBe(true);
    await gap(a,s);await waitFor(g.invoice.periodEnd);
    expect(await check(db,f.owner,"read")).toBe(false);
    await rt.restart();expect(await rt.observe(a,s)).toBe("applied");
    expect(await snapshot(a)).toMatchObject({payments:1,receipts:1,surplus:0,conversions:1});
    expect(await check(db,f.owner,"read")).toBe(false);
  }finally{await rt.close();}
});

for(const mode of ["immediate","period_end"] as const) test(`E2-17d settlement first retains receipt, bound ${mode} uses verified provider rules`,async()=>{
  const f=await fixture(4000),a=await f.purchase(),s=await sent(a),g=graph(s);
  const rt=await runtime(a,async()=>g);
  try{
    await waitFor(a.trialEnd);expect(await rt.observe(a,s)).toBe("applied");
    let sends=0;
    expect(await cancelSubscription(db,{owner:f.owner,subscriptionId:f.subscriptionId,commandKey:id(),correlationId:id(),actor:"synthetic",
      reason:"after winner",mode},{supportsImmediateCancellation:true,async send(t){sends++;expect(t.remoteSubscriptionId).toBe(g.subscription.id);},
      async verify(){const now=new Date();return mode==="immediate"?
        {kind:"revoked_immediately",accountId:a.binding.accountId,remoteSubscriptionId:g.subscription.id,revokedAt:now,effectiveAt:now}:
        {kind:"scheduled_stop",accountId:a.binding.accountId,remoteSubscriptionId:g.subscription.id,cancelAt:new Date(g.invoice.periodEnd),effectiveAt:now};}})).toBe("completed");
    expect(sends).toBe(1);expect(await snapshot(a)).toMatchObject({payments:1,receipts:1,surplus:0,conversions:1,veto:0});
    expect(await check(db,f.owner,"read")).toBe(mode==="period_end");
    await gap(a,s);expect(await rt.observe(a,s)).toBe("applied");
    expect(await snapshot(a)).toMatchObject({payments:1,receipts:1,conversions:1,veto:0});
  }finally{await rt.close();}
});

for(const mode of ["immediate","period_end"] as const) for(const loss of ["rollback","commit_ack"] as const) test(`E2-17b local terminal ${mode} cancellation ${loss} and restart preserve atomic veto`,async()=>{
  const f=await fixture(4000),a=await f.purchase(),s=await sent(a),g=graph(s);
  await waitFor(a.trialEnd);await expire(f);
  const cancel={owner:f.owner,subscriptionId:f.subscriptionId,commandKey:id(),correlationId:id(),actor:"synthetic",reason:"cancel",
    mode};
  let faulted=false;
  const faultPool:PgPoolLike={query:()=>{throw Error("pinned only");},async connect(){
    const c=await pool.connect();let completed=false;
    return {async query<T>(q:PgQueryConfig){
      if(loss==="rollback"&&!faulted&&/^update .*"idempotency_keys"/i.test(q.text)&&q.values?.includes("completed")){
        faulted=true;await c.query("SELECT 1/0");
      }
      const r=await c.query({text:q.text,values:[...(q.values??[])],...(q.types===undefined?{}:{types:q.types})});
      if(/^update .*"idempotency_keys"/i.test(q.text)&&q.values?.includes("completed")) completed=true;
      if(loss==="commit_ack"&&q.text==="COMMIT"&&completed&&!faulted){faulted=true;throw Object.assign(Error("synthetic cancellation lost ACK"),{code:"ECONNRESET"});}
      return {command:r.command,rowCount:r.rowCount,rows:r.rows as T[]};
    },release:e=>c.release(e)};
  }};
  const faulty=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:faultPool,schema}));
  try{await expect(cancelSubscription(faulty,cancel)).rejects.toBeDefined();}finally{await faulty.close();}
  expect(faulted).toBe(true);
  expect(await snapshot(a)).toMatchObject({veto:loss==="rollback"?0:1,receipts:0});
  expect(await cancelSubscription(db,cancel)).toBe("completed");
  expect(await cancelSubscription(db,cancel)).toBe("completed");
  const rt=await runtime(a,async()=>g);
  try{expect(await rt.observe(a,s)).toBe("applied");expect(await snapshot(a)).toMatchObject({payments:1,receipts:0,surplus:1,veto:1});}
  finally{await rt.close();}
});

test("E2-17c exact legacy completed cancellation without a veto fact prevents activation; no historical backfill",async()=>{
  const f=await fixture(4000),a=await f.purchase(),s=await sent(a),g=graph(s);
  await waitFor(s.trialEnd);await expire(f);
  // Historical C04 terminal shortcut fixture only: genuine Stage 2 attempt, old command outcome.
  await insert(h.client,schema,"idempotency_keys",{id:id(),project_id:projectId,environment:"test",owner_scope:a.customerId,
    operation_kind:"subscription.cancel",business_key:id(),hash_version:1,request_hash:"a".repeat(64),state:"completed",resource_id:f.subscriptionId,outcome:"applied"});
  const rt=await runtime(a,async()=>g);
  try{expect(await rt.observe(a,s)).toBe("applied");expect(await snapshot(a)).toMatchObject({payments:1,receipts:0,surplus:1,veto:0});}
  finally{await rt.close();}
});

test("unknown reply can recover genuine graph; unrelated cancellation does not veto",async()=>{
  const f=await fixture(4500),other=await fixture(4500),a=await f.purchase();
  let s!:ConversionSend,calls=0;
  const svc=service(a,async input=>{calls++;s=input;throw Error("synthetic response lost after send");});
  expect((await createConversionEndpoint(db,svc)(req(a))).kind).toBe("outcome_unknown");
  expect((await createConversionEndpoint(db,svc)(req(a))).kind).toBe("pending");
  expect(calls).toBe(1);expect(await canceled(other,"immediate")).toBe("completed");
  const rt=await runtime(a,async()=>graph(s));
  try{await waitFor(s.trialEnd);expect(await rt.observe(a,s)).toBe("applied");expect(await snapshot(a)).toMatchObject({payments:1,receipts:1,active:1,veto:0});}
  finally{await rt.close();}
});

for(const loss of ["rollback","commit_ack"] as const) test(`true settlement ${loss} after receipt insert, restart never creates duplicate money or grant`,async()=>{
  const f=await fixture(4000),a=await f.purchase(),s=await sent(a),g=graph(s);
  await waitFor(a.trialEnd);
  let faulted=false;
  const faultPool:PgPoolLike={query:()=>{throw Error("pinned only");},async connect(){
    const c=await pool.connect();let issued=false;
    return {async query<T>(q:PgQueryConfig){
      if(loss==="rollback"&&issued&&q.text==="COMMIT"&&!faulted){faulted=true;await c.query("SELECT 1/0");}
      const r=await c.query({text:q.text,values:[...(q.values??[])],...(q.types===undefined?{}:{types:q.types})});
      if(/^insert into .*"purchase_receipts"/i.test(q.text)) issued=true;
      if(loss==="commit_ack"&&issued&&q.text==="COMMIT"&&!faulted){faulted=true;throw Object.assign(Error("synthetic lost settlement ACK"),{code:"ECONNRESET"});}
      return {command:r.command,rowCount:r.rowCount,rows:r.rows as T[]};
    },release:e=>c.release(e)};
  }};
  const faulty=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:faultPool,schema}));
  const rt=await runtime(a,async()=>g,()=>credential(a),faulty);
  try{await expect(rt.observe(a,s)).rejects.toBeDefined();expect(faulted).toBe(true);}
  finally{await rt.close();await faulty.close();}
  expect(await snapshot(a)).toMatchObject({payments:loss==="rollback"?0:1,receipts:loss==="rollback"?0:1,conversions:loss==="rollback"?0:1});
  const normal=await runtime(a,async()=>g);
  try{await gap(a,s);expect(await normal.observe(a,s)).toBe("applied");expect(await snapshot(a)).toMatchObject({payments:1,receipts:1,active:1,conversions:1,surplus:0});}
  finally{await normal.close();}
});

test("stale attempt generation and expired observation lease cannot apply a captured graph",async()=>{
  const f=await fixture(4000),a=await f.purchase(),s=await sent(a),g=graph(s);
  await waitFor(a.trialEnd);
  let mode:"generation"|"lease"|"fresh"="generation";
  const rt=await runtime(a,async()=>{
    if(mode==="generation") await h.client.query(`UPDATE ${schema}.provider_transactions SET generation=generation+1 WHERE id=$1`,[s.attemptId]);
    if(mode==="lease") await h.client.query(`UPDATE ${schema}.job_leases SET lease_until=clock_timestamp()-interval '1 microsecond'
      WHERE project_id=$1 AND environment='test' AND job_key=$2`,[projectId,resourceKey(a.binding.accountId,"payment",s.attemptId)]);
    return g;
  });
  try{
    expect(await rt.observe(a,s)).toBe("review");expect(await snapshot(a)).toMatchObject({payments:0,receipts:0});
    await gap(a,s);mode="lease";await expect(rt.observe(a,s)).rejects.toBeDefined();
    expect(await snapshot(a)).toMatchObject({payments:0,receipts:0});
    await gap(a,s);mode="fresh";expect(await rt.observe(a,s)).toBe("applied");
    expect(await snapshot(a)).toMatchObject({payments:1,receipts:1,active:1});
  }finally{await rt.close();}
});

/** Only a qualified independent reader may make this explicit money-only claim. */
function partialCoverage(g:ConversionCaptureGraph,missing:"start"|"end"|"both"|"invalid") :ConversionCapturePendingCoverage {
  const {periodStart,periodEnd,...invoice}=g.invoice;
  return {...g,kind:"captured_first_invoice_pending_coverage",invoice:{...invoice,
    ...(missing==="end"?{periodStart}:missing==="start"?{periodEnd}:missing==="invalid"?{periodStart,periodEnd:periodStart}:{})}};
}
async function coverageLedger(a:ConversionApproval) {
  const payments=(await pool.query(`SELECT id,status,capture_id,amount_minor,currency,
    to_char(captured_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS captured
    FROM ${schema}.payments WHERE customer_id=$1 AND capture_id IS NOT NULL ORDER BY id`,[a.customerId])).rows;
  const cases=(await pool.query(`SELECT id,payment_id,kind,state,resolution,assigned_to FROM ${schema}.adjustment_cases
    WHERE customer_id=$1 ORDER BY id`,[a.customerId])).rows;
  const occurrences=(await pool.query(`SELECT count(*)::int AS n FROM ${schema}.billing_occurrences WHERE customer_id=$1`,[a.customerId])).rows[0]!.n;
  console.info({case:"coverage-ledger",payments,cases,occurrences});return {payments,cases,occurrences};
}
for(const missing of ["start","end","both"] as const) test(`E2-16c missing ${missing} retains exact money and resolves the same charge once`,async()=>{
  const f=await fixture(4000),a=await f.purchase(),s=await sent(a),g=graph(s);
  g.charge.capturedAt=(await pool.query(`SELECT to_char(($1::timestamptz+interval '1 microsecond') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,[s.trialEnd])).rows[0]!.at;
  let complete=false;
  const partial=partialCoverage(g,missing);
  const rt=await runtime(a,async()=>complete?g:partial);
  try{
    await waitFor(g.charge.capturedAt);expect(await rt.observe(a,s)).toBe("review");expect(await snapshot(a)).toMatchObject({payments:1,receipts:0,active:0,conversions:0,grants:0,refunds:0});
    expect(await check(db,f.owner,"read")).toBe(false);
    const before=await coverageLedger(a);
    expect(before).toMatchObject({payments:[{status:"succeeded",capture_id:g.charge.id,amount_minor:g.charge.amountMinor,currency:g.charge.currency,captured:g.charge.capturedAt}],
      cases:[{payment_id:before.payments[0]!.id,kind:"surplus_payment",state:"open",resolution:null,assigned_to:policy.assignee}],occurrences:0});
    expect(before.cases).toHaveLength(1);
    await gap(a,s);await rt.restart();expect(await rt.observe(a,s)).toBe("review");
    expect(await coverageLedger(a)).toEqual(before);
    await gap(a,s);complete=true;expect(await rt.observe(a,s)).toBe("applied");
    expect(await snapshot(a)).toMatchObject({payments:1,receipts:1,active:1,conversions:1,refunds:0});
    expect(await check(db,f.owner,"read")).toBe(true);
    const after=await coverageLedger(a);
    expect(after.payments).toEqual(before.payments);
    expect(after.cases).toEqual([{...before.cases[0],state:"resolved",resolution:"trial_conversion_verified"}]);expect(after.occurrences).toBe(1);
    await gap(a,s);await rt.restart();expect(await rt.observe(a,s)).toBe("applied");expect(await coverageLedger(a)).toEqual(after);
    await gap(a,s);complete=false;expect(await rt.observe(a,s)).toBe("applied");expect(await coverageLedger(a)).toEqual(after);
  }finally{await rt.close();}
});

for(const fault of ["malformed_full","no_capture","scope","capture_edge"] as const) test(`E2-16c untrusted ${fault} never fabricates a payment`,async()=>{
  const f=await fixture(3500),a=await f.purchase(),s=await sent(a),g=graph(s);
  const partial=partialCoverage(g,"end");
  const raw:unknown=fault==="malformed_full"?{...g,invoice:{...g.invoice,periodEnd:undefined}}:fault==="no_capture"?{...partial,charge:undefined}:
    fault==="scope"?{...partial,scope:{...partial.scope,accountId:id()}}:{...partial,intent:{...partial.intent,chargeId:"ch_other"}};
  const rt=await runtime(a,async()=>raw as ConversionCaptureProof);
  try{await waitFor(s.trialEnd);expect(await rt.observe(a,s)).toBe("review");
    expect(await snapshot(a)).toMatchObject({payments:0,receipts:0,active:0,conversions:0,refunds:0});
    const ledger=await coverageLedger(a);expect(ledger.payments).toEqual([]);expect(ledger.occurrences).toBe(0);
    expect(ledger.cases).toMatchObject([{kind:"payment_read_review",state:"open",assigned_to:policy.assignee}]);
    expect(await check(db,f.owner,"read")).toBe(false);
  }finally{await rt.close();}
});

for(const cause of ["paid-end","cancel-immediate","cancel-period-end","invalid","changed-start","capture-mismatch"] as const) test(`E2-16c partial charge then ${cause} never activates`,async()=>{
  const f=await fixture(3500),a=await f.purchase(),s=await sent(a),g=graph(s,cause==="paid-end"?{periodEnd:iso(new Date(Date.parse(s.trialEnd)+1500))}:undefined);
  let proof:ConversionCaptureProof=partialCoverage(g,cause==="invalid"?"invalid":"end");
  const rt=await runtime(a,async()=>proof);
  try{await waitFor(s.trialEnd);expect(await rt.observe(a,s)).toBe("review");
    const before=await coverageLedger(a);expect(before.payments).toHaveLength(1);expect(before.cases).toHaveLength(1);
    expect(before.cases[0]!.kind).toBe(cause==="invalid"?"observation_mismatch":"surplus_payment");
    expect(before.occurrences).toBe(0);expect(await check(db,f.owner,"read")).toBe(false);
    if(cause==="cancel-immediate"||cause==="cancel-period-end") {await expire(f);expect(await canceled(f,cause==="cancel-immediate"?"immediate":"period_end")).toBe("completed");}
    await gap(a,s);await rt.restart();
    proof=cause==="changed-start"?{...g,invoice:{...g.invoice,periodStart:iso(new Date(Date.parse(s.trialEnd)-1000))}}:
      cause==="capture-mismatch"?{...g,charge:{...g.charge,capturedAt:iso(new Date(Date.parse(s.trialEnd)+1))}}:g;
    const outcome=await rt.observe(a,s);
    expect(outcome).toBe(["invalid","changed-start","capture-mismatch"].includes(cause)?"review":"applied");
    const after=await coverageLedger(a);expect(after.payments).toEqual(before.payments);
    expect(after.cases.filter(c=>c.id===before.cases[0]!.id)).toEqual(before.cases);
    expect(after.occurrences).toBe(0);
    expect(await snapshot(a)).toMatchObject({payments:1,receipts:0,active:0,grants:0,conversions:0,refunds:0});
    expect(await check(db,f.owner,"read")).toBe(false);
  }finally{await rt.close();}
});

test("E2-16c independently authenticated amount mismatch with missing coverage retains the actual quarantined charge",async()=>{
  const f=await fixture(3500),a=await f.purchase(),s=await sent(a),g=graph(s);
  g.invoice.amountMinor=g.charge.amountMinor="1001";
  let proof:ConversionCaptureProof=partialCoverage(g,"end");
  const rt=await runtime(a,async()=>proof);
  try{
    await waitFor(s.trialEnd);expect(await rt.observe(a,s)).toBe("review");
    const before=await coverageLedger(a);expect(before.payments).toMatchObject([{capture_id:g.charge.id,status:"quarantined",amount_minor:"1001"}]);
    expect(before.cases).toMatchObject([{kind:"observation_mismatch",assigned_to:policy.assignee,state:"open"}]);expect(before.occurrences).toBe(0);
    await gap(a,s);await rt.restart();proof=g;expect(await rt.observe(a,s)).toBe("review");expect(await coverageLedger(a)).toEqual(before);
    expect(await snapshot(a)).toMatchObject({payments:0,receipts:0,conversions:0,active:0,refunds:0});
  }finally{await rt.close();}
});

test("E2-16c competing distinct charge after restart preserves both IDs and the losing assigned case",async()=>{
  const f=await fixture(3500),a=await f.purchase(),s=await sent(a),g=graph(s),first=g.charge.id;
  const other=structuredClone(g);other.intent.chargeId=other.charge.id="ch_"+id().replaceAll("-","");
  let proof:ConversionCaptureProof=partialCoverage(g,"end");
  const rt=await runtime(a,async()=>proof);
  try{await waitFor(s.trialEnd);expect(await rt.observe(a,s)).toBe("review");
    const before=await coverageLedger(a);
    expect(before.payments).toMatchObject([{capture_id:first,status:"succeeded"}]);expect(before.cases).toHaveLength(1);
    await gap(a,s);await rt.restart();proof=other;expect(await rt.observe(a,s)).toBe("applied");
    const after=await coverageLedger(a);expect(after.payments.map(p=>p.capture_id).sort()).toEqual([first,other.charge.id].sort());
    expect(after.cases).toEqual(before.cases);expect(after.occurrences).toBe(1);
    expect(await snapshot(a)).toMatchObject({payments:2,receipts:1,active:1,conversions:1,surplus:1,refunds:0});
    const receipt=(await pool.query(`SELECT p.capture_id FROM ${schema}.purchase_receipts r JOIN ${schema}.payments p ON p.id=r.payment_id WHERE r.customer_id=$1`,[a.customerId])).rows;
    expect(receipt).toEqual([{capture_id:other.charge.id}]);
    await gap(a,s);await rt.restart();proof=g;expect(await rt.observe(a,s)).toBe("applied");
    expect(await coverageLedger(a)).toEqual(after);
    await gap(a,s);proof=partialCoverage(g,"end");expect(await rt.observe(a,s)).toBe("applied");
    expect(await coverageLedger(a)).toEqual(after);
  }finally{await rt.close();}
});

test("E2-16c an ineligible charge cannot hide another pending charge or bypass the narrow same-order adoption rule",async()=>{
  const f=await fixture(4000),a=await f.purchase(),s=await sent(a),g=graph(s);
  const other=structuredClone(g);other.intent.chargeId=other.charge.id="ch_"+id().replaceAll("-","");
  let proof:ConversionCaptureProof=partialCoverage(g,"end");
  const rt=await runtime(a,async()=>proof);
  try{
    await waitFor(s.trialEnd);expect(await rt.observe(a,s)).toBe("review");await gap(a,s);
    proof=partialCoverage(other,"end");expect(await rt.observe(a,s)).toBe("review");
    const before=await coverageLedger(a);expect(before.payments).toHaveLength(2);expect(before.cases).toHaveLength(2);
    // Restricted-role synthetic financial projection of an independent open dispute.
    await pool.query(`UPDATE ${schema}.payments SET dispute_status='open' WHERE customer_id=$1 AND capture_id=$2`,[a.customerId,other.charge.id]);
    await gap(a,s);proof=other;expect(await rt.observe(a,s)).toBe("applied");
    expect(await snapshot(a)).toMatchObject({payments:2,receipts:0,active:0,surplus:2,conversions:0});
    const due=(await pool.query(`SELECT state,next_reconcile_at IS NOT NULL AS due FROM ${schema}.provider_transactions WHERE id=$1`,[s.attemptId])).rows[0];
    expect(due).toEqual({state:"review",due:true});
    await gap(a,s);await rt.restart();proof=g;expect(await rt.observe(a,s)).toBe("applied");
    const after=await coverageLedger(a);expect(after).toEqual(before);
    expect(await snapshot(a)).toMatchObject({payments:2,receipts:0,active:0,conversions:0,surplus:2,refunds:0});
    expect(await check(db,f.owner,"read")).toBe(false);
    // Once both same-order captures are classified, the original cases stay
    // assigned and neither can use the narrow placeholder adoption exception.
    expect((await pool.query(`SELECT state,next_reconcile_at IS NOT NULL AS due FROM ${schema}.provider_transactions WHERE id=$1`,[s.attemptId])).rows[0])
      .toEqual({state:"succeeded",due:false});
    await gap(a,s);await rt.restart();expect(await rt.observe(a,s)).toBe("applied");
    expect(await coverageLedger(a)).toEqual(after);
  }finally{await rt.close();}
});

test("E2-16c original pending charge with an independent dispute cannot adopt a later complete graph",async()=>{
  const f=await fixture(3500),a=await f.purchase(),s=await sent(a),g=graph(s);
  let proof:ConversionCaptureProof=partialCoverage(g,"end");
  const rt=await runtime(a,async()=>proof);
  try{
    await waitFor(s.trialEnd);expect(await rt.observe(a,s)).toBe("review");const before=await coverageLedger(a);
    await pool.query(`UPDATE ${schema}.payments SET dispute_status='open' WHERE customer_id=$1 AND capture_id=$2`,[a.customerId,g.charge.id]);
    await gap(a,s);await rt.restart();proof=g;expect(await rt.observe(a,s)).toBe("applied");
    expect(await coverageLedger(a)).toEqual(before);
    expect(await snapshot(a)).toMatchObject({payments:1,receipts:0,active:0,conversions:0,surplus:1,refunds:0});
    expect(await check(db,f.owner,"read")).toBe(false);
  }finally{await rt.close();}
});

test("E2-16c installed status/inbox/sweep retain assigned coverage without exposing a completed checkout",async()=>{
  const f=await fixture(4000),a=await f.purchase(),s=await sent(a),g=graph(s),partial=partialCoverage(g,"end");
  let proof:ConversionCaptureProof=partial;
  const rt=await runtime(a,async r=>r.attemptId===s.attemptId?proof:{kind:"review"});
  try{
    await waitFor(s.trialEnd);const status=await rt.status(a);expect(status.state).not.toBe("completed");
    expect(await coverageLedger(a)).toMatchObject({payments:[{capture_id:g.charge.id,status:"succeeded"}],occurrences:0});
    expect(await check(db,f.owner,"read")).toBe(false);
    await gap(a,s);await rt.invoice(g);await rt.sweep();
    const before=await coverageLedger(a);expect(before.cases).toHaveLength(1);expect(before.occurrences).toBe(0);
    await gap(a,s);await rt.restart();proof=g;await rt.invoice(g);await rt.sweep();
    const after=await coverageLedger(a);expect(after.payments).toEqual(before.payments);
    expect(after.cases).toEqual([{...before.cases[0],state:"resolved",resolution:"trial_conversion_verified"}]);expect(after.occurrences).toBe(1);
    expect(await snapshot(a)).toMatchObject({payments:1,receipts:1,conversions:1,active:1,refunds:0});
  }finally{await rt.close();}
});

test("E2-16c distinct approved competing attempts keep two scoped captures and one winning receipt",async()=>{
  const f=await fixture(6500),x=await two(f);
  let complete=false;
  const rt=await runtime(x.a,async r=>r.attemptId===x.s1.attemptId?(complete?x.g1:partialCoverage(x.g1,"end")):x.g2);
  try{
    await waitFor(x.s1.trialEnd);expect(await rt.observe(x.a,x.s1)).toBe("review");
    const before=await coverageLedger(x.a);expect(before.payments).toMatchObject([{capture_id:x.g1.charge.id}]);
    await gap(x.a,x.s1);await rt.restart();expect(await rt.observe(x.b,x.s2)).toBe("applied");
    await gap(x.b,x.s2);complete=true;expect(await rt.observe(x.a,x.s1)).toBe("applied");
    const after=await coverageLedger(x.a);expect(after.payments.map(p=>p.capture_id).sort()).toEqual([x.g1.charge.id,x.g2.charge.id].sort());
    expect(after.cases).toEqual(before.cases);expect(after.occurrences).toBe(1);
    expect(await snapshot(x.a)).toMatchObject({payments:2,receipts:1,conversions:1,active:1,surplus:1,refunds:0});
  }finally{await rt.close();}
});

for(const loss of ["rollback","commit_ack"] as const) test(`E2-16c partial capture ${loss} and restart preserves one actual payment and later receipt`,async()=>{
  const f=await fixture(3500),a=await f.purchase(),s=await sent(a),g=graph(s),partial=partialCoverage(g,"end");
  let faulted=false;
  const faultPool:PgPoolLike={query:()=>{throw Error("pinned only");},async connect(){
    const c=await pool.connect();let recorded=false;
    return {async query<T>(q:PgQueryConfig){
      if(loss==="rollback"&&recorded&&q.text==="COMMIT"&&!faulted){faulted=true;await c.query("SELECT 1/0");}
      const r=await c.query({text:q.text,values:[...(q.values??[])],...(q.types===undefined?{}:{types:q.types})});
      if(/^insert into .*"payment_events"/i.test(q.text)&&q.values?.includes("conversion_capture_coverage")) recorded=true;
      if(loss==="commit_ack"&&recorded&&q.text==="COMMIT"&&!faulted){faulted=true;throw Object.assign(Error("synthetic partial capture lost ACK"),{code:"ECONNRESET"});}
      return {command:r.command,rowCount:r.rowCount,rows:r.rows as T[]};
    },release:e=>c.release(e)};
  }};
  const faulty=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:faultPool,schema}));
  const failed=await runtime(a,async()=>partial,()=>credential(a),faulty);
  try{await waitFor(s.trialEnd);await expect(failed.observe(a,s)).rejects.toBeDefined();}
  finally{await failed.close();await faulty.close();}
  expect(faulted).toBe(true);const before=await coverageLedger(a);expect(before.payments).toHaveLength(loss==="rollback"?0:1);
  let proof:ConversionCaptureProof=partial;
  const rt=await runtime(a,async()=>proof);
  try{await gap(a,s);expect(await rt.observe(a,s)).toBe("review");const recovered=await coverageLedger(a);
    expect(recovered.payments).toHaveLength(1);expect(recovered.cases).toHaveLength(1);
    if(loss==="commit_ack")expect(recovered).toEqual(before);
    await gap(a,s);await rt.restart();proof=g;expect(await rt.observe(a,s)).toBe("applied");
    const after=await coverageLedger(a);expect(after.payments).toEqual(recovered.payments);
    expect(after.cases).toEqual([{...recovered.cases[0],state:"resolved",resolution:"trial_conversion_verified"}]);expect(after.occurrences).toBe(1);
    expect(await snapshot(a)).toMatchObject({payments:1,receipts:1,conversions:1,active:1,refunds:0});
  }finally{await rt.close();}
});

/** C02: assertions inspect append-only, exact scoped coverage evidence. */
async function learnedCoverage(a:ConversionApproval) {
  const facts=(await pool.query(`SELECT e.kind,e.fact_key,e.payment_id,e.case_id,e.facts->>'field' AS field,e.facts->>'value' AS value,
    p.capture_id,e.facts->'acceptedCoverage' AS accepted,e.facts->'conversion'->'graph'->'invoice' AS invoice
    FROM ${schema}.payment_events e JOIN ${schema}.payments p ON p.id=e.payment_id
    WHERE e.customer_id=$1 AND e.kind IN ('conversion_capture_coverage_boundary','conversion_capture_coverage_conflict')
    ORDER BY e.fact_key`,[a.customerId])).rows;
  console.info({case:"C02-coverage-evidence",facts});return facts;
}
async function incrementMicrosecond(t:string) {
  return (await pool.query(`SELECT to_char(($1::timestamptz+interval '1 microsecond') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,[t])).rows[0]!.at as string;
}
async function dateFixture() {
  const f=await fixture(3500),a=await f.purchase(),s=await sent(a),g=graph(s);
  // Leave room for a one-microsecond contradictory start while the provider
  // capture still lies within both otherwise valid intervals.
  g.charge.capturedAt=iso(new Date(Date.parse(s.trialEnd)+10));
  return {f,a,s,g};
}
for(const first of ["periodStart","periodEnd"] as const) for(const change of ["matching","conflicting"] as const)
test(`C02 E2-16c initially absent ${first}, then ${change} full proof survives omission and restart`,async()=>{
  const {f,a,s,g}=await dateFixture(), missing=first==="periodStart"?"end":"start";
  let proof:ConversionCaptureProof=partialCoverage(g,"both");
  const rt=await runtime(a,async()=>proof);
  try{
    await waitFor(g.charge.capturedAt);expect(await rt.observe(a,s)).toBe("review");
    const before=await coverageLedger(a);expect(before.payments).toHaveLength(1);expect(before.cases).toHaveLength(1);
    expect(await learnedCoverage(a)).toEqual([]);
    await gap(a,s);proof=partialCoverage(g,missing);expect(await rt.observe(a,s)).toBe("review");
    const learned=await learnedCoverage(a);expect(learned).toHaveLength(1);
    expect(learned[0]).toMatchObject({kind:"conversion_capture_coverage_boundary",field:first,value:g.invoice[first],
      payment_id:before.payments[0]!.id,case_id:before.cases[0]!.id,capture_id:g.charge.id});
    await gap(a,s);proof=partialCoverage(g,"both");await rt.restart();expect(await rt.observe(a,s)).toBe("review");
    expect(await learnedCoverage(a)).toEqual(learned);expect(await coverageLedger(a)).toEqual(before);
    if(change==="matching"){
      // Complementary partial observations are still not a complete graph.
      await gap(a,s);proof=partialCoverage(g,missing==="end"?"start":"end");expect(await rt.observe(a,s)).toBe("review");
      const pair=await learnedCoverage(a);expect(pair).toHaveLength(2);
      expect(pair.map(x=>[x.field,x.value])).toEqual([["periodEnd",g.invoice.periodEnd],["periodStart",g.invoice.periodStart]]);
      expect(await coverageLedger(a)).toEqual(before);expect(await check(db,f.owner,"read")).toBe(false);
      await gap(a,s);await rt.restart();proof=g;expect(await rt.observe(a,s)).toBe("applied");
      const after=await coverageLedger(a);expect(after.payments).toEqual(before.payments);
      expect(after.cases).toEqual([{...before.cases[0],state:"resolved",resolution:"trial_conversion_verified"}]);
      expect(after.occurrences).toBe(1);expect(await learnedCoverage(a)).toEqual(pair);expect(await check(db,f.owner,"read")).toBe(true);
      await gap(a,s);expect(await rt.observe(a,s)).toBe("applied");expect(await coverageLedger(a)).toEqual(after);
    }else{
      const shifted=await incrementMicrosecond(g.invoice[first]);
      await gap(a,s);proof={...g,invoice:{...g.invoice,[first]:shifted}};
      expect(await rt.observe(a,s)).toBe("review");const conflicted=await learnedCoverage(a);
      expect(conflicted).toHaveLength(2);
      expect(conflicted.find(x=>x.kind==="conversion_capture_coverage_conflict")).toMatchObject({
        accepted:{[first]:g.invoice[first]},invoice:{[first]:shifted},payment_id:before.payments[0]!.id,case_id:before.cases[0]!.id});
      // A subsequent perfectly matching full proof must not silently clear the contradiction.
      await gap(a,s);await rt.restart();proof=g;expect(await rt.observe(a,s)).toBe("review");
      const after=await learnedCoverage(a);expect(after).toHaveLength(3);
      expect(after).toEqual(expect.arrayContaining(conflicted));
      expect(after.filter(x=>x.kind==="conversion_capture_coverage_boundary").map(x=>[x.field,x.value]))
        .toEqual([["periodEnd",g.invoice.periodEnd],["periodStart",g.invoice.periodStart]]);
      await gap(a,s);expect(await rt.observe(a,s)).toBe("review");expect(await learnedCoverage(a)).toEqual(after);
      expect(await coverageLedger(a)).toEqual(before);
      expect(await snapshot(a)).toMatchObject({payments:1,receipts:0,conversions:0,active:0,grants:0,refunds:0});
      expect(await check(db,f.owner,"read")).toBe(false);
    }
  }finally{await rt.close();}
});

test("C02 E2-16c conflicting partial end is a durable review veto even before any complete read",async()=>{
  const {f,a,s,g}=await dateFixture();let proof:ConversionCaptureProof=partialCoverage(g,"both");
  const rt=await runtime(a,async()=>proof);
  try{
    await waitFor(g.charge.capturedAt);expect(await rt.observe(a,s)).toBe("review");
    const before=await coverageLedger(a);
    await gap(a,s);proof=partialCoverage(g,"start");expect(await rt.observe(a,s)).toBe("review");
    await gap(a,s);const changed={...g,invoice:{...g.invoice,periodEnd:await incrementMicrosecond(g.invoice.periodEnd)}};
    proof=partialCoverage(changed,"start");expect(await rt.observe(a,s)).toBe("review");const history=await learnedCoverage(a);
    expect(history.map(r=>r.kind).sort()).toEqual(["conversion_capture_coverage_boundary","conversion_capture_coverage_conflict"]);
    expect(history.find(r=>r.kind==="conversion_capture_coverage_conflict")).toMatchObject({accepted:{periodEnd:g.invoice.periodEnd},invoice:{periodEnd:changed.invoice.periodEnd}});
    await gap(a,s);await rt.restart();proof=g;expect(await rt.observe(a,s)).toBe("review");
    const after=await learnedCoverage(a);expect(after).toHaveLength(3);expect(after).toEqual(expect.arrayContaining(history));
    expect(await coverageLedger(a)).toEqual(before);expect(await check(db,f.owner,"read")).toBe(false);
  }finally{await rt.close();}
});

test("C02 E2-16c omitted known elapsed paid end makes partial coverage final; a longer full cannot reopen",async()=>{
  const {f,a,s,g}=await dateFixture(),short={...g,invoice:{...g.invoice,periodEnd:iso(new Date(Date.parse(s.trialEnd)+5500))}};
  let proof:ConversionCaptureProof=partialCoverage(g,"both");
  const rt=await runtime(a,async()=>proof);
  try{
    await waitFor(g.charge.capturedAt);expect(await rt.observe(a,s)).toBe("review");const before=await coverageLedger(a);
    await gap(a,s);proof=partialCoverage(short,"start");expect(await rt.observe(a,s)).toBe("review");
    await gap(a,s);await waitFor(short.invoice.periodEnd);await rt.restart();proof=partialCoverage(g,"both");
    expect(await rt.observe(a,s)).toBe("applied");
    const final=(await pool.query(`SELECT facts->'acceptedCoverage' AS accepted FROM ${schema}.payment_events WHERE customer_id=$1 AND kind='conversion_capture_coverage_final'`,[a.customerId])).rows;
    expect(final).toEqual([{accepted:{periodEnd:short.invoice.periodEnd}}]);
    await gap(a,s);proof=g;expect(await rt.observe(a,s)).toBe("review");expect(await coverageLedger(a)).toEqual(before);
    await gap(a,s);proof=short;expect(await rt.observe(a,s)).toBe("applied");expect(await coverageLedger(a)).toEqual(before);
    expect(await snapshot(a)).toMatchObject({payments:1,receipts:0,active:0,conversions:0,refunds:0});expect(await check(db,f.owner,"read")).toBe(false);
  }finally{await rt.close();}
});

for(const mode of ["immediate","period_end"] as const) test(`C02 E2-16c ${mode} veto after learned date blocks later complete matching proof`,async()=>{
  const {f,a,s,g}=await dateFixture();let proof:ConversionCaptureProof=partialCoverage(g,"both");
  const rt=await runtime(a,async()=>proof);
  try{
    await waitFor(g.charge.capturedAt);expect(await rt.observe(a,s)).toBe("review");const before=await coverageLedger(a);
    await gap(a,s);proof=partialCoverage(g,"start");expect(await rt.observe(a,s)).toBe("review");
    await expire(f);expect(await canceled(f,mode)).toBe("completed");
    await gap(a,s);await rt.restart();proof=g;expect(await rt.observe(a,s)).toBe("applied");
    expect(await coverageLedger(a)).toEqual(before);const evidence=await learnedCoverage(a);expect(evidence.map(x=>[x.field,x.value])).toEqual([["periodEnd",g.invoice.periodEnd],["periodStart",g.invoice.periodStart]]);
    expect(await snapshot(a)).toMatchObject({payments:1,receipts:0,veto:1,active:0,conversions:0,refunds:0});expect(await check(db,f.owner,"read")).toBe(false);
  }finally{await rt.close();}
});

for(const loss of ["rollback","commit_ack"] as const) test(`C02 E2-16c learned boundary ${loss} preserves payment history and only committed boundary evidence`,async()=>{
  const {f,a,s,g}=await dateFixture(),initial=await runtime(a,async()=>partialCoverage(g,"both"));
  try{await waitFor(g.charge.capturedAt);expect(await initial.observe(a,s)).toBe("review");}finally{await initial.close();}
  const before=await coverageLedger(a);await gap(a,s);
  let faulted=false;
  const faultPool:PgPoolLike={query:()=>{throw Error("pinned only");},async connect(){
    const c=await pool.connect();let recorded=false;
    return {async query<T>(q:PgQueryConfig){
      if(loss==="rollback"&&recorded&&q.text==="COMMIT"&&!faulted){faulted=true;await c.query("SELECT 1/0");}
      const r=await c.query({text:q.text,values:[...(q.values??[])],...(q.types===undefined?{}:{types:q.types})});
      if(/^insert into .*"payment_events"/i.test(q.text)&&q.values?.includes("conversion_capture_coverage_boundary")) recorded=true;
      if(loss==="commit_ack"&&recorded&&q.text==="COMMIT"&&!faulted){faulted=true;throw Object.assign(Error("synthetic boundary lost ACK"),{code:"ECONNRESET"});}
      return {command:r.command,rowCount:r.rowCount,rows:r.rows as T[]};
    },release:e=>c.release(e)};
  }};
  const faulty=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:faultPool,schema}));
  const failed=await runtime(a,async()=>partialCoverage(g,"end"),()=>credential(a),faulty);
  try{await expect(failed.observe(a,s)).rejects.toBeDefined();}finally{await failed.close();await faulty.close();}
  expect(faulted).toBe(true);const observed=await learnedCoverage(a);expect(observed).toHaveLength(loss==="rollback"?0:1);
  expect(await coverageLedger(a)).toEqual(before);
  let proof:ConversionCaptureProof=partialCoverage(g,"end");const rt=await runtime(a,async()=>proof);
  try{
    await gap(a,s);expect(await rt.observe(a,s)).toBe("review");
    const learned=await learnedCoverage(a);expect(learned).toHaveLength(1);
    if(loss==="commit_ack")expect(learned).toEqual(observed);
    await gap(a,s);await rt.restart();proof={...g,invoice:{...g.invoice,periodStart:await incrementMicrosecond(g.invoice.periodStart)}};
    expect(await rt.observe(a,s)).toBe("review");expect(await learnedCoverage(a)).toHaveLength(2);
    expect(await coverageLedger(a)).toEqual(before);expect(await check(db,f.owner,"read")).toBe(false);
  }finally{await rt.close();}
});

test("C02 E2-16c concurrent alias read cannot overwrite a learned date in flight",async()=>{
  const {f,a,s,g}=await dateFixture();let proof:ConversionCaptureProof=partialCoverage(g,"both"),hold=false;
  let entered!:()=>void,release!:()=>void;
  const during=new Promise<void>(r=>entered=r),barrier=new Promise<void>(r=>release=r);
  const rt=await runtime(a,async()=>{const current=proof;if(hold){hold=false;entered();await barrier;}return current;});
  try{
    await waitFor(g.charge.capturedAt);expect(await rt.observe(a,s)).toBe("review");const before=await coverageLedger(a);
    await gap(a,s);proof=partialCoverage(g,"start");hold=true;const first=rt.observe(a,s);
    await Promise.race([during,first.then(()=>{throw Error("read returned before barrier");})]);
    const changed={...g,invoice:{...g.invoice,periodEnd:await incrementMicrosecond(g.invoice.periodEnd)}};
    proof=changed;
    try{expect(await rt.observe(a,s)).toBe("busy");}finally{release();}
    expect(await first).toBe("review");expect(await learnedCoverage(a)).toMatchObject([{field:"periodEnd",value:g.invoice.periodEnd}]);
    await gap(a,s);await rt.restart();expect(await rt.observe(a,s)).toBe("review");
    expect(await learnedCoverage(a)).toHaveLength(2);
    await gap(a,s);proof=g;expect(await rt.observe(a,s)).toBe("review");expect(await coverageLedger(a)).toEqual(before);expect(await check(db,f.owner,"read")).toBe(false);
  }finally{await rt.close();}
});

test("C02 E2-16c learned date and contradiction remain scoped to the first captured charge, not a distinct winner",async()=>{
  const {f,a,s,g}=await dateFixture(),short={...g,invoice:{...g.invoice,periodEnd:iso(new Date(Date.parse(s.trialEnd)+5500))}};
  const other=structuredClone(g);other.intent.chargeId=other.charge.id="ch_"+id().replaceAll("-","");
  let proof:ConversionCaptureProof=partialCoverage(g,"both");const rt=await runtime(a,async()=>proof);
  try{
    await waitFor(g.charge.capturedAt);expect(await rt.observe(a,s)).toBe("review");const before=await coverageLedger(a);
    await gap(a,s);proof=partialCoverage(short,"start");expect(await rt.observe(a,s)).toBe("review");
    await gap(a,s);await rt.restart();proof=g;expect(await rt.observe(a,s)).toBe("review");expect(await learnedCoverage(a)).toHaveLength(2);
    await gap(a,s);proof=other;expect(await rt.observe(a,s)).toBe("applied");
    const after=await coverageLedger(a);expect(after.payments.map(p=>p.capture_id).sort()).toEqual([g.charge.id,other.charge.id].sort());
    expect(after.cases).toEqual(before.cases);expect(after.occurrences).toBe(1);
    expect((await pool.query(`SELECT p.capture_id FROM ${schema}.purchase_receipts r JOIN ${schema}.payments p ON p.id=r.payment_id WHERE r.customer_id=$1`,[a.customerId])).rows).toEqual([{capture_id:other.charge.id}]);
    await gap(a,s);proof=short;expect(await rt.observe(a,s)).toBe("applied");expect(await coverageLedger(a)).toEqual(after);
    expect((await learnedCoverage(a)).every(row=>row.capture_id===g.charge.id)).toBe(true);
    expect(await snapshot(a)).toMatchObject({payments:2,receipts:1,conversions:1,active:1,refunds:0});
    expect(await check(db,f.owner,"read")).toBe(true);
  }finally{await rt.close();}
});

test("genuine attributable amount mismatch retains actual quarantined money and review, not paid access",async()=>{
  const f=await fixture(4000),a=await f.purchase(),s=await sent(a),g=graph(s);
  g.invoice.amountMinor="1001";g.charge.amountMinor="1001";
  g.charge.capturedAt=(await pool.query(`SELECT to_char(($1::timestamptz+interval '1 microsecond') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,[s.trialEnd])).rows[0]!.at;
  const rt=await runtime(a,async()=>g);
  try{
    await waitFor(g.charge.capturedAt);expect(await rt.observe(a,s)).toBe("review");
    const actual=(await pool.query(`SELECT status,amount_minor,capture_id,to_char(captured_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS captured FROM ${schema}.payments WHERE customer_id=$1 AND capture_id=$2`,[a.customerId,g.charge.id])).rows;
    expect(actual).toEqual([{status:"quarantined",amount_minor:"1001",capture_id:g.charge.id,captured:g.charge.capturedAt}]);
    expect(await snapshot(a)).toMatchObject({receipts:0,active:0,conversions:0});
    await gap(a,s);expect(await rt.observe(a,s)).toBe("review");
    expect((await pool.query(`SELECT count(*)::int AS n FROM ${schema}.payments WHERE capture_id=$1`,[g.charge.id])).rows[0]!.n).toBe(1);
  }finally{await rt.close();}
});

test("signed invoice metadata alone with approved session but no genuine Stage 2 attempt never creates authority",async()=>{
  const f=await fixture(10000),a=await f.purchase();
  const fabricated:ConversionSend={attemptId:id(),paymentId:id(),commandId:id(),reference:"rqx-pay-"+id().replaceAll("-",""),
    requestKey:"synthetic-unbacked",projectId:a.projectId,environment:"test",accountId:a.binding.accountId,merchantRef:a.binding.merchantRef,
    remoteCustomerId:a.remoteCustomerId,credentialVersion:1,providerPlanId:f.plan.providerPlanId,amountMinor:a.amountMinor,currency:a.currency,
    route:a.route,trialEnd:a.trialEnd,captureBy:time(900000),activationCeiling:time(72*3600000),dispatchBy:a.trialEnd,noRecurringDebits:true};
  const g=graph(fabricated),rt=await runtime(a,async()=>g);
  try{await rt.invoice(g);await rt.sweep();expect(rt.reads()).toBe(0);expect(await snapshot(a)).toMatchObject({payments:0,receipts:0,conversions:0});
    expect((await pool.query(`SELECT count(*)::int AS n FROM ${schema}.provider_transactions WHERE customer_id=$1`,[a.customerId])).rows[0]!.n).toBe(0);}
  finally{await rt.close();}
});

for(const change of ["trial_end","revision","replacement","early_capture"] as const) test(`genuine capture with ineligible ${change} retains one surplus and no activation`,async()=>{
  const f=await fixture(4000),a=await f.purchase(),s=await sent(a),g=graph(s);
  await waitFor(s.trialEnd);
  if(change==="trial_end") await h.client.query(`UPDATE ${schema}.subscriptions SET trial_end=trial_end+interval '1 microsecond' WHERE id=$1`,[f.subscriptionId]);
  if(change==="revision") await tx(t=>approveRevision(t,a,{mode:"subscription",amountMinor:f.plan.amountMinor,currency:f.plan.currency,
    terms:{planKey:f.plan.planKey,planRevisionId:f.plan.id,planRevision:f.plan.revision,productRevision:f.plan.productRevision,
      features:f.plan.features,billingInterval:f.plan.interval,quoteVersion:2}}));
  if(change==="replacement") {
    await expire(f);
    await insert(h.client,schema,"subscriptions",{id:id(),project_id:projectId,environment:"test",customer_id:a.customerId,
      plan_key:a.planKey,account_id:a.binding.accountId,plan_revision_id:a.planRevisionId,state:"incomplete",auto_renew:false});
  }
  if(change==="early_capture") {g.invoice.periodStart=iso(new Date(Date.parse(s.trialEnd)-1000));g.charge.capturedAt=g.invoice.periodStart;}
  const rt=await runtime(a,async()=>g);
  try{expect(await rt.observe(a,s)).toBe("applied");expect(await snapshot(a)).toMatchObject({payments:1,receipts:0,surplus:1,active:0,conversions:0});
    const original=(await pool.query(`SELECT account_id,remote_id,paid_from FROM ${schema}.subscriptions WHERE id=$1`,[f.subscriptionId])).rows[0];
    expect(original).toEqual({account_id:null,remote_id:null,paid_from:null});}
  finally{await rt.close();}
});

test("winner item can support separately verified later invoice; first invoice replay and loser alias cannot become renewal",async()=>{
  const f=await fixture(6500),x=await two(f);
  const orderId=await tx(t=>createOrder(t,f.owner,id()));
  const revisionId=await tx(t=>approveRevision(t,{...f.owner,orderId},{mode:"subscription",amountMinor:f.plan.amountMinor,currency:f.plan.currency,
    terms:{planKey:f.plan.planKey,planRevisionId:f.plan.id,planRevision:f.plan.revision,productRevision:f.plan.productRevision,
      features:f.plan.features,billingInterval:f.plan.interval}}));
  const invoiceId="in_"+id().replaceAll("-",""),reference=generateReference("payment"),captureId="ch_"+id().replaceAll("-","");
  const renewalTarget={...f.owner,subscriptionId:f.subscriptionId,orderId,revisionId,planRevisionId:f.plan.id};
  let renewalReads=0;
  const reader:QualifiedSubscriptionReader={async lookup(input){
    if(input.subscriptionId!==f.subscriptionId||input.invoiceId!==invoiceId) return {kind:"none"};
    renewalReads++;
    const billing={source:"lookup" as const,binding:f.binding,customerId:f.owner.customerId,orderId,revisionId,
      remoteCustomerId:x.g1.session.customerId,remoteSubscriptionId:x.g1.subscription.id,remoteItemId:x.g1.item.id,
      providerPlanId:f.plan.providerPlanId,invoiceRef:invoiceId,amountMinor:f.plan.amountMinor,currency:f.plan.currency,
      periodStart:new Date(x.g1.invoice.periodEnd),periodEnd:new Date(Date.parse(x.g1.invoice.periodEnd)+30*86400000),collection:"paid" as const};
    const capture={kind:"capture" as const,binding:f.binding,customerId:f.owner.customerId,remoteCustomerId:x.g1.session.customerId,
      reference,revisionId,mode:"subscription" as const,amountMinor:f.plan.amountMinor,currency:f.plan.currency,factKey:id(),source:"lookup" as const,
      correlationId:id(),generation:"0",captureId,capturedAt:new Date(),remoteItemId:x.g1.item.id};
    return {kind:"renewal",target:renewalTarget,evidence:{kind:"capture",billing,capture,attempt:{reference},itemIds:[x.g1.item.id]},policy};
  }};
  const rt=await runtime(x.a,async r=>r.attemptId===x.s1.attemptId?x.g1:r.attemptId===x.s2.attemptId?x.g2:{kind:"review"},
    ()=>credential(x.a),db,reader);
  try{
    await waitFor(x.a.trialEnd);expect(await rt.observe(x.a,x.s1)).toBe("applied");await gap(x.a,x.s1);
    expect(await rt.observe(x.b,x.s2)).toBe("applied");await gap(x.b,x.s2);
    // A later invoice may carry the original reference, but cannot be reapplied as first collection.
    await rt.invoice({...x.g1,invoice:{...x.g1.invoice,id:invoiceId}},"subscription_cycle");await rt.sweep();
    expect(renewalReads).toBe(1);
    expect(await snapshot(x.a)).toMatchObject({payments:3,receipts:2,surplus:1,conversions:1,active:1});
    await gap(x.a,x.s1);await rt.invoice(x.g1);await rt.sweep();
    expect(renewalReads).toBe(1);expect(await snapshot(x.a)).toMatchObject({payments:3,receipts:2,surplus:1,conversions:1});
    // A distinct invoice hint from the losing remote subscription must never
    // fall through to the bound winner's qualified renewal reader.
    await gap(x.a,x.s1);
    await rt.invoice({...x.g2,invoice:{...x.g2.invoice,id:"in_"+id().replaceAll("-","")}},"subscription_cycle");
    await rt.sweep();
    expect(renewalReads).toBe(1);expect(await snapshot(x.a)).toMatchObject({payments:3,receipts:2,surplus:1,conversions:1});
  }finally{await rt.close();}
});
}
