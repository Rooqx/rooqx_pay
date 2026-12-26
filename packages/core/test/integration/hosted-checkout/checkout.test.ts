import { afterAll,beforeAll,expect,test } from "vitest";
import { Pool,type PoolClient,type PoolConfig } from "pg";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { createPay } from "../../../src";
import type { CheckoutApproval,CheckoutInput,CheckoutStartBinding,Pay,PayConfig,SyntheticCheckoutSend,SyntheticCheckoutResponse } from "../../../src/types";
import { startPostgres,type PostgresHarness } from "../postgres";
import { provision,installConversionSchema,roles,insert } from "../owner-integration-fixtures";
import { createDatabaseClientFromConfig,type DatabaseClient } from "../../../src/infra/database/client";
import { parseConfig } from "../../../src/foundation/config";
import type { DatabaseSchema } from "../../../src/infra/database/schema";
import { runTransaction,type DatabaseTransaction } from "../../../src/infra/database/transaction";
import { generateUuidV7 as id } from "../../../src/infra/database/uuid";
import { resolveCustomer,bindProviderCustomer } from "../../../src/domain/customers";
import { settleObservation } from "../../../src/domain/settlement";
import { authorizeQuote,deliverOrder,persistQuote } from "../sdk/host-example";

const schema="checkout_036",epoch={installationId:"checkout-install",readinessNonce:id()};
const providerOrigin="https://checkout.synthetic.test",marker="synthetic_redirect_only_marker";
const scope={projectId:"",environment:"test" as const};
let h:PostgresHarness,pool:Pool,host:Pool,db:DatabaseClient<DatabaseSchema>,pay:Pay,config:PayConfig;
let origin:string,customerId:string,otherId:string,accountId:string;
let sendCount=0,transport:(r:SyntheticCheckoutSend)=>Promise<SyntheticCheckoutResponse>;
const sent: SyntheticCheckoutSend[]=[];
const browserStatuses:number[]=[];
const server=createServer((req,res)=>{
  if(req.method==="POST"&&req.url?.endsWith("/start"))res.once("finish",()=>browserStatuses.push(res.statusCode));
  pay.nodeHandler()(req,res);
});
const key=(s:string)=>createHash("sha256").update(s).digest();
const principal=()=>({...scope,actorId:"host",identity:{customerId}});
const registration=()=>({provider:"stripe" as const,accountId,merchantRef:"acct_checkout_test"});
const binding=()=>({...scope,...registration()});
const normal=async(r:SyntheticCheckoutSend)=>({remoteSessionId:"cs_"+r.reference.replaceAll("-","_"),
  url:providerOrigin+"/pay/"+r.reference+"?session="+marker,expiresAt:new Date(Date.now()+600_000)});
async function tx<T>(work:(t:DatabaseTransaction<DatabaseSchema>)=>Promise<T>) {
  const r=await runTransaction(db,work);if(r.status!=="committed")throw r.error;return r.value;
}
const query=(sql:string,params:unknown[]=[])=>pool.query(sql,params);
const count=async(sessionId:string)=>Number((await query(`SELECT count(*) n FROM ${schema}.provider_transactions WHERE session_id=$1`,[sessionId])).rows[0].n);
async function state(sessionId:string) {return (await query(`SELECT * FROM ${schema}.provider_transactions WHERE session_id=$1`,[sessionId])).rows[0];}

// Host approval is persisted independently of SDK creation. The row lock
// covers the core claim commit so release/replacement cannot cross admission.
const withApproval:CheckoutStartBinding["withApproval"]=async(lookup,use)=>{
  const client=await host.connect();
  try {
    await client.query("BEGIN");
    const {rows:[row]}=await client.query("SELECT * FROM host_orders WHERE reference=$1 AND project_id=$2 AND environment=$3 AND revision=$4 FOR UPDATE",
      [lookup.orderReference,lookup.projectId,lookup.environment,lookup.orderRevision]);
    if(!row||!row.active||row.paid) {await use(null);await client.query("COMMIT");return;}
    let owns=row.customer_id===lookup.customerId;
    if(row.identity.customer) {
      const {rows:[c]}=await pool.query(`SELECT external_id FROM ${schema}.customers WHERE id=$1 AND project_id=$2 AND environment=$3`,
        [lookup.customerId,lookup.projectId,lookup.environment]);
      owns=c?.external_id===row.identity.customer.externalId&&row.customer_id===row.identity.customer.externalId;
    }
    if(!owns) {await use(null);await client.query("COMMIT");return;}
    const a=row.approval;
    const approved:CheckoutApproval={...lookup,actorId:row.actor_id,commandKey:a.commandKey,mode:a.mode,
      amountMinor:a.approvedAmountMinor,currency:a.approvedCurrency,terms:a.terms,
      reservationExpiresAt:a.order.reservationExpiresAt?new Date(a.order.reservationExpiresAt):null,
      account:a.approvedProvider,successUrl:a.successUrl,cancelUrl:a.cancelUrl,presentation:a.presentation};
    await use(approved);
    await client.query("COMMIT");
  }catch(e){await client.query("ROLLBACK");throw e;}finally{client.release();}
};
// pg-pool 3.14.0 unlists clients before client.end's callback emits
// "remove". Pool.end() alone therefore does not certify socket closure.
const fixturePools=new Map<Pool,{label:string;remaining:Set<PoolClient>}>();
function fixturePool(label:string,options:PoolConfig):Pool {
  const instance=new Pool(options);
  const remaining=new Set<PoolClient>();
  // Register before the first checkout; keep tracking even clients already
  // being removed by release/idle expiry at the start of teardown.
  fixturePools.set(instance,{label,remaining});
  instance.on("connect",client=>remaining.add(client));
  instance.on("remove",client=>remaining.delete(client));
  return instance;
}

