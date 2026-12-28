import { Pool } from "pg";
import { afterAll,beforeAll,expect,test } from "vitest";
import { RooqxError } from "../../src/foundation/errors";
import { parseConfig } from "../../src/foundation/config";
import { createDatabaseClientFromConfig,type DatabaseClient,type PgPoolLike,type PgQueryConfig } from "../../src/infra/database/client";
import type { DatabaseSchema } from "../../src/infra/database/schema";
import { runTransaction } from "../../src/infra/database/transaction";
import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { resolveCustomer,bindProviderCustomer } from "../../src/domain/customers";
import { approveRevision,createOrder,openCheckout,type CheckoutTx } from "../../src/domain/checkout/orders";
import { persistPlanRevision,startTrial,cancelSubscription } from "../../src/domain/subscriptions";
import { claimCheckout, markCheckoutUncertain } from "../../src/domain/checkout/attempts";
import { createConversionEndpoint,type ConversionRequest,type ConversionServices } from "../../src/interfaces/hosted-checkout/conversion";
import { claimCardlessConversion,gateConversionDispatch,type ConversionApproval } from "../../src/domain/checkout/conversion";
import type { ConversionSend } from "../../src/infra/providers/contract";
import { asRole,insert,installConversionSchema,provision,roles } from "./owner-integration-fixtures";
import { startPostgres,type PostgresHarness } from "./postgres";
import { closeSuiteResources,trackPoolRemovals,type PoolRemovals } from "./pool-cleanup";

