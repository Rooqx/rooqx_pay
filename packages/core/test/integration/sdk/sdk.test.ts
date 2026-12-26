import { afterAll,beforeAll,expect,test } from "vitest";
import { Pool } from "pg";
import { createPay } from "../../../src";
import type { CheckoutInput,Pay,PayConfig } from "../../../src/types";
import { startPostgres,type PostgresHarness } from "../postgres";
import { provision,installConversionSchema,roles,insert } from "../owner-integration-fixtures";
import { createDatabaseClientFromConfig,type DatabaseClient } from "../../../src/infra/database/client";
import { parseConfig } from "../../../src/foundation/config";
import type { DatabaseSchema } from "../../../src/infra/database/schema";
import { runTransaction,type DatabaseTransaction } from "../../../src/infra/database/transaction";
import { generateUuidV7 as id } from "../../../src/infra/database/uuid";
import { resolveCustomer,bindProviderCustomer } from "../../../src/domain/customers";
import { claimCheckout } from "../../../src/domain/checkout/attempts";
import { settleObservation } from "../../../src/domain/settlement";
import { persistPlanRevision } from "../../../src/domain/subscriptions";
import { authorizeQuote,deliverOrder,persistQuote } from "./host-example";
import { stripe } from "../../../src/infra/providers/stripe";
import { createHash,createHmac } from "node:crypto";

const schema="sdk_035",origin="https://shop.example",nonce=id();
let h:PostgresHarness,pool:Pool,host:Pool,db:DatabaseClient<DatabaseSchema>,pay:Pay,config:PayConfig;
let projectId:string,customerId:string,otherId:string,accountId:string,remoteCustomerId:string;
let allowForeign=false;
let binding:{projectId:string;environment:"test";accountId:string;provider:"stripe";merchantRef:string};