const drainTimeoutMs=10_000;
async function endPool(instance:Pool,label:string):Promise<void> {
  let timer:ReturnType<typeof setTimeout>|undefined;
  try {
    await Promise.race([
      instance.end(),
      new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>reject(new Error(label+" pool end timed out")),drainTimeoutMs);
      })
    ]);
  }finally{clearTimeout(timer);}
}
async function awaitClientCloses(instance:Pool,label:string,remaining:Set<PoolClient>):Promise<void> {
  if(!remaining.size)return;
  await new Promise<void>((resolve,reject)=>{
    const timer=setTimeout(()=>{
      instance.off("remove",check);
      reject(new Error(label+" client close timed out: "+remaining.size+" outstanding"));
    },drainTimeoutMs);
    function check(){
      if(remaining.size===0){
        clearTimeout(timer);
        instance.off("remove",check);
        resolve();
      }
    }
    // The lifetime listener above deletes the client before this listener runs.
    instance.on("remove",check);
    check();
  });
}
beforeAll(async()=>{
  h=await startPostgres();await provision(h);await installConversionSchema(h,schema);
  scope.projectId=(await h.client.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
  await h.client.query(`INSERT INTO ${schema}.privacy_scopes(project_id,environment,installation_id,readiness_nonce,ready) VALUES($1,'test',$2,$3,true)`,
    [scope.projectId,epoch.installationId,epoch.readinessNonce]);
  pool=fixturePool("runtime",{connectionString:h.databaseUrl,options:`-c role=${roles.runtime}`,max:24});
  await h.client.query("CREATE DATABASE checkout_host");
  const hostUrl=new URL(h.databaseUrl);hostUrl.pathname="/checkout_host";
  host=fixturePool("host",{connectionString:hostUrl.href,max:24});
  for(const q of [
    "CREATE TABLE host_orders(reference text PRIMARY KEY,customer_id text,project_id text,environment text,revision int,amount_minor int,currency text,actor_id text NOT NULL,identity jsonb NOT NULL,approval jsonb NOT NULL,paid boolean DEFAULT false,active boolean DEFAULT true)",
    "CREATE TABLE host_receipts(id text PRIMARY KEY,reference text,payment text)",
    "CREATE TABLE host_fulfillment(reference text PRIMARY KEY,receipt_id text UNIQUE)",
    "CREATE TABLE host_nonce_journal(fingerprint text,nonce bytea,PRIMARY KEY(fingerprint,nonce))"]) await host.query(q);
  db=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:pool,schema}));
  for(const p of ["owner","other"]) {
    const identity={externalId:p},o=await tx(t=>resolveCustomer(t,scope,identity,{scope,identity}));
    if(p==="owner")customerId=o.customerId;else otherId=o.customerId;
  }
  accountId=id();
  await insert(h.client,schema,"merchant_provider_accounts",{id:accountId,project_id:scope.projectId,environment:"test",provider:"stripe",
    merchant_ref:registration().merchantRef,verified_at:new Date(Date.now()-1000)});
  await insert(h.client,schema,"credential_versions",{id:id(),project_id:scope.projectId,environment:"test",account_id:accountId,
    purpose:"api",version:1,source:"environment",activated_at:new Date(Date.now()-1000)});
  await tx(t=>bindProviderCustomer(t,{...scope,customerId},binding(),"cus_checkout",{customer:{...scope,customerId},binding:binding(),remoteId:"cus_checkout"}));
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  origin="http://127.0.0.1:"+(server.address() as {port:number}).port;
  transport=normal;
  const start:CheckoutStartBinding={kind:"synthetic-checkout-v1",...scope,...epoch,brand:'Synthetic <img src=x onerror=alert(1)> & "Shop"',
    qualification:{account:registration(),credentialVersion:1,credentialSource:"environment",credentialEvidence:{binding:binding(),purpose:"api",version:1,source:"environment",status:"verified"},method:"card",region:"US",apiVersion:"2025-03-31.basil",
      currency:"USD",minMinor:"1",maxMinor:"9007199254740991",validUntil:new Date(Date.now()+3600_000).toISOString(),
      origins:[providerOrigin],endpoints:[{method:"POST",path:"/v1/checkout/sessions"}]},
    withApproval,send:async r=>{sendCount++;sent.push(structuredClone(r));return transport(r);},
    reserveNonce:async(fingerprint,nonce)=>(await host.query("INSERT INTO host_nonce_journal VALUES($1,$2) ON CONFLICT DO NOTHING",[fingerprint,Buffer.from(nonce)])).rowCount===1,
    isTempKeyActive:()=>true};
  config={...scope,deployment:"local",database:pool,schema,appOrigin:origin,allowedDestinations:["/ok","/cancel"],
    providers:[registration()],routing:{byCurrency:{USD:"stripe"}},privacy:epoch,
    security:{checkoutSigningKey:key("synthetic-checkout-proof"),tempDataEncryptionKey:key("synthetic-checkout-temporary")},
    checkoutStart:start,status:{rateKey:key("synthetic-checkout-status"),clientIp:()=>"127.0.0.1"},
    hooks:{onPaymentSucceeded:r=>deliverOrder(host,r)},authorize:async r=>{
      if(r.operation==="checkout.create") return authorizeQuote(host,principal(),r);
      return r.identity.customerId===customerId?principal():null;
    }};
  pay=createPay(config);
});
afterAll(async()=>{
  // afterAll also runs if beforeAll only partly acquired the fixture. Do
  // not let a failed SDK/server/pool close skip the remaining cleanup.
  const failures:unknown[]=[];
  async function cleanup(work:()=>Promise<unknown>){
    try{await work();}catch(error){failures.push(error);}
  }
  if(server.listening)await cleanup(()=>new Promise<void>((resolve,reject)=>{
    server.close(error=>error?reject(error):resolve());
  }));
  await cleanup(async()=>{await pay?.close();});
  await cleanup(async()=>{await db?.close();});
  for(const [instance,{label,remaining}] of fixturePools){
    await cleanup(()=>endPool(instance,label));
    console.log("checkout teardown after pool.end",label,"listed",instance.totalCount,"outstanding",remaining.size);
    await cleanup(()=>awaitClientCloses(instance,label,remaining));
  }
  // On a drain failure we still dispose the isolated database, but fail the
  // suite visibly rather than allowing a timeout to masquerade as a pass.
  for(const {label,remaining} of fixturePools.values()){
    console.log("checkout teardown before postgres stop",label,"outstanding",remaining.size);
    await cleanup(async()=>{expect(remaining.size).toBe(0);});
  }
  await cleanup(async()=>{await h?.stop();});
  if(failures.length)throw new AggregateError(failures,"Checkout fixture teardown failed");
});
const input=(presentation:"hosted_page"|"custom"|"redirect"="hosted_page"):CheckoutInput=>({
  customerId,mode:"payment",order:{reference:id(),revision:1,reservationExpiresAt:new Date(Date.now()+1_200_000)},
  amountMinor:101,currency:"USD",features:["download"],presentation,idempotencyKey:id(),successUrl:origin+"/ok",cancelUrl:origin+"/cancel"
});
const create=async(v=input(),sdk=pay)=>{
  await persistQuote(host,principal(),"host",customerId,v,registration());
  return {v,created:await sdk.checkout.create(v)};
};
const get=(url:string,sdk=pay)=>sdk.nextHandler().GET(new Request(url));
const post=(url:string,proof:string,sdk=pay,headers:Record<string,string>={},body?:string)=>sdk.nextHandler().POST(new Request(url+"/start",{
  method:"POST",headers:{"content-type":"application/x-www-form-urlencoded",origin,"sec-fetch-site":"same-origin",...headers},body:body??"proof="+proof}));