const schema="e2_stage2";
let h:PostgresHarness, pool:Pool, db:DatabaseClient<DatabaseSchema>, removals:PoolRemovals, projectId:string;
const epoch={installationId:"synthetic-stage2",nonce:id()};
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
afterAll(()=>closeSuiteResources({label:"stage2",database:db,pool,removals,harness:h}));
async function tx<T>(fn:(t:CheckoutTx)=>Promise<T>) {
  const r=await runTransaction(db,fn);
  if(r.status!=="committed") throw r.error;
  return r.value;
}
async function fixture(trialMs=3600_000) {
  const scope={projectId,environment:"test" as const}, identity={externalId:id()};
  const owner=await tx(t=>resolveCustomer(t,scope,identity,{scope,identity}));
  const binding={...scope,accountId:id(),provider:"stripe" as const,merchantRef:"synthetic-"+id()};
  await insert(h.client,schema,"merchant_provider_accounts",{id:binding.accountId,project_id:projectId,environment:"test",
    provider:"stripe",merchant_ref:binding.merchantRef,verified_at:new Date(Date.now()-60_000)});
  await insert(h.client,schema,"credential_versions",{id:id(),project_id:projectId,environment:"test",account_id:binding.accountId,
    purpose:"api",version:1,source:"environment",activated_at:new Date(Date.now()-60_000)});
  const remoteCustomerId="synthetic-"+id();
  await tx(t=>bindProviderCustomer(t,owner,binding,remoteCustomerId,{customer:owner,binding,remoteId:remoteCustomerId}));
  const plan=await tx(t=>persistPlanRevision(t,{...scope,accountId:binding.accountId,providerPlanId:"synthetic-plan",
    planKey:"pro",revision:1,amountMinor:9007199254740993n,currency:"USD",interval:"month",productRevision:"v1",features:["read"]}));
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
      currency:plan.currency,binding,remoteCustomerId,credentialVersion:1,route:{method:"card",region:"US",apiVersion:"synthetic_v1"},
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
const rows=async(a:ConversionApproval)=>(await pool.query(`SELECT id,state,generation,lease_owner,conversion_policy,
  conversion_trial_end=conversion_capture_by-interval '15 minutes' AS capture_exact,
  conversion_activation_ceiling=conversion_capture_by+interval '72 hours' AS ceiling_exact,
  sent_at>=conversion_authorized_at AND sent_at<conversion_trial_end AS authorized_send,
  to_char(conversion_trial_end AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS t
  FROM ${schema}.provider_transactions WHERE conversion_trial_claim_id=$1 ORDER BY id`,[a.trialClaimId])).rows;
async function noEffects(a:ConversionApproval,n:number) {
  const r=await pool.query(`SELECT
  (SELECT count(*)::int FROM ${schema}.provider_transactions WHERE conversion_trial_claim_id=$1) AS attempts,
  (SELECT count(*)::int FROM ${schema}.payments WHERE customer_id=$2) AS payments,
  (SELECT count(*)::int FROM ${schema}.purchase_receipts WHERE customer_id=$2) AS receipts,
  (SELECT count(*)::int FROM ${schema}.entitlement_grants WHERE customer_id=$2) AS grants,
  (SELECT count(*)::int FROM ${schema}.billing_occurrences WHERE customer_id=$2) AS bills,
  (SELECT count(*)::int FROM ${schema}.payments WHERE customer_id=$2 AND (capture_id IS NOT NULL OR status='succeeded')) AS captures,
  (SELECT count(*)::int FROM ${schema}.subscriptions WHERE customer_id=$2) AS subscriptions,
  (SELECT count(*)::int FROM ${schema}.refunds WHERE customer_id=$2) AS refunds`,[a.trialClaimId,a.customerId]);
  expect(r.rows[0]).toEqual({attempts:n,payments:n,receipts:0,grants:0,bills:0,captures:0,subscriptions:1,refunds:0});
  console.info({stage2:"unsettled_graph",claimId:a.trialClaimId,...r.rows[0]});
  const sub=(await pool.query(`SELECT account_id,plan_revision_id,remote_id,paid_from,paid_through,auto_renew FROM ${schema}.subscriptions WHERE id=$1`,[a.subscriptionId])).rows[0];
  expect(sub).toEqual({account_id:null,plan_revision_id:null,remote_id:null,paid_from:null,paid_through:null,auto_renew:false});
}
async function verifyDurable(a:ConversionApproval,s:ConversionSend,checkCustomer=true) {
  // Separate restricted connection must see committed command, attempt, money,
  // immutable consent, route and gate and can take row locks NOWAIT during I/O.
  await asRole(h,roles.runtime,async c=>{
    await c.query("BEGIN");
    const r=await c.query(`SELECT a.id,a.state,a.request_key,a.reference,a.conversion_command_id,p.status,
      k.operation_kind,k.state AS command_state,k.outcome,k.resource_id,
      a.sent_at<a.conversion_trial_end AS timely,k.owner_scope,
      (SELECT count(*)::int FROM ${schema}.payment_events WHERE payment_id=p.id AND kind IN ('conversion_authorized','payment_route','conversion_dispatch_gate')) AS facts,
      (SELECT count(*)::int FROM ${schema}.audit_logs WHERE command_ref=k.id::text AND action='subscription.convert') AS audit
      FROM ${schema}.provider_transactions a JOIN ${schema}.payments p ON p.attempt_id=a.id
      JOIN ${schema}.idempotency_keys k ON k.id=a.conversion_command_id WHERE a.id=$1 FOR UPDATE OF a,p,k NOWAIT`,[s.attemptId]);
    expect(r.rows[0]).toMatchObject({id:s.attemptId,state:"sending",request_key:s.requestKey,reference:s.reference,
      conversion_command_id:s.commandId,status:"pending",operation_kind:"subscription.convert",command_state:"completed",
      outcome:"applied",resource_id:s.attemptId,timely:true,owner_scope:a.customerId,facts:3,audit:1});
    if(checkCustomer) await c.query(`SELECT id FROM ${schema}.customers WHERE id=$1 FOR UPDATE NOWAIT`,[a.customerId]);
    await c.query("ROLLBACK");
    console.info({stage2:"committed_before_synthetic_io",attemptId:s.attemptId,commandId:s.commandId,
      paymentId:s.paymentId,requestKey:s.requestKey,accountId:s.accountId,credentialVersion:s.credentialVersion,
      trialEnd:s.trialEnd,captureBy:s.captureBy,activationCeiling:s.activationCeiling,dispatchBy:s.dispatchBy,
      committedFacts:r.rows[0]!.facts,audit:r.rows[0]!.audit});
  });
  expect(s).toMatchObject({credentialVersion:a.credentialVersion,accountId:a.binding.accountId,amountMinor:a.amountMinor,
    trialEnd:a.trialEnd,noRecurringDebits:true,remoteCustomerId:a.remoteCustomerId});
}
function barrier(){let release!:()=>void;const wait=new Promise<void>(r=>{release=r;});return {wait,release};}

// Bound waits independently of Vitest's outer timeout so a failed assertion
// cannot strand a synthetic sender or a second real database request.
async function bounded<T>(promise:Promise<T>,label:string):Promise<T> {
  let timer:ReturnType<typeof setTimeout>|undefined;
  try {
    return await Promise.race([promise,new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>reject(Error("stage2 barrier timed out: "+label)),5000);
    })]);
  }finally{clearTimeout(timer);}
}
async function preciseApproval() {
  const f=await fixture();
  // Preserve a real sub-millisecond T; the original trial snapshot remains unchanged.
  await h.client.query(`UPDATE ${schema}.subscriptions SET trial_end=trial_end+interval '1 microsecond' WHERE id=$1`,[f.subscriptionId]);
  return f.purchase();
}
async function assertReplayState(a:ConversionApproval,svc:ConversionServices,s:ConversionSend,calls:()=>number,onUnexpectedSend:()=>void) {
  expect(calls()).toBe(1);
  expect(await createConversionEndpoint(db,svc)(req(a))).toEqual({kind:"pending",attemptId:s.attemptId});
  expect(calls()).toBe(1);
  expect(await rows(a)).toEqual([expect.objectContaining({id:s.attemptId,state:"uncertain",conversion_policy:"bounded_preexpiry_v1",
    capture_exact:true,ceiling_exact:true,authorized_send:true,t:a.trialEnd})]);
  const identity=await pool.query(`SELECT a.request_key,a.reference,a.conversion_command_id,p.id AS payment_id
    FROM ${schema}.provider_transactions a JOIN ${schema}.payments p ON p.attempt_id=a.id WHERE a.id=$1`,[s.attemptId]);
  expect(identity.rows).toEqual([{request_key:s.requestKey,reference:s.reference,conversion_command_id:s.commandId,payment_id:s.paymentId}]);
  await noEffects(a,1);
  await expect(createConversionEndpoint(db,service({...a,actorRef:"changed"},async()=>{onUnexpectedSend();}))(req(a))).rejects.toMatchObject({code:"IDEMPOTENCY_CONFLICT"});
  expect(calls()).toBe(1);
}