async function tx<T>(work:(t:DatabaseTransaction<DatabaseSchema>)=>Promise<T>) {
  const r=await runTransaction(db,work);if(r.status!=="committed")throw r.error;return r.value;
}
beforeAll(async()=>{
  h=await startPostgres();await provision(h);await installConversionSchema(h,schema);
  projectId=(await h.client.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
  await h.client.query(`INSERT INTO ${schema}.privacy_scopes(project_id,environment,installation_id,readiness_nonce,ready) VALUES($1,'test','sdk-install',$2,true)`,[projectId,nonce]);
  pool=new Pool({connectionString:h.databaseUrl,options:`-c role=${roles.runtime}`,max:16});
  host=new Pool({connectionString:h.databaseUrl});
  for(const q of [
    "CREATE TABLE host_orders(reference text PRIMARY KEY,customer_id text,project_id text,environment text,revision int,amount_minor int,currency text,actor_id text NOT NULL,identity jsonb NOT NULL,approval jsonb NOT NULL,paid boolean DEFAULT false)",
    "CREATE TABLE host_receipts(id text PRIMARY KEY,reference text,payment text)",
    "CREATE TABLE host_fulfillment(reference text PRIMARY KEY,receipt_id text UNIQUE)"]) await host.query(q);
  db=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:pool,schema}));
  const scope={projectId,environment:"test" as const};
  for(const local of ["owner","foreign"]) {
    const identity={externalId:local},o=await tx(t=>resolveCustomer(t,scope,identity,{scope,identity}));
    if(local==="owner") customerId=o.customerId;else otherId=o.customerId;
  }
  accountId=id();binding={...scope,accountId,provider:"stripe",merchantRef:"acct_synthetic"};remoteCustomerId="cus_sdk";
  await insert(h.client,schema,"merchant_provider_accounts",{id:accountId,project_id:projectId,environment:"test",provider:"stripe",merchant_ref:binding.merchantRef,verified_at:new Date(Date.now()-1000)});
  await insert(h.client,schema,"credential_versions",{id:id(),project_id:projectId,environment:"test",account_id:accountId,purpose:"api",version:1,source:"environment",activated_at:new Date(Date.now()-1000)});
  await tx(t=>bindProviderCustomer(t,{...scope,customerId},binding,remoteCustomerId,{customer:{...scope,customerId},binding,remoteId:remoteCustomerId}));
  const pinned=await tx(t=>persistPlanRevision(t,{...scope,accountId,providerPlanId:"price_sdk",planKey:"pro",revision:1,amountMinor:1000n,currency:"USD",interval:"month",productRevision:"v1",features:["pro"]}));
  config={...scope,deployment:"local",database:pool,schema,appOrigin:origin,allowedDestinations:[origin+"/ok",origin+"/cancel"],
    providers:[{provider:"stripe",accountId,merchantRef:binding.merchantRef}],routing:{byCurrency:{USD:"stripe"}},
    plans:{pro:{amountMinor:1000,currency:"USD",interval:"month",entitlements:["pro"],trialDays:3}},planRevisions:{pro:pinned.id},
    privacy:{installationId:"sdk-install",readinessNonce:nonce},status:{rateKey:createHash("sha256").update("synthetic-status").digest(),clientIp:()=>"127.0.0.1"},
    hooks:{onPaymentSucceeded:async r=>deliverOrder(host,r)},
    authorize:async r=>{
      if(r.projectId!==projectId||r.environment!=="test") return null;
      if(r.operation==="checkout.create") return authorizeQuote(host,principal(),r);
      if(r.identity.customerId!==customerId&&!allowForeign) return null;
      return {actorId:"host",projectId,environment:"test",identity:r.identity};
    }};
  pay=createPay(config);
});
afterAll(async()=>{await pay?.close();await db?.close();await pool?.end();await host?.end();await h?.stop();});
const principal=()=>({actorId:"host",projectId,environment:"test" as const,identity:{customerId}});
const registration=()=>({provider:"stripe" as const,accountId,merchantRef:binding.merchantRef});
async function approve(input:CheckoutInput) {
  await persistQuote(host,principal(),"host",customerId,input,registration());
}
function checkout(mode:"payment"|"credits"="payment"):CheckoutInput {
  const common={customerId,order:{reference:id(),revision:1},currency:"USD" as const,amountMinor:100,successUrl:origin+"/ok",cancelUrl:origin+"/cancel",idempotencyKey:id()};
  return mode==="payment"?{...common,mode}:{...common,mode,creditAmount:25};
}
async function syntheticCapture(input:CheckoutInput,sessionId:string) {
  const s=await tx(t=>t.db.selectFrom("checkout_sessions").selectAll().where("id","=",sessionId).executeTakeFirstOrThrow());
  const target={...binding,customerId,orderId:s.order_id,sessionId,binding,credentialVersion:1,route:{method:"card" as const,region:"US",apiVersion:"2025-03-31.basil"}};
  const claim=await tx(t=>claimCheckout(t,target));
  if(claim.kind!=="dispatch")throw Error("expected first synthetic claim");
  const f={kind:"capture" as const,captureId:id(),capturedAt:new Date(),binding,customerId,remoteCustomerId,reference:claim.reference,revisionId:s.revision_id,
    mode:input.mode,amountMinor:100n,currency:"USD",factKey:id(),source:"lookup" as const,correlationId:id(),generation:claim.claim.generation};
  const result=await tx(t=>settleObservation(t,claim.claim,f,{destination:"sdk",assignee:"review"}));
  expect(await tx(t=>settleObservation(t,claim.claim,f,{destination:"sdk",assignee:"review"}))).toEqual(result);
  return result;
}
test("authorized checkout converges, browser status has no receipt, and one host effect survives hook replay",async()=>{
  const input={...checkout(),features:["download"]} as CheckoutInput;await approve(input);
  const [a,b]=await Promise.all([pay.checkout.create(input),pay.checkout.create(input)]);
  expect(a.sessionId).toBe(b.sessionId);expect(a.checkoutUrl).not.toBe(b.checkoutUrl);
  const token=a.checkoutUrl.split("/").at(-1)!;
  const commands=await pool.query(`SELECT row_to_json(i)::text AS j FROM ${schema}.idempotency_keys i WHERE resource_id=$1`,[a.sessionId]);
  expect(commands.rows[0].j).not.toContain(token);
  expect((await pool.query(`SELECT encode(token_hash,'hex') AS d FROM ${schema}.checkout_tokens WHERE session_id=$1`,[a.sessionId])).rows.map(x=>x.d)).toContain(createHash("sha256").update(token).digest("hex"));
  const request=new Request(origin+"/api/pay/sessions/"+token+"/status");
  expect(await (await pay.nextHandler().GET(request)).json()).toEqual({state:"pending",pollAfterMs:3000});
  await expect(pay.checkout.create({...input,amountMinor:101} as CheckoutInput)).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  const before=await pay.checkout.getSession({customerId,sessionId:a.sessionId,orderReference:input.order.reference,orderRevision:1});
  expect(before.receipt).toBeNull();
  expect((await syntheticCapture(input,a.sessionId)).disposition).toBe("fulfilled");
  const result=await pay.checkout.getSession({customerId,sessionId:a.sessionId,orderReference:input.order.reference,orderRevision:1});
  expect(result.receipt).not.toBeNull();const receipt=result.receipt!;
  expect(await pay.entitlements.check(customerId,"download")).toBe(true);
  expect(await (await pay.nextHandler().GET(new Request(request.url))).json()).toEqual({state:"completed",pollAfterMs:null});
  allowForeign=true;
  await expect(pay.checkout.getSession({customerId:otherId,sessionId:a.sessionId,orderReference:input.order.reference,orderRevision:1})).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  allowForeign=false;
  await Promise.all([deliverOrder(host,receipt),pay.deliverHooks()]);
  await deliverOrder(host,receipt);
  await pool.query(`UPDATE ${schema}.hook_deliveries SET state='pending',next_reconcile_at=clock_timestamp() WHERE receipt_id=$1`,[receipt.id]);
  await pay.deliverHooks();
  expect((await host.query("SELECT count(*)::int AS n FROM host_fulfillment")).rows[0].n).toBe(1);
  expect((await host.query("SELECT count(*)::int AS n FROM host_receipts")).rows[0].n).toBe(1);
});
test("credit grant and deduction use stable command; purchased credits fulfilled only by core",async()=>{
  const x={customerId,units:7,reason:"bonus",idempotencyKey:id()};
  expect(await pay.credits.grant(x)).toEqual(await pay.credits.grant(x));
  await expect(pay.credits.grant({...x,units:9})).rejects.toMatchObject({code:"IDEMPOTENCY_CONFLICT"});
  expect((await pool.query(`SELECT count(*)::int n FROM ${schema}.audit_logs WHERE action='command.claim' AND outcome='conflict'`)).rows[0].n).toBeGreaterThan(0);
  const d={...x,units:3,idempotencyKey:id()};
  expect(await pay.credits.deduct(d)).toEqual(await pay.credits.deduct(d));
  expect(await pay.credits.getBalance(customerId)).toEqual({available:4,held:0,expired:0});
  await expect(pay.credits.deduct({...d,units:100,idempotencyKey:id()})).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  const input=checkout("credits");await approve(input);const a=await pay.checkout.create(input);
  await syntheticCapture(input,a.sessionId);
  expect(await pay.credits.getBalance(customerId)).toMatchObject({available:29});
  const page=await pay.credits.getHistory({customerId,limit:1});expect(page.items).toHaveLength(1);expect(page.nextCursor).not.toBeNull();
  expect((await pay.credits.getHistory({customerId,cursor:page.nextCursor!})).items.length).toBeGreaterThan(0);
});
test("cardless trial, entitlement and cancellation reuse local domain; ordinary subscription checkout refused",async()=>{
  const v={customerId,planId:"pro",idempotencyKey:id()};
  const a=await pay.subscriptions.startTrial(v);expect(await pay.subscriptions.startTrial(v)).toEqual(a);
  expect(await pay.entitlements.check(customerId,"pro")).toBe(true);
  const sub=await pay.subscriptions.get({customerId,...a});expect(sub.state).toBe("trialing");
  expect((await pay.subscriptions.list({customerId,limit:1})).items[0]?.subscriptionId).toBe(a.subscriptionId);
  expect(await pay.subscriptions.extendTrial({customerId,...a,end:new Date(sub.trialEnd!.getTime()+86400000),reason:"support",idempotencyKey:id()})).toEqual({status:"completed"});
  await expect(pay.checkout.create({customerId,order:{reference:id(),revision:1},mode:"subscription",planId:"pro",successUrl:origin+"/ok",cancelUrl:origin+"/cancel"})).rejects.toMatchObject({code:"UNSUPPORTED_CAPABILITY"});
  expect(await pay.subscriptions.cancel({customerId,...a,reason:"requested",idempotencyKey:id()})).toEqual({status:"completed"});
});
test("refund is an authorized persisted reservation, not provider success",async()=>{
  const input=checkout();await approve(input);
  const session=await pay.checkout.create(input);
  expect((await syntheticCapture(input,session.sessionId)).disposition).toBe("fulfilled");
  const paid=await pay.checkout.getSession({customerId,sessionId:session.sessionId,orderReference:input.order.reference,orderRevision:1});
  expect(paid.receipt).not.toBeNull();
  const v={customerId,paymentId:paid.receipt!.paymentId,amountMinor:25,reason:"return",idempotencyKey:id()};
  const a=await pay.refunds.create(v);expect(a.status).toBe("pending");
  expect(await pay.refunds.create(v)).toEqual(a);
  expect(await pay.refunds.get({customerId,paymentId:v.paymentId,refundId:a.id})).toEqual(a);
  expect((await pay.refunds.list({customerId,paymentId:v.paymentId})).items).toContainEqual(a);
  await expect(pay.refunds.create({...v,amountMinor:101,idempotencyKey:id()})).rejects.toBeDefined();
  await expect(pay.refunds.create({...v,amountMinor:76,idempotencyKey:id()})).rejects.toBeDefined();
  allowForeign=true;
  try {await expect(pay.refunds.get({customerId:otherId,paymentId:v.paymentId,refundId:a.id})).rejects.toBeDefined();}
  finally{allowForeign=false;}
  const rows=await pool.query(`SELECT amount_minor,status,sent_at,remote_id,attempts FROM ${schema}.refunds WHERE payment_id=$1`,[v.paymentId]);
  expect(rows.rows).toMatchObject([{amount_minor:"25",status:"pending",sent_at:null,remote_id:null,attempts:0}]);
});
test("SDK closes only owned resources; stale privacy nonce fails before reads",async()=>{
  const another=createPay({...config,privacy:{installationId:"sdk-install",readinessNonce:id()}});
  await expect(another.credits.getBalance(customerId)).rejects.toMatchObject({code:"OUTCOME_UNKNOWN"});
  await another.close();expect((await pool.query("SELECT 1 n")).rows[0].n).toBe(1);
});