const proofFrom=async(url:string,sdk=pay)=>(await sdk.checkout.presentation(url.split("/").at(-1)!)).form!.proof;

test("public GET/POST, 100 concurrent starts, two tabs, restart, scoped receipt and hook replay",async()=>{
  const {v,created}=await create(),before=sendCount;
  const replay=await pay.checkout.create(v);
  expect(replay.sessionId).toBe(created.sessionId);expect(replay.checkoutUrl).not.toBe(created.checkoutUrl);
  const page=await get(created.checkoutUrl),html=await page.text();
  expect(page.status).toBe(200);expect(html).toContain("USD 1.01");expect(html).toContain("&lt;img");
  expect(html).not.toContain("<img");expect(html).not.toContain("<script");expect(html.match(/<form /g)).toHaveLength(1);
  expect(page.headers.get("content-security-policy")).toContain("script-src 'none'");
  expect(page.headers.get("referrer-policy")).toBe("no-referrer");
  await get(created.checkoutUrl);await get(replay.checkoutUrl);expect(await count(created.sessionId)).toBe(0);
  const p=await proofFrom(created.checkoutUrl),p2=await proofFrom(replay.checkoutUrl);
  let release!:()=>void,enter!:()=>void;
  const hold=new Promise<void>(r=>{release=r;}),entered=new Promise<void>(r=>{enter=r;});
  transport=async r=>{enter();await hold;return normal(r);};
  try {
    const winner=post(created.checkoutUrl,p);
    await entered;
    // 99 other starts complete while the winner's synthetic response is held.
    const others=await Promise.all(Array.from({length:99},(_,i)=>post(i%2?created.checkoutUrl:replay.checkoutUrl,i%2?p:p2)));
    expect(others.every(r=>r.status===200)).toBe(true);
    expect(sendCount-before).toBe(1);expect(await count(created.sessionId)).toBe(1);
    expect((await state(created.sessionId)).state).toBe("sending");
    release();
    const result=await winner;expect(result.status).toBe(303);
    const location=result.headers.get("location")!;
    expect(location).toContain(marker);expect(location).not.toContain(created.checkoutUrl.split("/").at(-1));
    const another=createPay(config);
    try {
      expect((await post(replay.checkoutUrl,p2,another)).headers.get("location")).toBe(location);
      expect(sendCount-before).toBe(1);
    }finally{await another.close();}
    const a=await state(created.sessionId);
    expect(a.state).toBe("usable");expect(a.redirect_ciphertext.toString("utf8")).not.toContain(marker);
    expect(sent.at(-1)).not.toHaveProperty("token");expect(JSON.stringify(sent.at(-1))).not.toContain(created.checkoutUrl);
    const statusUrl=origin+"/api/pay/sessions/"+created.checkoutUrl.split("/").at(-1)+"/status";
    expect(await (await get(statusUrl)).json()).toEqual({state:"pending",pollAfterMs:3000});
    const flags={customerId,sessionId:created.sessionId,orderReference:v.order.reference,orderRevision:1};
    expect((await pay.checkout.getSession(flags)).receipt).toBeNull();
    const target={...scope,customerId,orderId:a.order_id,sessionId:created.sessionId,attemptId:a.id};
    const observation={kind:"capture" as const,captureId:id(),capturedAt:new Date(),binding:binding(),customerId,
      remoteCustomerId:"cus_checkout",remoteSessionId:a.remote_session_id,reference:a.reference,revisionId:a.revision_id,mode:"payment" as const,amountMinor:101n,currency:"USD",
      factKey:id(),source:"lookup" as const,correlationId:id(),generation:a.generation};
    const settled=await tx(t=>settleObservation(t,target,observation,{destination:"sdk",assignee:"review"}));
    expect(settled.disposition).toBe("fulfilled");
    expect(await tx(t=>settleObservation(t,target,observation,{destination:"sdk",assignee:"review"}))).toEqual(settled);
    const competing={...observation,captureId:id(),factKey:id(),correlationId:id()};
    expect((await tx(t=>settleObservation(t,target,competing,{destination:"sdk",assignee:"review"}))).disposition).toBe("surplus");
    expect((await query(`SELECT count(*)::int n FROM ${schema}.purchase_receipts WHERE order_id=$1`,[a.order_id])).rows[0].n).toBe(1);
    expect((await query(`SELECT count(*)::int n FROM ${schema}.payments WHERE order_id=$1 AND capture_id IS NOT NULL`,[a.order_id])).rows[0].n).toBe(2);
    const resultReceipt=(await pay.checkout.getSession(flags)).receipt!;
    expect(resultReceipt).not.toBeNull();
    expect(await (await get(statusUrl)).json()).toEqual({state:"completed",pollAfterMs:null});
    expect((await get(created.checkoutUrl)).status).toBe(200);
    expect(await (await get(created.checkoutUrl)).text()).not.toContain("<form");
    expect((await post(created.checkoutUrl,p)).status).toBe(403);
    await expect(pay.checkout.getSession({...flags,customerId:otherId})).rejects.toBeDefined();
    await Promise.all([pay.deliverHooks(),deliverOrder(host,resultReceipt)]);
    await query(`UPDATE ${schema}.hook_deliveries SET state='pending',next_reconcile_at=clock_timestamp() WHERE receipt_id=$1`,[resultReceipt.id]);
    await pay.deliverHooks();
    expect((await host.query("SELECT count(*)::int n FROM host_fulfillment WHERE reference=$1",[v.order.reference])).rows[0].n).toBe(1);
    expect((await host.query("SELECT count(*)::int n FROM host_receipts WHERE reference=$1",[v.order.reference])).rows[0].n).toBe(1);
    expect(await pay.entitlements.check(customerId,"download")).toBe(true);
    const sinks=await query(`SELECT row_to_json(k)::text j FROM ${schema}.idempotency_keys k WHERE resource_id=$1`,[created.sessionId]);
    expect(JSON.stringify(sinks.rows)).not.toContain(created.checkoutUrl.split("/").at(-1));
    expect(JSON.stringify(sinks.rows)).not.toContain(marker);
  }finally{release();transport=normal;}
},60_000);