test("auth, commit before I/O, exact bounds, no financial effects, replay during I/O and restart never resend",async()=>{
  const a=await preciseApproval(),probed=barrier(),release=barrier();
  let calls=0, sent:ConversionSend|undefined;
  const svc=service(a,async s=>{
    calls++;sent=s;
    // No duplicate transaction is active yet. NOWAIT tests the sender's
    // own committed/released locks, not a legitimately concurrent replay.
    await verifyDurable(a,s);
    probed.release();
    await bounded(release.wait,"release synthetic send");
  });
  const endpoint=createConversionEndpoint(db,svc);
  const original=endpoint(req(a));
  let duplicate:ReturnType<typeof endpoint>|undefined;
  try{
    await bounded(Promise.race([probed.wait,original.then(r=>{throw Error("sender returned before durable probe: "+r.kind);})]),"durable probe");
    expect(calls).toBe(1);
    duplicate=endpoint(req(a));
    expect(sent).toBeDefined();
    expect(await bounded(duplicate,"duplicate while send open")).toEqual({kind:"pending",attemptId:sent!.attemptId});
    expect(calls).toBe(1);
    release.release();
    expect(await bounded(original,"original completion")).toEqual({kind:"sent",attemptId:sent!.attemptId});
    await assertReplayState(a,svc,sent!,()=>calls,()=>{calls++;});
  }finally{
    release.release();
    await Promise.allSettled([original,...(duplicate?[duplicate]:[])]);
  }
},15000);