test("signed raw webhook is durably deduplicated via public SDK; tampered bytes cannot admit",async()=>{
  const secret="whsec_synthetic_035",providerScope={provider:"stripe" as const,environment:"test" as const,merchantRef:binding.merchantRef,apiVersion:"2025-03-31.basil"};
  const adapter=stripe({scope:providerScope,capabilities:[],credential:{scope:providerScope,readSecret:()=>"sk_test_synthetic"},webhookVersion:providerScope.apiVersion,
    readWebhookSecret:()=>secret,authorize:()=>undefined,webhookExpectation:()=>undefined});
  const another=createPay({...config,webhooks:[{provider:"stripe",adapter,admit:async()=>true}]});
  try {
    const input=checkout();await approve(input);const session=await pay.checkout.create(input);
    await syntheticCapture(input,session.sessionId);
    const transaction=(await pool.query(`SELECT reference FROM ${schema}.provider_transactions WHERE session_id=$1`,[session.sessionId])).rows[0].reference as string;
    const t=Math.floor(Date.now()/1000);
    const body=JSON.stringify({id:"evt_sdk_synthetic",object:"event",created:t,livemode:false,api_version:providerScope.apiVersion,type:"checkout.session.completed",data:{object:{
      id:"cs_test_synthetic",object:"checkout.session",created:t,livemode:false,mode:"payment",currency:"usd",amount_total:100,client_reference_id:transaction,
      metadata:{reference:transaction,operation_id:"op_payment"},status:"complete",payment_status:"paid",payment_intent:null,subscription:null,invoice:null,customer:null,url:null}}});
    const signature="t="+t+",v1="+createHmac("sha256",secret).update(t+"."+body).digest("hex");
    const send=(raw:string)=>another.nextHandler().POST(new Request(origin+"/api/pay/webhooks/stripe",{method:"POST",body:raw,headers:{"Stripe-Signature":signature}}));
    expect((await send(body)).status).toBe(200);expect((await send(body)).status).toBe(200);expect((await send(body+" ")).status).toBe(401);
    expect((await pool.query(`SELECT count(*)::int n FROM ${schema}.webhook_events WHERE event_id='evt_sdk_synthetic'`)).rows[0].n).toBe(1);
    const events=await pool.query(`SELECT row_to_json(w)::text AS j FROM ${schema}.webhook_events w WHERE event_id='evt_sdk_synthetic'`);
    expect(events.rows[0].j).not.toContain(secret);expect(events.rows[0].j).not.toContain(signature);
  }finally{await another.close();}
});