test("custom form, trusted direct redirect and saved result all use same protected start; disabled installation denies",async()=>{
  const b=sendCount;
  const {created}=await create(input("custom"));
  const dto=await pay.checkout.presentation(created.checkoutUrl.split("/").at(-1)!);
  expect(dto.state).toBe("ready");expect(dto.form?.action).toBe(new URL(created.checkoutUrl).pathname+"/start");
  expect((await post(created.checkoutUrl,dto.form!.proof)).status).toBe(303);
  const direct=await create(input("redirect"));
  expect(direct.created.start?.state).toBe("redirect");
  expect(direct.created.checkoutUrl.startsWith(providerOrigin+"/")).toBe(true);
  const again=await pay.checkout.create(direct.v);
  expect(again.start).toEqual(direct.created.start);
  expect(sendCount-b).toBe(2);
  const disabledConfig={...config};delete disabledConfig.checkoutStart;
  const disabled=createPay(disabledConfig);
  try {await expect(disabled.checkout.create(input("redirect"))).rejects.toMatchObject({code:"UNSUPPORTED_CAPABILITY"});
    expect((await get(created.checkoutUrl,disabled)).status).toBe(503);
    await expect(disabled.checkout.presentation(created.checkoutUrl.split("/").at(-1)!)).rejects.toMatchObject({code:"UNSUPPORTED_CAPABILITY"});
  }finally{await disabled.close();}
});

test("wrong proof, cross-order token, malformed fields, origin, path, expired/revoked tokens and restore fail before sending",async()=>{
  const {created}=await create(),other=await create(),b=sendCount;
  const p=await proofFrom(created.checkoutUrl),otherProof=await proofFrom(other.created.checkoutUrl);
  for(const [proof,headers,body] of [
    [otherProof,{},undefined],[p.slice(0,-2)+"zz",{},undefined],[p,{origin:"https://evil.test"},undefined],
    [p,{"sec-fetch-site":"cross-site"},undefined],[p,{origin:"null"},undefined],[p,{},"proof="+p+"&amountMinor=1"],
    [p,{},"proof="+p+"&proof="+p],[p,{},"proof="+"a".repeat(300)],[p,{},""],[p,{"content-type":"application/json"},JSON.stringify({proof:p})]
  ] as const) expect((await post(created.checkoutUrl,proof,pay,headers,body)).status).toBe(403);
  expect((await get(created.checkoutUrl+"/start")).status).toBe(405);
  expect((await get(created.checkoutUrl+"?x=1")).status).toBe(400);
  expect((await get(created.checkoutUrl.replace(/.$/,"%41"))).status).toBe(404);
  expect((await post(other.created.checkoutUrl,p)).status).toBe(403);
  await query(`UPDATE ${schema}.checkout_tokens SET revoked_at=clock_timestamp() WHERE session_id=$1`,[created.sessionId]);
  expect((await get(created.checkoutUrl)).status).toBe(404);
  expect((await post(created.checkoutUrl,p)).status).toBe(403);
  await h.client.query(`UPDATE ${schema}.checkout_tokens SET expires_at=clock_timestamp()-interval '1 second' WHERE session_id=$1`,[other.created.sessionId]);
  expect((await post(other.created.checkoutUrl,otherProof)).status).toBe(403);
  const fresh=await create(),freshProof=await proofFrom(fresh.created.checkoutUrl);
  await h.client.query(`UPDATE ${schema}.privacy_scopes SET readiness_nonce=$1 WHERE project_id=$2 AND environment='test'`,[id(),scope.projectId]);
  try {expect((await post(fresh.created.checkoutUrl,freshProof)).status).toBe(403);expect((await get(fresh.created.checkoutUrl)).status).toBe(404);}
  finally{await h.client.query(`UPDATE ${schema}.privacy_scopes SET readiness_nonce=$1 WHERE project_id=$2 AND environment='test'`,[epoch.readinessNonce,scope.projectId]);}
  expect(sendCount).toBe(b);expect(await count(fresh.created.sessionId)).toBe(0);
});

test("immutable host command, actor, owner, terms, account, reservation and destinations are rechecked before send and reuse",async()=>{
  const {v,created}=await create(),p=await proofFrom(created.checkoutUrl),b=sendCount;
  const {rows:[row]}=await host.query("SELECT * FROM host_orders WHERE reference=$1",[v.order.reference]);
  for(const change of [
    {commandKey:"different"},{approvedAmountMinor:"102"},{approvedCurrency:"EUR"},{terms:{...row.approval.terms,features:["other"]}},
    {approvedProvider:{...row.approval.approvedProvider,accountId:id()}},{successUrl:origin+"/cancel"},
    {presentation:"custom"},{order:{...row.approval.order,reservationExpiresAt:new Date(Date.now()+60_000).toISOString()}}
  ]) {
    await host.query("UPDATE host_orders SET approval=$1 WHERE reference=$2",[JSON.stringify({...row.approval,...change}),v.order.reference]);
    expect((await post(created.checkoutUrl,p)).status).toBe(403);expect(await count(created.sessionId)).toBe(0);
  }
  await host.query("UPDATE host_orders SET approval=$1,actor_id='other' WHERE reference=$2",[JSON.stringify(row.approval),v.order.reference]);
  expect((await post(created.checkoutUrl,p)).status).toBe(403);
  await host.query("UPDATE host_orders SET actor_id='host',customer_id=$1 WHERE reference=$2",[otherId,v.order.reference]);
  expect((await post(created.checkoutUrl,p)).status).toBe(403);
  await host.query("UPDATE host_orders SET customer_id=$1 WHERE reference=$2",[customerId,v.order.reference]);
  expect(sendCount).toBe(b);
  expect((await post(created.checkoutUrl,p)).status).toBe(303);
  await host.query("UPDATE host_orders SET active=false WHERE reference=$1",[v.order.reference]);
  expect((await post(created.checkoutUrl,p)).status).toBe(403);expect(sendCount-b).toBe(1);
});

test("reservation release wins host lock, core cancellation and account revocation block start and saved redirect",async()=>{
  const {v,created}=await create(),p=await proofFrom(created.checkoutUrl),b=sendCount;
  const client=await host.connect();
  try {
    await client.query("BEGIN");await client.query("SELECT reference FROM host_orders WHERE reference=$1 FOR UPDATE",[v.order.reference]);
    const starting=post(created.checkoutUrl,p);
    await client.query("UPDATE host_orders SET active=false WHERE reference=$1",[v.order.reference]);await client.query("COMMIT");
    expect((await starting).status).toBe(403);expect(await count(created.sessionId)).toBe(0);
  }finally{await client.query("ROLLBACK");client.release();}
  const a=await create(),ap=await proofFrom(a.created.checkoutUrl);
  await query(`UPDATE ${schema}.orders SET cancelled_at=clock_timestamp() WHERE external_ref=$1`,[a.v.order.reference]);
  expect((await post(a.created.checkoutUrl,ap)).status).toBe(403);expect(await (await get(a.created.checkoutUrl)).text()).toContain("cancelled");
  const c=await create(),cp=await proofFrom(c.created.checkoutUrl);
  await h.client.query(`UPDATE ${schema}.credential_versions SET revoked_at=clock_timestamp() WHERE account_id=$1 AND purpose='api'`,[accountId]);
  try{expect((await post(c.created.checkoutUrl,cp)).status).toBe(403);expect(sendCount).toBe(b);}
  finally{await h.client.query(`UPDATE ${schema}.credential_versions SET revoked_at=NULL WHERE account_id=$1 AND purpose='api'`,[accountId]);}
  expect((await post(c.created.checkoutUrl,cp)).status).toBe(303);
  await h.client.query(`UPDATE ${schema}.merchant_provider_accounts SET disabled_at=clock_timestamp() WHERE id=$1`,[accountId]);
  try{expect((await post(c.created.checkoutUrl,cp)).status).toBe(403);expect(sendCount-b).toBe(1);}
  finally{await h.client.query(`UPDATE ${schema}.merchant_provider_accounts SET disabled_at=NULL WHERE id=$1`,[accountId]);}
});