test("simultaneous cold conversion requests contend; one original identity, one send, restart never resends",async()=>{
  const a=await preciseApproval(),both=barrier(),start=barrier();
  let initial=0,calls=0,sent:ConversionSend|undefined;
  const svc=service(a,async s=>{calls++;sent=s;},async r=>{
    if(r.approvalId!==a.consentId)return null;
    if(++initial<=2){
      if(initial===2)both.release();
      await bounded(start.wait,"cold requests admitted together");
    }
    return a;
  });
  const endpoint=createConversionEndpoint(db,svc);
  const first=endpoint(req(a)),second=endpoint(req(a));
  try{
    await bounded(Promise.race([both.wait,first.then(()=>{throw Error("first returned before contention");}),second.then(()=>{throw Error("second returned before contention");})]),"both cold requests");
    start.release();
    const result=await bounded(Promise.all([first,second]),"cold contention");
    expect(result.map(r=>r.kind).sort()).toEqual(["pending","sent"]);
    expect(calls).toBe(1);expect(sent).toBeDefined();
    expect(result.map(r=>r.attemptId)).toEqual([sent!.attemptId,sent!.attemptId]);
    await assertReplayState(a,svc,sent!,()=>calls,()=>{calls++;});
  }finally{
    start.release();
    await Promise.allSettled([first,second]);
  }
},15000);

test("confirmed rollback of entire admission permits same genuine approval once; fresh command/session on same order cannot resend",async()=>{
  const f=await fixture(),a=await f.purchase();let calls=0;
  await expect(tx(async t=>{
    expect(await claimCardlessConversion(t,a,epoch)).toMatchObject({kind:"dispatch"});
    throw new RooqxError("VALIDATION_ERROR");
  })).rejects.toMatchObject({code:"VALIDATION_ERROR"});
  // A different runtime connection verifies the original command/audit/effects
  // did not commit, not merely that the callback threw.
  await asRole(h,roles.runtime,async c=>{
    expect((await c.query(`SELECT count(*)::int AS n FROM ${schema}.idempotency_keys WHERE owner_scope=$1 AND operation_kind='subscription.convert'`,[a.customerId])).rows[0]!.n).toBe(0);
    expect((await c.query(`SELECT count(*)::int AS n FROM ${schema}.audit_logs WHERE correlation_id=$1 AND action='subscription.convert'`,[a.correlationId])).rows[0]!.n).toBe(0);
  });
  await noEffects(a,0);
  const send=async(s:ConversionSend)=>{calls++;await verifyDurable(a,s);};
  expect(await createConversionEndpoint(db,service(a,send))(req(a))).toMatchObject({kind:"sent"});
  const fresh={...a,commandKey:id(),consentId:id(),allowOverlap:true};
  await expect(createConversionEndpoint(db,service(fresh,send))(req(fresh))).rejects.toMatchObject({code:"IDEMPOTENCY_CONFLICT"});
  const sessionId=await tx(t=>openCheckout(t,a,a.revisionId,new Date(Date.now()+60000)));
  const presentation={...fresh,sessionId,commandKey:id(),consentId:id()};
  await expect(createConversionEndpoint(db,service(presentation,send))(req(presentation))).rejects.toMatchObject({code:"IDEMPOTENCY_CONFLICT"});
  expect(calls).toBe(1);await noEffects(a,1);
});