test("guest mirror requires exact trusted contact; raw email and metadata stay outside core",async()=>{
  const identity={externalId:"guest_"+id(),email:"guest@example.test"};
  const input:CheckoutInput={customer:identity,order:{reference:id(),revision:1},mode:"payment",amountMinor:100,currency:"USD",successUrl:origin+"/ok",cancelUrl:origin+"/cancel"};
  const guestPrincipal={actorId:"guest-host",projectId,environment:"test" as const,identity:{customer:identity}};
  // The guest has an authenticated host identity before any core customer exists.
  // This preparation-only case does not deliver a receipt or claim a core ID.
  await persistQuote(host,guestPrincipal,"guest-host",identity.externalId,input,registration());
  expect((await pool.query(`SELECT id FROM ${schema}.customers WHERE external_id=$1`,[identity.externalId])).rowCount).toBe(0);
  const guest=createPay({...config,resolveCustomer:externalId=>externalId===identity.externalId?identity:null,
    authorize:r=>authorizeQuote(host,guestPrincipal,r)});
  try {
    await expect(guest.checkout.create({...input,customer:{...identity,email:"changed@example.test"}})).rejects.toMatchObject({code:"VALIDATION_ERROR"});
    const a=await guest.checkout.create(input),b=await guest.checkout.create(input);expect(a.sessionId).toBe(b.sessionId);
    const rows=(await pool.query(`SELECT row_to_json(c)::text AS data FROM ${schema}.customers c WHERE external_id=$1`,[identity.externalId])).rows;
    expect(rows).toHaveLength(1);expect(rows[0].data).not.toContain(identity.email);
  }finally{await guest.close();}
});