test("unknown transport, expired redirect, unapproved origin, corrupted encryption and stale generation cannot resend",async()=>{
  const b=sendCount;
  for(const failure of ["exception","bad-url","expired","stale"] as const) {
    const {created}=await create(),p=await proofFrom(created.checkoutUrl);
    transport=async r=>{
      if(failure==="exception") throw Error("synthetic_sensitive_exception_marker");
      if(failure==="bad-url") return {...await normal(r),url:"https://checkout.synthetic.test.evil.test/pay"};
      if(failure==="expired") return {...await normal(r),expiresAt:new Date(Date.now()-1000)};
      await query(`UPDATE ${schema}.provider_transactions SET generation=generation+1 WHERE session_id=$1`,[created.sessionId]);
      return normal(r);
    };
    try {
      const response=await post(created.checkoutUrl,p);expect(response.status).toBe(200);
      expect(await response.text()).not.toContain("synthetic_sensitive_exception_marker");
      expect(response.headers.get("location")).toBeNull();
      const restarted=createPay(config);
      try {expect((await post(created.checkoutUrl,p,restarted)).headers.get("location")).toBeNull();}
      finally{await restarted.close();}
      expect(await count(created.sessionId)).toBe(1);
    }finally{transport=normal;}
  }
  const {created}=await create(),p=await proofFrom(created.checkoutUrl);
  expect((await post(created.checkoutUrl,p)).status).toBe(303);
  await query(`UPDATE ${schema}.provider_transactions SET redirect_ciphertext=$1 WHERE session_id=$2`,[Buffer.alloc(50,1),created.sessionId]);
  expect((await post(created.checkoutUrl,p)).headers.get("location")).toBeNull();
  expect(sendCount-b).toBe(5);
});

test("lost winner before transport and late response after cancellation stay blocking",async()=>{
  const a=await create(),p=await proofFrom(a.created.checkoutUrl),b=sendCount;
  let reads=0;
  const interrupted=createPay({...config,checkoutStart:{...config.checkoutStart!,withApproval:async(lookup,use)=>{
    reads++;if(reads===2)throw Error("synthetic lost caller after claim");
    return withApproval(lookup,use);
  }}});
  try{expect((await post(a.created.checkoutUrl,p,interrupted)).status).toBe(200);}
  finally{await interrupted.close();}
  expect((await post(a.created.checkoutUrl,p)).status).toBe(200);
  expect(await count(a.created.sessionId)).toBe(1);expect(sendCount).toBe(b);
  const c=await create(),cp=await proofFrom(c.created.checkoutUrl);
  transport=async r=>{
    await query(`UPDATE ${schema}.orders SET cancelled_at=clock_timestamp() WHERE external_ref=$1`,[c.v.order.reference]);
    return normal(r);
  };
  try{expect((await post(c.created.checkoutUrl,cp)).headers.get("location")).toBeNull();}
  finally{transport=normal;}
  expect(await count(c.created.sessionId)).toBe(1);expect(sendCount-b).toBe(1);
  const facts=await query(`SELECT e.kind FROM ${schema}.payment_events e JOIN ${schema}.payments p ON e.payment_id=p.id WHERE p.order_id=$1`,[(await state(c.created.sessionId)).order_id]);
  expect(facts.rows.some(r=>r.kind==="late_init_response")).toBe(true);
  const arow=await state(c.created.sessionId);
  const target={...scope,customerId,orderId:arow.order_id,sessionId:c.created.sessionId,attemptId:arow.id};
  const capture={kind:"capture" as const,captureId:id(),capturedAt:new Date(),binding:binding(),customerId,remoteCustomerId:"cus_checkout",
    reference:arow.reference,revisionId:arow.revision_id,mode:"payment" as const,amountMinor:101n,currency:"USD",
    factKey:id(),source:"lookup" as const,correlationId:id(),generation:arow.generation};
  expect((await tx(t=>settleObservation(t,target,capture,{destination:"sdk",assignee:"review"}))).disposition).not.toBe("fulfilled");
  expect((await query(`SELECT count(*)::int n FROM ${schema}.payments WHERE order_id=$1 AND capture_id=$2`,[arow.order_id,capture.captureId])).rows[0].n).toBe(1);
  expect((await query(`SELECT count(*)::int n FROM ${schema}.purchase_receipts WHERE order_id=$1`,[arow.order_id])).rows[0].n).toBe(0);
});

test("real Node mount and real Hono host mount are reachable; GET does not send",async()=>{
  const {created}=await create(),b=sendCount;
  const response=await fetch(created.checkoutUrl,{redirect:"manual"});
  expect(response.status).toBe(200);expect(await response.text()).toContain("USD 1.01");
  let handler:((c:{req:{raw:Request}})=>Promise<Response>)|undefined;
  const app={on(_methods:string[],_path:string,fn:typeof handler){handler=fn;return app;}};
  expect(pay.honoHandler(app)).toBe(app);
  expect((await handler!({req:{raw:new Request(created.checkoutUrl)}})).status).toBe(200);expect(sendCount).toBe(b);
  const proof=await proofFrom(created.checkoutUrl);
  const started=await fetch(created.checkoutUrl+"/start",{method:"POST",headers:{origin,"content-type":"application/x-www-form-urlencoded"},body:"proof="+proof,redirect:"manual"});
  expect(started.status).toBe(303);expect(sendCount-b).toBe(1);
  // Use the frozen workspace's Hono dependency from the standalone host,
  // not a new core dependency or a fake route-table assertion.
  const {createRequire}=await import("node:module");
  const require=createRequire(import.meta.url);
  const {Hono}=require("../../../../../apps/standalone/node_modules/hono") as {Hono:new()=>import("../../../src/types").HonoMount&
    {route(path:string,app:import("../../../src/types").HonoMount):unknown;fetch(request:Request):Promise<Response>}};
  const hostApp=new Hono();hostApp.route("/api/pay",pay.honoHandler(new Hono()));
  const second=await create();
  expect((await hostApp.fetch(new Request(second.created.checkoutUrl))).status).toBe(200);
  expect(sendCount-b).toBe(1);
  const hp=await proofFrom(second.created.checkoutUrl);
  expect((await hostApp.fetch(new Request(second.created.checkoutUrl+"/start",{method:"POST",
    headers:{origin,"content-type":"application/x-www-form-urlencoded"},body:"proof="+hp}))).status).toBe(303);
  expect(sendCount-b).toBe(2);
});