test("default denies overlap; separate approved order/session/consent can both commit before synthetic dispatch; no third",async()=>{
  const f=await fixture(),a=await f.purchase(),b=await f.purchase(true),ordinary=await f.purchase(),third=await f.purchase(true);
  const first=barrier(),second=barrier(),firstReady=barrier(),secondReady=barrier(); let n1=0,n2=0,calls=0;
  const pa=createConversionEndpoint(db,service(a,async s=>{calls++;await verifyDurable(a,s,false);},async()=>{if(++n1===2){firstReady.release();await first.wait;}return a;}))(req(a));
  await Promise.race([firstReady.wait,pa.then(()=>{throw Error("first claim returned before barrier");})]);
  try {
    await expect(createConversionEndpoint(db,service(ordinary,async()=>{calls++;}))(req(ordinary))).rejects.toMatchObject({code:"UNSUPPORTED_CAPABILITY"});
    const duplicateConsent={...ordinary,commandKey:id(),consentId:a.consentId,allowOverlap:true};
    await expect(createConversionEndpoint(db,service(duplicateConsent,async()=>{calls++;}))(req(duplicateConsent))).rejects.toBeDefined();
    const pb=createConversionEndpoint(db,service(b,async s=>{calls++;await verifyDurable(b,s,false);},async()=>{if(++n2===2){secondReady.release();await second.wait;}return b;}))(req(b));
    await Promise.race([secondReady.wait,pb.then(()=>{throw Error("second claim returned before barrier");})]);
    try {
      const both=await rows(a);expect(both).toHaveLength(2);expect(both.every(r=>r.state==="sending"&&r.authorized_send)).toBe(true);expect(calls).toBe(0);
      await expect(createConversionEndpoint(db,service(third,async()=>{calls++;}))(req(third))).rejects.toMatchObject({code:"UNSUPPORTED_CAPABILITY"});
    }finally{second.release();first.release();}
    expect((await Promise.all([pa,pb])).map(r=>r.kind)).toEqual(["sent","sent"]);
  }finally{first.release();second.release();}
  expect(calls).toBe(2);await noEffects(a,2);
});

test("ordinary subscription checkout rejects before saved redirect reuse, including marked and different revision presentation",async()=>{
  const f=await fixture(),a=await f.purchase();
  const reserved=await tx(t=>claimCardlessConversion(t,a,epoch));
  if(reserved.kind!=="dispatch") throw Error("expected conversion claim");
  await expect(tx(t=>markCheckoutUncertain(t,{...a,attemptId:reserved.claim.attemptId,
    owner:reserved.claim.owner,generation:reserved.claim.generation}))).rejects.toMatchObject({code:"UNSUPPORTED_CAPABILITY"});
  await h.client.query(`UPDATE ${schema}.provider_transactions SET state='usable',redirect_ciphertext=decode('abcd','hex'),redirect_expires_at=clock_timestamp()+interval '10 minutes' WHERE conversion_trial_claim_id=$1`,[a.trialClaimId]);
  await expect(tx(t=>claimCheckout(t,{...a,binding:a.binding,credentialVersion:1,route:a.route}))).rejects.toMatchObject({code:"UNSUPPORTED_CAPABILITY"});
  const paymentRev=await tx(t=>approveRevision(t,a,{mode:"payment",amountMinor:100n,currency:"USD",terms:{productRevision:"pay"}}));
  const paymentSession=await tx(t=>openCheckout(t,a,paymentRev,new Date(Date.now()+60000)));
  await expect(tx(t=>claimCheckout(t,{...a,sessionId:paymentSession,binding:a.binding,credentialVersion:1,route:a.route}))).rejects.toMatchObject({code:"UNSUPPORTED_CAPABILITY"});
  await noEffects(a,1);
});