test("an authorized replay cannot reissue a capability for an order put on hold",async()=>{
  const input=checkout();await approve(input);const result=await pay.checkout.create(input);
  await pool.query(`UPDATE ${schema}.orders SET hold_reason='synthetic_hold' WHERE external_ref=$1`,[input.order.reference]);
  await expect(pay.checkout.create(input)).rejects.toMatchObject({code:"SESSION_EXPIRED"});
  expect((await pool.query(`SELECT count(*)::int n FROM ${schema}.checkout_tokens WHERE session_id=$1`,[result.sessionId])).rows[0].n).toBe(1);
  expect((await pool.query(`SELECT count(*)::int n FROM ${schema}.provider_transactions WHERE session_id=$1`,[result.sessionId])).rows[0].n).toBe(0);
});

test("F27 approval for 25 credits cannot authorize 250 at the same price, including replay",async()=>{
  const expected=checkout("credits");await approve(expected);
  const prior=await pay.credits.getBalance(customerId);
  const changed={...expected,creditAmount:250} as CheckoutInput;
  await expect(pay.checkout.create(changed)).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  expect((await pool.query(`SELECT count(*)::int n FROM ${schema}.orders WHERE external_ref=$1`,[expected.order.reference])).rows[0].n).toBe(0);
  expect(await pay.credits.getBalance(customerId)).toEqual(prior);
  const valid=await pay.checkout.create(expected);
  await expect(pay.checkout.create(changed)).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  expect((await pool.query(`SELECT count(*)::int n FROM ${schema}.checkout_tokens WHERE session_id=$1`,[valid.sessionId])).rows[0].n).toBe(1);
  await syntheticCapture(expected,valid.sessionId);
  expect((await pay.credits.getBalance(customerId)).available).toBe(prior.available+25);
});
test("F27 approved download cannot gain an unapproved feature; persisted quote binds all terms",async()=>{
  const expected={...checkout(),features:["download"],order:{reference:id(),revision:1,reservationExpiresAt:new Date(Date.now()+600000),
    lineItems:[{lineId:"line1",sku:"download",quantity:1,unitAmountMinor:100,taxMinor:0,discountMinor:0}],shippingMinor:0,shippingTaxMinor:0}} as CheckoutInput;
  await approve(expected);
  const changes=[
    {...expected,features:["download","other"]},{...expected,customerId:otherId},{...expected,idempotencyKey:id()},
    {...expected,order:{...expected.order,revision:2}},{...expected,order:{...expected.order,reservationExpiresAt:new Date(Date.now()+900000)}},
    {...expected,presentation:"custom"},{...expected,successUrl:origin+"/cancel"},{...expected,cancelUrl:origin+"/ok"},
    {...expected,order:{...expected.order,lineItems:[{lineId:"line1",sku:"changed",quantity:1,unitAmountMinor:100,taxMinor:0,discountMinor:0}]}}
  ] as CheckoutInput[];
  for(const changed of changes) await expect(pay.checkout.create(changed)).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  expect((await pool.query(`SELECT count(*)::int n FROM ${schema}.orders WHERE external_ref=$1`,[expected.order.reference])).rows[0].n).toBe(0);
  const valid=await pay.checkout.create(expected);
  for(const changed of changes) await expect(pay.checkout.create(changed)).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  expect((await pool.query(`SELECT count(*)::int n FROM ${schema}.checkout_tokens WHERE session_id=$1`,[valid.sessionId])).rows[0].n).toBe(1);
  await syntheticCapture(expected,valid.sessionId);
  expect(await pay.entitlements.check(customerId,"download")).toBe(true);
  expect(await pay.entitlements.check(customerId,"other")).toBe(false);
});