test("guest checkout keeps scoped ownership and cannot start after persisted guest approval is replaced",async()=>{
  const identity={externalId:"guest_"+id(),email:"guest-sensitive@example.test"};
  const guestPrincipal={...scope,actorId:"guest-host",identity:{customer:identity}};
  const v={...input(),customerId:undefined,customer:identity} as CheckoutInput;
  await persistQuote(host,guestPrincipal,"guest-host",identity.externalId,v,registration());
  const guest=createPay({...config,resolveCustomer:externalId=>externalId===identity.externalId?identity:null,
    authorize:r=>authorizeQuote(host,guestPrincipal,r)});
  try {
    const created=await guest.checkout.create(v),p=await proofFrom(created.checkoutUrl,guest),b=sendCount;
    await host.query("UPDATE host_orders SET customer_id='other-guest' WHERE reference=$1",[v.order.reference]);
    expect((await post(created.checkoutUrl,p,guest)).status).toBe(403);expect(sendCount).toBe(b);
    await host.query("UPDATE host_orders SET customer_id=$1 WHERE reference=$2",[identity.externalId,v.order.reference]);
    expect((await post(created.checkoutUrl,p,guest)).status).toBe(303);expect(sendCount-b).toBe(1);
    expect(JSON.stringify(sent.at(-1))).not.toContain(identity.email);
  }finally{await guest.close();}
});

test("approved basket renders exact allocation; changed basket, shipping, reservation and expired state deny",async()=>{
  const v={...input(),amountMinor:201,order:{...input().order,lineItems:[{lineId:"line_1",sku:"sku_1",quantity:2,
    unitAmountMinor:100,discountMinor:10,taxMinor:5}],shippingMinor:4,shippingTaxMinor:2}} as CheckoutInput;
  const {created}=await create(v),p=await proofFrom(created.checkoutUrl),b=sendCount;
  const html=await (await get(created.checkoutUrl)).text();
  expect(html).toContain("sku_1 × 2");expect(html).toContain("USD 2.01");expect(html).toContain("Shipping: 0.04");
  const {rows:[row]}=await host.query("SELECT approval FROM host_orders WHERE reference=$1",[v.order.reference]);
  for(const terms of [{...row.approval.terms,lineItems:[{...row.approval.terms.lineItems[0],quantity:3}]},
    {...row.approval.terms,shippingMinor:"5"},{...row.approval.terms,lineItems:[{...row.approval.terms.lineItems[0],discountMinor:"9"}]}]) {
    await host.query("UPDATE host_orders SET approval=$1 WHERE reference=$2",[JSON.stringify({...row.approval,terms}),v.order.reference]);
    expect((await post(created.checkoutUrl,p)).status).toBe(403);expect(await count(created.sessionId)).toBe(0);
  }
  await host.query("UPDATE host_orders SET approval=$1 WHERE reference=$2",[JSON.stringify(row.approval),v.order.reference]);
  await query(`UPDATE ${schema}.checkout_sessions SET state='expired',closed_at=clock_timestamp() WHERE id=$1`,[created.sessionId]);
  const expired=await (await get(created.checkoutUrl)).text();expect(expired).toContain("expired");expect(expired).not.toContain("<form");
  expect((await post(created.checkoutUrl,p)).status).toBe(403);expect(sendCount).toBe(b);
});

test("two carts race one host reservation; losing cart may prepare but cannot send",async()=>{
  const a=await create(),c=await create(),b=sendCount;
  // Both requests are independently approved quotes, but admission also
  // requires the host's current durable inventory reservation.
  await host.query("CREATE TABLE host_stock(id int PRIMARY KEY,remaining int NOT NULL CHECK(remaining>=0))");
  await host.query("INSERT INTO host_stock VALUES(1,1)");
  const reserve=async(ref:string)=>{
    const client=await host.connect();
    try{
      await client.query("BEGIN");
      const win=(await client.query("UPDATE host_stock SET remaining=remaining-1 WHERE id=1 AND remaining>0 RETURNING id")).rowCount===1;
      await client.query("UPDATE host_orders SET active=$1 WHERE reference=$2",[win,ref]);
      await client.query("COMMIT");return win;
    }catch(e){await client.query("ROLLBACK");throw e;}finally{client.release();}
  };
  const won=await Promise.all([reserve(a.v.order.reference),reserve(c.v.order.reference)]);
  expect(won.filter(Boolean)).toHaveLength(1);
  const results=await Promise.all([a,c].map(async x=>post(x.created.checkoutUrl,await proofFrom(x.created.checkoutUrl))));
  expect(results.map(r=>r.status).sort()).toEqual([303,403]);
  expect(sendCount-b).toBe(1);
  expect(await count((won[0]?c:a).created.sessionId)).toBe(0);
});

test("bound qualification, restore scope, route and current exact origin are required even for reuse; direct uncertainty is pending",async()=>{
  const {v,created}=await create(),p=await proofFrom(created.checkoutUrl),b=sendCount;
  const base=config.checkoutStart!;
  for(const qualification of [{...base.qualification,validUntil:new Date(Date.now()-1000).toISOString()},
    {...base.qualification,minMinor:"102"},{...base.qualification,credentialSource:"vault" as const,credentialEvidence:{...base.qualification.credentialEvidence,source:"vault" as const}}]) {
    const instance=createPay({...config,checkoutStart:{...base,qualification}});
    try{expect((await post(created.checkoutUrl,p,instance)).status).toBe(403);}finally{await instance.close();}
  }
  const foreign=id(),other=createPay({...config,projectId:foreign,checkoutStart:{...base,projectId:foreign,qualification:{...base.qualification,credentialEvidence:{...base.qualification.credentialEvidence,binding:{...base.qualification.credentialEvidence.binding,projectId:foreign}}}}});
  try{expect((await get(created.checkoutUrl,other)).status).toBe(404);expect((await post(created.checkoutUrl,p,other)).status).toBe(403);}
  finally{await other.close();}
  expect(sendCount).toBe(b);
  expect((await post(created.checkoutUrl,p)).status).toBe(303);
  for(const qualification of [{...base.qualification,origins:["https://different.synthetic.test"]},
    {...base.qualification,region:"GB"}]) {
    const instance=createPay({...config,checkoutStart:{...base,qualification}});
    try{expect((await post(created.checkoutUrl,p,instance)).headers.get("location")).toBeNull();}finally{await instance.close();}
  }
  expect(sendCount-b).toBe(1);
  transport=async()=>{throw Error("synthetic-direct-unknown");};
  try{
    const d=await create(input("redirect"));
    expect(d.created.start).toEqual({state:"pending"});expect(d.created.checkoutUrl.startsWith(origin+"/api/pay/checkout/")).toBe(true);
    // The public pending value must not be a mutable singleton that a host
    // caller can turn into a fake redirect for a future checkout invocation.
    Reflect.set(d.created.start!,"state","redirect");
    Reflect.set(d.created.start!,"url","https://unapproved.synthetic.test/pay");
    const retry=await pay.checkout.create(d.v);
    expect(retry.start).toEqual({state:"pending"});
    expect(retry.checkoutUrl.startsWith(origin+"/api/pay/checkout/")).toBe(true);
    expect(sendCount-b).toBe(2);
  }finally{transport=normal;}
  await expect(pay.checkout.create({customerId,mode:"subscription",order:{reference:v.order.reference,revision:1},
    planId:"unqualified",successUrl:origin+"/ok",cancelUrl:origin+"/cancel"})).rejects.toMatchObject({code:"UNSUPPORTED_CAPABILITY"});
});