test("legacy open attempt with stored redirect never becomes a conversion authority; ordinary subscription reuse denied",async()=>{
  const f=await fixture(),legacy=await f.purchase(),a=await f.purchase();
  const attemptId=id();
  await insert(h.client,schema,"provider_transactions",{id:attemptId,project_id:projectId,environment:"test",customer_id:a.customerId,
    order_id:legacy.orderId,revision_id:legacy.revisionId,session_id:legacy.sessionId,account_id:a.binding.accountId,
    plan_key:a.planKey,plan_revision_id:a.planRevisionId,reference:id(),request_hash:legacy.revisionHash,
    credential_version:1,request_key:id(),sent_at:new Date(),state:"usable",redirect_ciphertext:Buffer.from("synthetic"),
    redirect_expires_at:new Date(Date.now()+60_000)});
  await insert(h.client,schema,"payments",{id:id(),project_id:projectId,environment:"test",customer_id:a.customerId,
    order_id:legacy.orderId,revision_id:legacy.revisionId,account_id:a.binding.accountId,attempt_id:attemptId,
    amount_minor:legacy.amountMinor,currency:legacy.currency,status:"pending",refund_status:"none",dispute_status:"none"});
  await expect(tx(t=>claimCheckout(t,{...legacy,binding:legacy.binding,credentialVersion:1,route:legacy.route}))).rejects.toMatchObject({code:"UNSUPPORTED_CAPABILITY"});
  let sends=0;
  await expect(createConversionEndpoint(db,service(a,async()=>{sends++;}))(req(a))).rejects.toMatchObject({code:"UNSUPPORTED_CAPABILITY"});
  expect(sends).toBe(0);expect(await rows(a)).toHaveLength(0);
  expect((await pool.query(`SELECT status,attempt_id FROM ${schema}.payments WHERE customer_id=$1`,[a.customerId])).rows)
    .toEqual([{status:"pending",attempt_id:attemptId}]);
  expect((await pool.query(`SELECT count(*)::int AS n FROM ${schema}.purchase_receipts WHERE customer_id=$1`,[a.customerId])).rows[0]!.n).toBe(0);
});

test("wrong scope, operation, terms, checkout, merchant, credential evidence and unsupported qualification deny without effects",async()=>{
  const f=await fixture(),a=await f.purchase();let calls=0;
  const send=async()=>{calls++;};
  for(const altered of [
    {...a,customerId:id()},{...a,trialClaimId:id()},{...a,subscriptionId:id()},{...a,sessionId:id()},
    {...a,revisionId:id()},{...a,revisionHash:"f".repeat(64)},{...a,amountMinor:"100"},{...a,planHash:"e".repeat(64)},
    {...a,remoteCustomerId:"unrelated"},{...a,operation:"trial.convert"},{...a,explicitConsent:false},
    {...a,credentialEvidence:{...a.credentialEvidence,expiresAt:time(-1000),verifiedAt:time(-60000)}},
    {...a,credentialVersion:2,credentialEvidence:{...a.credentialEvidence,version:2}}
  ]) await expect(createConversionEndpoint(db,service(altered as ConversionApproval,send))(req(a))).rejects.toBeDefined();
  const svc=service(a,send);await expect(createConversionEndpoint(db,{...svc,authorize:async()=>null})(req(a))).rejects.toBeDefined();
  expect(()=>createConversionEndpoint(db,{...svc,provider:{...svc.provider,noFutureDebits:false as true}})).toThrow();
  await expect(createConversionEndpoint(db,{...svc,provider:{...svc.provider,qualification:{...svc.provider.qualification,region:"GB"}}})(req(a))).rejects.toMatchObject({code:"UNSUPPORTED_CAPABILITY"});
  await expect(createConversionEndpoint(db,svc)({...req(a),environment:"live" as "test"})).rejects.toMatchObject({code:"UNSUPPORTED_CAPABILITY"});
  expect(calls).toBe(0);await noEffects(a,0);
});

test("expired exact T and stale session/hold or unavailable restore readiness fail closed",async()=>{
  const f=await fixture(),a=await f.purchase();let calls=0;const send=async()=>{calls++;};
  await h.client.query(`UPDATE ${schema}.checkout_sessions SET expires_at=clock_timestamp()-interval '1 microsecond' WHERE id=$1`,[a.sessionId]);
  await expect(createConversionEndpoint(db,service(a,send))(req(a))).rejects.toBeDefined();
  const b=await f.purchase();
  await h.client.query(`UPDATE ${schema}.orders SET hold_reason='synthetic hold' WHERE id=$1`,[b.orderId]);
  await expect(createConversionEndpoint(db,service(b,send))(req(b))).rejects.toBeDefined();
  const c=await f.purchase();
  const svc=service(c,send);
  await expect(createConversionEndpoint(db,{...svc,epoch:{...epoch,nonce:id()}})(req(c))).rejects.toBeDefined();
  await h.client.query(`UPDATE ${schema}.subscriptions SET trial_end=clock_timestamp()-interval '1 microsecond' WHERE id=$1`,[f.subscriptionId]);
  const expired=await f.purchase();
  await expect(createConversionEndpoint(db,service(expired,send))(req(expired))).rejects.toBeDefined();
  expect(calls).toBe(0);await noEffects(a,0);
});