test("F27 approved pack and resolved account cannot change on restart or replay",async()=>{
  const input={customerId,order:{reference:id(),revision:1},mode:"credits",packId:"bundle",successUrl:origin+"/ok",cancelUrl:origin+"/cancel",idempotencyKey:id()} as const;
  const pack={amountMinor:100,currency:"USD" as const,creditAmount:25};
  await persistQuote(host,principal(),"host",customerId,input,registration(),pack);
  const otherAccount={provider:"paystack" as const,accountId:id(),merchantRef:"merchant_synthetic"};
  await insert(h.client,schema,"merchant_provider_accounts",{id:otherAccount.accountId,project_id:projectId,environment:"test",provider:otherAccount.provider,merchant_ref:otherAccount.merchantRef,verified_at:new Date()});
  const valid=createPay({...config,packs:{bundle:pack}});
  const changed=createPay({...config,packs:{bundle:{...pack,creditAmount:250}}});
  const rerouted=createPay({...config,packs:{bundle:pack},providers:[registration(),otherAccount],routing:{byCurrency:{USD:"paystack"}}});
  try {
    await expect(changed.checkout.create(input)).rejects.toMatchObject({code:"VALIDATION_ERROR"});
    await expect(rerouted.checkout.create(input)).rejects.toMatchObject({code:"VALIDATION_ERROR"});
    expect((await pool.query(`SELECT count(*)::int n FROM ${schema}.orders WHERE external_ref=$1`,[input.order.reference])).rows[0].n).toBe(0);
    const session=await valid.checkout.create(input);
    await expect(changed.checkout.create(input)).rejects.toMatchObject({code:"VALIDATION_ERROR"});
    await expect(rerouted.checkout.create(input)).rejects.toMatchObject({code:"VALIDATION_ERROR"});
    expect((await pool.query(`SELECT count(*)::int n FROM ${schema}.checkout_tokens WHERE session_id=$1`,[session.sessionId])).rows[0].n).toBe(1);
    const prior=await valid.credits.getBalance(customerId);
    await syntheticCapture(input,session.sessionId);
    expect((await valid.credits.getBalance(customerId)).available).toBe(prior.available+25);
  } finally {await Promise.all([valid.close(),changed.close(),rerouted.close()]);}
});