test("redirect that expires while the host releases its approval fence is never emitted",async()=>{
  const {created}=await create(),p=await proofFrom(created.checkoutUrl),b=sendCount;
  let reads=0,expiresAt:Date|undefined;
  transport=async r=>{expiresAt=new Date(Date.now()+3000);return {...await normal(r),expiresAt};};
  const delayed=createPay({...config,checkoutStart:{...config.checkoutStart!,withApproval:async(lookup,use)=>{
    const call=++reads;await withApproval(lookup,use);
    if(call===3&&expiresAt) {
      // Explicitly wait past the persisted provider cutoff, not an
      // approximate sleep intended to race normal execution.
      await host.query("SELECT pg_sleep(GREATEST(0,EXTRACT(EPOCH FROM ($1::timestamptz-clock_timestamp()))+0.01)::double precision)",[expiresAt]);
    }
  }}});
  try {
    const result=await post(created.checkoutUrl,p,delayed);
    expect(result.status).toBe(200);expect(result.headers.get("location")).toBeNull();
    expect(reads).toBe(3);expect((await state(created.sessionId)).state).toBe("usable");
    expect((await post(created.checkoutUrl,p)).headers.get("location")).toBeNull();
    expect(sendCount-b).toBe(1);expect(await count(created.sessionId)).toBe(1);
  }finally{transport=normal;await delayed.close();}
});

type ReleasePhase="send"|"first redirect"|"saved redirect";
const cancellationPhase=(phase:ReleasePhase)=>phase==="first redirect"?3:2;

/** Cancel on the independent core connection only after the host's locked
 * callback has committed and before its async wrapper returns. Assert the
 * actual injection after each call so a moved/omitted callback cannot make
 * a negative test pass without exercising the review's race. */
async function cancelAtRelease(v:CheckoutInput,phase:ReleasePhase,baseline:number) {
  let reads=0,committed=false,sessionId:string|undefined,observedState:string|undefined,observedSends:number|undefined;
  const sdk=createPay({...config,checkoutStart:{...config.checkoutStart!,withApproval:async(lookup,use)=>{
    const call=++reads;
    await withApproval(lookup,use);
    if(lookup.orderReference!==v.order.reference||call!==cancellationPhase(phase))return;
    sessionId=lookup.sessionId;
    observedState=(await state(lookup.sessionId))?.state;observedSends=sendCount-baseline;
    const result=await query(`UPDATE ${schema}.orders SET cancelled_at=clock_timestamp()
      WHERE project_id=$1 AND environment='test' AND customer_id=$2 AND external_ref=$3 RETURNING id`,[scope.projectId,customerId,v.order.reference]);
    const checked=await host.query("SELECT reference FROM host_orders WHERE reference=$1",[v.order.reference]);
    const cancellation=await query(`SELECT cancelled_at FROM ${schema}.orders WHERE id=$1`,[result.rows[0]?.id]);
    committed=result.rowCount===1&&checked.rowCount===1&&cancellation.rows[0]?.cancelled_at instanceof Date;
  }}});
  return {sdk,verify:async()=>{
    expect(committed).toBe(true);expect(reads).toBe(cancellationPhase(phase));
    expect(observedState).toBe(phase==="send"?"sending":"usable");
    expect(observedSends).toBe(phase==="send"?0:1);
    expect(sessionId).toBeDefined();expect(await count(sessionId!)).toBe(1);
    expect(sendCount-baseline).toBe(phase==="send"?0:1);
    const a=await state(sessionId!);
    expect((await query(`SELECT count(*)::int n FROM ${schema}.purchase_receipts WHERE order_id=$1`,[a.order_id])).rows[0].n).toBe(0);
    return sessionId!;
  }};
}

for(const presentation of ["hosted_page","custom"] as const) for(const phase of ["send","first redirect","saved redirect"] as const) {
  test(`C01 cancellation committed at ${phase} host release denies ${presentation} handoff and retry`,async()=>{
    const {v,created}=await create(input(presentation)),proof=await proofFrom(created.checkoutUrl),baseline=sendCount;
    if(phase==="saved redirect")expect((await post(created.checkoutUrl,proof)).status).toBe(303);
    const gate=await cancelAtRelease(v,phase,baseline);
    try {
      const result=await post(created.checkoutUrl,proof,gate.sdk);
      expect(result.headers.get("location")).toBeNull();expect(result.status).toBe(200);
      expect(await gate.verify()).toBe(created.sessionId);
      expect(await (await get(created.checkoutUrl)).text()).toContain("cancelled");
      const restarted=createPay(config);
      try {
        const retry=await post(created.checkoutUrl,proof,restarted);
        expect(retry.headers.get("location")).toBeNull();
        expect(await count(created.sessionId)).toBe(1);
        expect(sendCount-baseline).toBe(phase==="send"?0:1);
      }finally{await restarted.close();}
    }finally{await gate.sdk.close();}
  });
}