for(const mode of ["immediate","period_end"] as const) test(`actual local ${mode} cancellation wins before pre-I/O gate`,async()=>{
  const f=await fixture(),a=await f.purchase();let checks=0,calls=0;
  const svc=service(a,async()=>{calls++;},async()=>{
    if(++checks===2) expect(await cancelSubscription(db,{owner:f.owner,subscriptionId:f.subscriptionId,commandKey:id(),correlationId:id(),
      actor:"trusted-host",reason:"test cancellation",mode})).toBe("completed");
    return a;
  });
  expect(await createConversionEndpoint(db,svc)(req(a))).toMatchObject({kind:"denied"});
  expect(await createConversionEndpoint(db,service(a,async()=>{calls++;}))(req(a))).toMatchObject({kind:"pending"});
  expect(calls).toBe(0);await noEffects(a,1);
});

for(const change of ["generation","deadline","credential","trial_end","evidence","hold","epoch","revision","session"] as const) test(`pre-send revalidation refuses changed ${change}`,async()=>{
  const f=await fixture(),a=await f.purchase();let checks=0,calls=0;
  const svc=service(a,async()=>{calls++;},async()=>{
    if(++checks===2) {
      if(change==="generation") await h.client.query(`UPDATE ${schema}.provider_transactions SET generation=generation+1 WHERE conversion_trial_claim_id=$1`,[a.trialClaimId]);
      if(change==="deadline") await h.client.query(`UPDATE ${schema}.provider_transactions SET lease_until=clock_timestamp()-interval '1 microsecond' WHERE conversion_trial_claim_id=$1`,[a.trialClaimId]);
      if(change==="credential") await h.client.query(`UPDATE ${schema}.credential_versions SET revoked_at=clock_timestamp() WHERE account_id=$1`,[a.binding.accountId]);
      if(change==="trial_end") await h.client.query(`UPDATE ${schema}.subscriptions SET trial_end=trial_end+interval '1 microsecond' WHERE id=$1`,[a.subscriptionId]);
      if(change==="evidence") return {...a,credentialEvidence:{...a.credentialEvidence,expiresAt:time(-1000),verifiedAt:time(-60000)}};
      if(change==="revision") await tx(t=>approveRevision(t,a,{mode:"subscription",amountMinor:f.plan.amountMinor,currency:f.plan.currency,
        terms:{planKey:f.plan.planKey,planRevisionId:f.plan.id,planRevision:f.plan.revision,
          productRevision:f.plan.productRevision,features:f.plan.features,billingInterval:f.plan.interval,quoteVersion:2}}));
      if(change==="session") await h.client.query(`UPDATE ${schema}.checkout_sessions SET state='cancelled',closed_at=clock_timestamp() WHERE id=$1`,[a.sessionId]);
      if(change==="hold") await h.client.query(`UPDATE ${schema}.orders SET hold_reason='hold' WHERE id=$1`,[a.orderId]);
      if(change==="epoch") await h.client.query(`UPDATE ${schema}.privacy_scopes SET ready=false WHERE project_id=$1 AND environment='test'`,[projectId]);
    }
    return a;
  });
  try {expect(await createConversionEndpoint(db,svc)(req(a))).toMatchObject({kind:"denied"});}
  finally {if(change==="epoch") await h.client.query(`UPDATE ${schema}.privacy_scopes SET ready=true WHERE project_id=$1 AND environment='test'`,[projectId]);}
  expect(calls).toBe(0);await noEffects(a,1);
});