for(const phase of ["send","first redirect","saved redirect"] as const) {
  test(`C01 cancellation committed at ${phase} host release denies trusted direct redirect and retry`,async()=>{
    const v=input("redirect"),baseline=sendCount;
    await persistQuote(host,principal(),"host",customerId,v,registration());
    if(phase==="saved redirect") {
      const initial=await pay.checkout.create(v);expect(initial.start?.state).toBe("redirect");
    }
    const gate=await cancelAtRelease(v,phase,baseline);
    try {
      const result=await gate.sdk.checkout.create(v);
      expect(result.start).toEqual({state:"pending"});
      expect(result.checkoutUrl.startsWith(origin+"/api/pay/checkout/")).toBe(true);
      expect(await gate.verify()).toBe(result.sessionId);
      expect(await (await get(result.checkoutUrl)).text()).toContain("cancelled");
      const restarted=createPay(config);
      try {
        await expect(restarted.checkout.create(v)).rejects.toBeDefined();
        expect(await count(result.sessionId)).toBe(1);
        expect(sendCount-baseline).toBe(phase==="send"?0:1);
      }finally{await restarted.close();}
    }finally{await gate.sdk.close();}
  });
}

test("C01 ordinary credits with no basket still renders, starts and reuses one result",async()=>{
  const v:CheckoutInput={customerId,mode:"credits",order:{reference:id(),revision:1},amountMinor:101,currency:"USD",
    creditAmount:25,presentation:"hosted_page",idempotencyKey:id(),successUrl:origin+"/ok",cancelUrl:origin+"/cancel"};
  const {created}=await create(v),b=sendCount;
  expect(await (await get(created.checkoutUrl)).text()).toContain("Credits: 25");
  const proof=await proofFrom(created.checkoutUrl);
  const initial=await post(created.checkoutUrl,proof);expect(initial.status).toBe(303);
  const replay=await post(created.checkoutUrl,proof);
  expect(replay.headers.get("location")).toBe(initial.headers.get("location"));
  expect(sendCount-b).toBe(1);expect(await count(created.sessionId)).toBe(1);
});

test("C01 final core dispatch check fences post-release token revocation and stale generation",async()=>{
  for(const fault of ["token","generation"] as const){
    const {created}=await create(),proof=await proofFrom(created.checkoutUrl),b=sendCount;
    let reads=0,applied=false;
    const delayed=createPay({...config,checkoutStart:{...config.checkoutStart!,withApproval:async(lookup,use)=>{
      const call=++reads;await withApproval(lookup,use);
      if(call===2){
        const result=fault==="token"?
          await query(`UPDATE ${schema}.checkout_tokens SET revoked_at=clock_timestamp() WHERE session_id=$1`,[created.sessionId]):
          await query(`UPDATE ${schema}.provider_transactions SET generation=generation+1 WHERE session_id=$1`,[created.sessionId]);
        applied=result.rowCount===1;
      }
    }}});
    try{
      const result=await post(created.checkoutUrl,proof,delayed);
      expect(applied).toBe(true);expect(reads).toBe(2);
      expect(result.headers.get("location")).toBeNull();expect(sendCount-b).toBe(0);
      expect(await count(created.sessionId)).toBe(1);
      expect((await post(created.checkoutUrl,proof)).headers.get("location")).toBeNull();expect(sendCount-b).toBe(0);
    }finally{await delayed.close();}
  }
});

test("C01 final core redirect check fences credential revocation after saved-result approval release",async()=>{
  const {created}=await create(),proof=await proofFrom(created.checkoutUrl),b=sendCount;
  expect((await post(created.checkoutUrl,proof)).status).toBe(303);
  let reads=0,applied=false;
  const delayed=createPay({...config,checkoutStart:{...config.checkoutStart!,withApproval:async(lookup,use)=>{
    const call=++reads;await withApproval(lookup,use);
    if(call===2){
      const result=await h.client.query(`UPDATE ${schema}.credential_versions SET revoked_at=clock_timestamp()
        WHERE account_id=$1 AND purpose='api' AND version=1`,[accountId]);
      applied=result.rowCount===1;
    }
  }}});
  try{
    const result=await post(created.checkoutUrl,proof,delayed);
    expect(applied).toBe(true);expect(reads).toBe(2);
    expect(result.headers.get("location")).toBeNull();expect(sendCount-b).toBe(1);
    expect(await count(created.sessionId)).toBe(1);
  }finally{
    await delayed.close();
    await h.client.query(`UPDATE ${schema}.credential_versions SET revoked_at=NULL WHERE account_id=$1 AND purpose='api' AND version=1`,[accountId]);
  }
});

test("T29 synthetic personal, card, bank, proof, credential and redirect markers stay out of core sinks",async()=>{
  const {created}=await create(),p=await proofFrom(created.checkoutUrl);
  const token=created.checkoutUrl.split("/").at(-1)!;
  const markers=["synthetic_secret_key_marker","synthetic_bank_marker","4111111111111111","synthetic_person@example.test",token,p,marker];
  expect((await post(created.checkoutUrl,p,pay,{},"proof="+p+"&card="+markers[2]+"&bank="+markers[1])).status).toBe(403);
  transport=async()=>{throw Error(markers.join(" "));};
  try{
    const res=await post(created.checkoutUrl,p);expect(res.status).toBe(200);
    const body=await res.text();for(const m of markers)expect(body).not.toContain(m);
  }finally{transport=normal;}
  // These core persistence sinks span this disposable project's earlier
  // successful redirects too. Ciphertext and digest bytes are allowed.
  for(const table of ["checkout_tokens","idempotency_keys","provider_transactions","payments","payment_events","audit_logs",
    "hook_deliveries","webhook_events","customers","purchase_receipts","job_leases","adjustment_cases"]){
    const data=(await h.client.query(`SELECT coalesce(json_agg(t)::text,'[]') AS data FROM ${schema}.${table} t`)).rows[0].data as string;
    for(const m of markers)expect(data.includes(m),table+" contains prohibited plaintext").toBe(false);
  }
  const dispatch=JSON.stringify(sent.at(-1));for(const m of markers)expect(dispatch).not.toContain(m);
});

// Dedicated browser check is opt-in because the frozen manifest does not
// include browser binaries or Playwright. The normal Docker suite still
// executes all mounted HTTP and state assertions above.
test.skipIf(!process.env.RQXP_BROWSER_ENGINE)("zero-JS actual browser, CSP, hostile markup, origin and back navigation",async()=>{
  const {execFile}=await import("node:child_process");
  const {promisify}=await import("node:util");
  const {fileURLToPath}=await import("node:url");
  const {created}=await create(),b=sendCount,prior=browserStatuses.length;
  const script=fileURLToPath(new URL("browser.mjs",import.meta.url));
  const result=await promisify(execFile)(process.execPath,[script],{env:{...process.env,RQXP_BROWSER_CHECKOUT:created.checkoutUrl},timeout:40_000});
  console.log(result.stdout.trim());
  expect(browserStatuses.slice(prior)).toEqual([403,303,303]);
  expect(sendCount-b).toBe(1);expect(await count(created.sessionId)).toBe(1);
},60_000);