test("original T passes between committed claim and second authorization; no post-expiry send",async()=>{
  const f=await fixture(5000); // actual startTrial with finite short approved duration
  const a=await f.purchase();let checks=0,calls=0;
  const svc=service(a,async()=>{calls++;},async()=>{
    if(++checks===2) await h.client.query("SELECT pg_sleep_until($1::timestamptz)",[a.trialEnd]);
    return a;
  });
  expect(await createConversionEndpoint(db,svc)(req(a))).toMatchObject({kind:"denied"});
  expect(checks).toBe(2);expect(calls).toBe(0);
  expect(await rows(a)).toEqual([expect.objectContaining({authorized_send:true,t:a.trialEnd})]);
  await noEffects(a,1);
});

test("qualified synthetic capability withdrawn before send refuses the reserved attempt",async()=>{
  const f=await fixture(),a=await f.purchase();let checks=0,calls=0;
  const svc=service(a,async()=>{calls++;},async()=>{
    if(++checks===2) Object.assign(svc.provider,{noFutureDebits:false});
    return a;
  });
  expect(await createConversionEndpoint(db,svc)(req(a))).toMatchObject({kind:"denied"});
  expect(calls).toBe(0);await noEffects(a,1);
});

function faultDb(target:number) {
  let commits=0;
  const fault:PgPoolLike={query:()=>{throw Error("pinned only");},async connect(){
    const c=await pool.connect();
    return {async query<T>(cfg:PgQueryConfig){
      const r=await c.query({text:cfg.text,values:[...(cfg.values??[])],...(cfg.types===undefined?{}:{types:cfg.types})});
      if(cfg.text==="COMMIT" && ++commits===target) throw Object.assign(Error("synthetic lost ACK"),{code:"ECONNRESET"});
      return {command:r.command,rowCount:r.rowCount,rows:r.rows as T[]};
    },release:error=>c.release(error)};
  }};
  return createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:fault,schema}));
}
for(const target of [1,2,3]) test(`real COMMIT lost ACK at transaction ${target}; restart only reads original identity`,async()=>{
  const f=await fixture(),a=await f.purchase(),fault=faultDb(target);let calls=0;const svc=service(a,async()=>{calls++;});
  try {expect(await createConversionEndpoint(fault,svc)(req(a))).toMatchObject({kind:"outcome_unknown"});}
  finally {await fault.close();}
  expect(await rows(a)).toHaveLength(1);
  expect(calls).toBe(target===3?1:0);
  expect(await createConversionEndpoint(db,svc)(req(a))).toMatchObject({kind:"pending"});
  expect(calls).toBe(target===3?1:0);await noEffects(a,1);
});

test("lost synthetic reply and generation change after send retain evidence, never resend",async()=>{
  const f=await fixture(),a=await f.purchase();let calls=0;
  const svc=service(a,async()=>{calls++;await h.client.query(`UPDATE ${schema}.provider_transactions SET generation=generation+1 WHERE conversion_trial_claim_id=$1`,[a.trialClaimId]);throw Error("lost synthetic reply");});
  expect(await createConversionEndpoint(db,svc)(req(a))).toMatchObject({kind:"outcome_unknown"});
  expect(await createConversionEndpoint(db,svc)(req(a))).toMatchObject({kind:"pending"});
  expect(calls).toBe(1);expect(await rows(a)).toEqual([expect.objectContaining({generation:"2",state:"sending"})]);
  await noEffects(a,1);
});

test("durable gate consumed once even with exact same original claim; no duplicate gate fact",async()=>{
  const f=await fixture(),a=await f.purchase(),reserved=await tx(t=>claimCardlessConversion(t,a,epoch));
  if(reserved.kind!=="dispatch") throw Error("expected new claim");
  await tx(t=>gateConversionDispatch(t,a,epoch,reserved.claim));
  await expect(tx(t=>gateConversionDispatch(t,a,epoch,reserved.claim))).rejects.toMatchObject({code:"UNSUPPORTED_CAPABILITY"});
  expect((await pool.query(`SELECT count(*)::int AS n FROM ${schema}.payment_events WHERE payment_id=$1 AND kind='conversion_dispatch_gate'`,[reserved.claim.paymentId])).rows[0]!.n).toBe(1);
  await noEffects(a,1);
});
