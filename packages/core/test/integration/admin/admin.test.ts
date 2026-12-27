import { afterEach,beforeEach,expect,test } from "vitest";
import { Pool,type PoolClient } from "pg";
import { createServer } from "node:http";
import { randomBytes,createHash } from "node:crypto";
import { createRequire } from "node:module";
import { createPay } from "../../../src";
import type { AdminAuthority,AdminConfig,AdminCredentialEvidence,Pay,PayConfig } from "../../../src/types";
import { startPostgres,type PostgresHarness } from "../postgres";
import { provision,installConversionSchema,roles,insert } from "../owner-integration-fixtures";
import { generateUuidV7 as id } from "../../../src/infra/database/uuid";
import { createDatabaseClientFromConfig,type DatabaseClient } from "../../../src/infra/database/client";
import { parseConfig } from "../../../src/foundation/config";
import type { DatabaseSchema } from "../../../src/infra/database/schema";
import { runTransaction,type DatabaseTransaction } from "../../../src/infra/database/transaction";
import { standaloneSessions } from "../../../src/interfaces/admin/sessions";
import { stageEnvironmentCredential,activateCredential,revokeCredential,registerMerchant } from "../../../src/infra/vault/credentials";
import type { CredentialEvidence,MerchantBinding } from "../../../src/infra/vault/eligibility";
import { rememberRoute } from "../../../src/domain/payments/route";
import { persistPlanRevision,startTrial } from "../../../src/domain/subscriptions";
import { acquireLease,releaseLease } from "../../../src/orchestration/reconciliation/leases";
import { createCaseService } from "../../../src/domain/payments/cases";
const schema="admin_037",marker="SYNTHETIC_PERSONAL_BANK_CREDENTIAL_037";
const env="test" as const;
let epoch:{installationId:string;readinessNonce:string};
let key:Buffer,secret:string,replacement:string;
const secureOrigin="https://admin.synthetic.test";
let h:PostgresHarness,projectId:string,customerId:string,otherId:string,paymentId:string,accountId:string,merchantRef:string;
let pool:Pool,pool2:Pool,worker:Pool,db:DatabaseClient<DatabaseSchema>,vaultDb:DatabaseClient<DatabaseSchema>,origin:string,active:Pay;
let base:PayConfig,embedded:Pay,second:Pay,preview:Pay,stand:Pay,stand2:Pay;
let authority:unknown=true,operatorLimit="60",checks=0,failBridgeFinish=false,bridgeAuths=0;
let evidence:AdminCredentialEvidence[]=[];
const allPay:Pay[]=[];
const pools=new Map<Pool,Set<PoolClient>>();
// Teardown owns only resources from the current scenario, including partial setup.
let fixture:{h?:PostgresHarness;db?:DatabaseClient<DatabaseSchema>;vaultDb?:DatabaseClient<DatabaseSchema>;server?:ReturnType<typeof createServer>}={};
const scope=()=>({projectId,environment:env});
const rowScope=()=>({project_id:projectId,environment:env});
function makePool(role:string,max=12){
  const p=new Pool({connectionString:h.databaseUrl,options:"-c role="+role,max});
  const remaining=new Set<PoolClient>();pools.set(p,remaining);
  p.on("connect",c=>remaining.add(c));p.on("remove",c=>remaining.delete(c));return p;
}
function instance(admin:AdminConfig,opts:Partial<PayConfig>={}){
  const p=createPay({...base,...opts,admin});allPay.push(p);return p;
}
function standalone(s=secret,version=1,dbPool=pool,ip="192.0.2.12"){
  const prev=process.env.ROOQX_ADMIN_SECRET;process.env.ROOQX_ADMIN_SECRET=s;
  try{return instance({mode:"standalone",secretVersion:version,network:r=>r.headers.has("x-forwarded-for")?null:{clientIp:ip,host:"admin.synthetic.test",secure:true}},
    {database:dbPool,appOrigin:secureOrigin});}
  finally{if(prev===undefined)delete process.env.ROOQX_ADMIN_SECRET;else process.env.ROOQX_ADMIN_SECRET=prev;}
}
async function tx<T>(work:(t:DatabaseTransaction<DatabaseSchema>)=>Promise<T>,client=db){
  const r=await runTransaction(client,work);if(r.status!=="committed")throw r.error;return r.value;
}
async function insertRow(table:string,row:Record<string,unknown>){await insert(h.client,schema,table,{...rowScope(),...row});}
async function financialFixture(){
  const c=id(),account=id(),order=id(),revision=id(),session=id(),attempt=id(),pay=id();
  const merchant="acct_"+id(),now=new Date();
  for(const [table,row] of [
    ["customers",{id:c,external_id:marker+"_"+c,contact_ciphertext:Buffer.from(marker)}],
    ["merchant_provider_accounts",{id:account,provider:"stripe",merchant_ref:merchant,verified_at:now}],
    ["orders",{id:order,customer_id:c,external_ref:marker+"_"+order}],
    ["order_revisions",{id:revision,customer_id:c,order_id:order,revision:1,mode:"payment",amount_minor:"100",currency:"USD",terms:"{}",terms_hash:"synthetic"}],
    ["checkout_sessions",{id:session,customer_id:c,order_id:order,revision_id:revision,state:"completed",expires_at:now}],
    ["provider_transactions",{id:attempt,customer_id:c,order_id:order,revision_id:revision,session_id:session,account_id:account,reference:marker+"_"+attempt,request_hash:"synthetic",state:"succeeded"}],
    ["payments",{id:pay,customer_id:c,order_id:order,revision_id:revision,account_id:account,attempt_id:attempt,amount_minor:"100",currency:"USD",status:"succeeded",capture_id:marker+"_"+pay,captured_at:now,refund_status:"none",dispute_status:"none"}],
  ] as const)await insertRow(table,row);
  await tx(async t=>{
    const p=await t.db.selectFrom("payments").selectAll().where("id","=",pay).executeTakeFirstOrThrow();
    await rememberRoute(t,p,{provider:"stripe",merchantRef:merchant},{region:"US",method:"card",apiVersion:"2025-03-31.basil"},now,"checkout");
  });
  return {c,account,pay,merchant};
}
beforeEach(async()=>{
  // A fresh disposable database per scenario isolates even the schema-wide
  // login budget and append-only secret version fences. Instances and pools
  // within a scenario still share the same real database and installation.
  fixture={};allPay.length=0;pools.clear();
  authority=true;operatorLimit="60";checks=0;failBridgeFinish=false;bridgeAuths=0;evidence=[];
  epoch={installationId:"admin-install",readinessNonce:id()};
  key=randomBytes(32);secret=randomBytes(32).toString("base64url");replacement=randomBytes(32).toString("base64url");
  h=fixture.h=await startPostgres();await provision(h);await installConversionSchema(h,schema);
  projectId=(await h.client.query<{id:string}>(`select id from ${schema}.projects`)).rows[0]!.id;
  expect((await h.client.query(`select
    (select count(*)::int from ${schema}.admin_sessions) sessions,
    (select count(*)::int from ${schema}.login_attempts) attempts,
    (select count(*)::int from ${schema}.audit_logs where action='admin.secret_epoch') versions`)).rows[0]).toEqual({sessions:0,attempts:0,versions:0});
  await insertRow("privacy_scopes",{installation_id:epoch.installationId,readiness_nonce:epoch.readinessNonce,ready:true,network_window_ms:900000});
  pool=makePool(roles.runtime);pool2=makePool(roles.runtime);worker=makePool(roles.credentialWorker,2);
  expect((await pool.query("select current_user as role")).rows[0].role).toBe(roles.runtime);
  db=fixture.db=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({deployment:"local",environment:env,database:pool,schema}));
  vaultDb=fixture.vaultDb=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({deployment:"local",environment:env,database:worker,schema}));
  const server=fixture.server=createServer((req,res)=>{res.setHeader("Set-Cookie","host_cookie=synthetic; Path=/");active.nodeHandler()(req,res);});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));origin="http://127.0.0.1:"+(server.address() as {port:number}).port;
  const f=await financialFixture();customerId=f.c;accountId=f.account;paymentId=f.pay;merchantRef=f.merchant;
  otherId=id();await insertRow("customers",{id:otherId,external_id:marker+"_"+otherId});
  await insert(h.client,schema,"customers",{project_id:projectId,environment:"live",id:id(),external_id:"foreign_live"});
  base={...scope(),deployment:"local",database:pool,schema,appOrigin:origin,privacy:epoch,authorize:()=>null};
  const config:AdminConfig={mode:"embedded",csrfKey:key,authorize:(_r,ctx)=>{
    checks++;if(failBridgeFinish&&ctx.action==="replayHook"&&++bridgeAuths>1)return false;expect(ctx.projectId).toBe(projectId);expect(ctx.environment).toBe(env);
    if(authority==="throw")throw Error(marker);
    if(authority==="operator")return {authorized:true,actorId:"staff",role:"operator",permissions:["refund","cancelSubscription","extendTrial","replayHook"],limits:{refundMinor:{USD:operatorLimit},trialEndBefore:Date.now()+10*86400000},reauthenticatedAt:Date.now()-100};
    if(authority==="owner")return {authorized:true,actorId:"owner",role:"owner",reauthenticatedAt:Date.now()-100};
    return authority;
  },credentialEvidence:async()=>evidence};
  embedded=instance(config);second=instance(config,{database:pool2});
  preview=instance({mode:"local_preview"});
  stand=standalone();stand2=standalone(secret,1,pool2);active=embedded;
});
afterEach(async()=>{
  const failures:unknown[]=[];const clean=async(f:()=>Promise<unknown>)=>{try{await f();}catch(e){failures.push(e);}};
  const server=fixture.server;
  if(server?.listening)await clean(()=>new Promise<void>((r,j)=>server.close(e=>e?j(e):r())));
  for(const p of allPay)await clean(()=>p.close());
  await clean(async()=>fixture.db?.close());await clean(async()=>fixture.vaultDb?.close());
  for(const [p,remaining] of pools)await clean(async()=>{
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      await Promise.race([p.end(),new Promise<never>((_,j)=>{timer=setTimeout(()=>j(Error("admin pool end timed out")),10000);})]);
      if(remaining.size)await new Promise<void>((r,j)=>{
        const wait=setTimeout(()=>{p.off("remove",done);j(Error("admin pool drain timed out"));},10000);
        function done(){if(!remaining.size){clearTimeout(wait);p.off("remove",done);r();}}
        p.on("remove",done);done();
      });
    }finally{clearTimeout(timer);}
    expect(remaining.size).toBe(0);console.log("admin fixture before shutdown outstanding",remaining.size);
  });
  await clean(async()=>fixture.h?.stop());if(failures.length)throw new AggregateError(failures);
});
function route(path:string,o=origin){return o+"/api/pay/admin/"+path;}
function postReq(path:string,body:unknown,csrf:string,cookie?:string,o=origin,extra:Record<string,string>={}){
  return new Request(route(path,o),{method:"POST",headers:{"content-type":"application/json",origin:o,"sec-fetch-site":"same-origin",
    "x-rqxp-admin":"1","x-rqxp-csrf":csrf,...(cookie?{cookie}:{}),...extra},body:JSON.stringify(body)});
}
async function proof(p=embedded){const r=await p.adminHandler()(new Request(route("session")));expect(r.status).toBe(200);return (await r.json()).csrf as string;}
const reason="customer_request" as const;
async function write(p:Pay,path:string,body:unknown,csrf:string){return p.adminHandler()(postReq(path,body,csrf));}
async function login(p:Pay,s=secret){
  const g=await p.adminHandler()(new Request(route("login",secureOrigin)));expect(g.status).toBe(200);
  const csrf=(await g.json()).csrf as string;
  const r=await p.adminHandler()(postReq("login",{secret:s},csrf,undefined,secureOrigin));expect(r.status).toBe(200);
  const cookie=r.headers.get("set-cookie")!;expect(cookie).toContain("__Host-rqxp_admin_session=");expect(cookie).toContain("Secure");expect(cookie).toContain("HttpOnly");expect(cookie).toContain("SameSite=Strict");expect(cookie).not.toContain("Domain=");
  const j=await r.json();return {cookie:cookie.split(";")[0]!,csrf:j.csrf as string,expires:j.expiresAt as string};
}
test("T28 default disabled, unknown route, host callback errors, Boolean and viewer access; Next/Hono/direct and masked reads",async()=>{
  const disabled=instance({mode:"disabled"});
  expect((await disabled.nextHandler().GET(new Request(route("customers")))).status).toBe(403);
  expect((await disabled.nextHandler().GET(new Request(route("users")))).status).toBe(404);
  authority="throw";expect((await embedded.adminHandler()(new Request(route("customers")))).status).toBe(403);
  authority={authorized:true,role:"owner",get actorId(){throw Error(marker);}};
  expect((await embedded.adminHandler()(new Request(route("customers")))).status).toBe(403);
  authority=true;
  const r=await embedded.nextHandler().GET(new Request(route("customers?limit=1")));
  expect(r.status).toBe(200);expect(r.headers.get("vary")).toBe("Cookie, Authorization");expect(r.headers.get("cache-control")).toContain("no-store");
  const j=await r.json();expect(j.items).toHaveLength(1);expect(j.nextCursor).not.toBeNull();
  expect(JSON.stringify(j)).not.toContain(marker);
  expect((await embedded.adminHandler()(new Request(route("customers?limit=101")))).status).toBe(400);
  expect((await embedded.adminHandler()(new Request(route("customers?environment=live")))).status).toBe(400);
  expect((await embedded.adminHandler()(new Request(route("customers?limit=1&limit=2")))).status).toBe(400);
  const q=await embedded.adminHandler()(new Request(route("payments?customerId="+customerId)));
  expect(await q.json()).toMatchObject({items:[{id:paymentId,amountMinor:"100",currency:"USD"}]});
  expect((await write(embedded,"refunds",{commandId:id(),reason,customerId,paymentId,amountMinor:"1"},"fake")).status).toBe(403);
  const require=createRequire(import.meta.url);
  const {Hono}=require("../../../../../apps/standalone/node_modules/hono") as {Hono:new()=>import("../../../src/types").HonoMount&
    {route(path:string,app:unknown):unknown;request(input:Request):Promise<Response>}};
  const app=new Hono();app.route("/api/pay",embedded.honoHandler(new Hono()));
  expect((await app.request(new Request(route("health")))).status).toBe(200);
  expect((await app.request(new Request(route("users")))).status).toBe(404);
  expect(checks).toBeGreaterThan(4);
});
test("local preview requires actual direct loopback socket/host; no mutation or forwarded fallback",async()=>{
  active=preview;
  expect((await preview.adminHandler()(new Request(route("customers")))).status).toBe(403);
  expect((await fetch(route("customers"))).status).toBe(200);
  expect((await fetch(route("customers"),{headers:{"x-forwarded-for":"127.0.0.1"}})).status).toBe(403);
  expect((await fetch(route("refunds"),{method:"POST",headers:{"content-type":"application/json",origin,"sec-fetch-site":"same-origin","x-rqxp-admin":"1"},body:"{}"})).status).toBe(403);
  expect(()=>instance({mode:"local_preview"},{environment:"live"})).toThrow();
  active=embedded;
});
test("authorization, CSRF, exact delegated currency limit and duplicate concurrent reservation; changed intent and cross-owner denied",async()=>{
  authority="operator";const csrf=await proof(),v={commandId:id(),reason,customerId,paymentId,amountMinor:"35"};
  expect((await embedded.adminHandler()(postReq("refunds",v,csrf,undefined,origin,{origin:"https://evil.test"}))).status).toBe(403);
  expect((await embedded.adminHandler()(postReq("refunds",v,csrf,undefined,origin,{"sec-fetch-site":"cross-site"}))).status).toBe(403);
  expect((await write(embedded,"refunds",v,"bad")).status).toBe(403);
  expect((await write(embedded,"refunds",{...v,customerId:otherId},csrf)).status).toBe(403);
  expect((await write(embedded,"refunds",{...v,amountMinor:"61"},csrf)).status).toBe(403);
  const barrier=await pool.connect();let work:Promise<Response[]>|undefined;
  try{
    await barrier.query("BEGIN");await barrier.query(`select id from ${schema}.payments where id=$1 for update`,[paymentId]);
    const pid=(await barrier.query("SELECT pg_backend_pid() pid")).rows[0].pid;
    work=Promise.all([write(embedded,"refunds",v,csrf),write(second,"refunds",v,csrf)]);
    const until=Date.now()+10000;
    while(Date.now()<until){if(Number((await h.client.query("select count(*) from pg_stat_activity where $1=any(pg_blocking_pids(pid))",[pid])).rows[0].count)>0)break;await new Promise<void>(r=>setImmediate(r));}
    expect(Number((await h.client.query("select count(*) from pg_stat_activity where $1=any(pg_blocking_pids(pid))",[pid])).rows[0].count)).toBeGreaterThan(0);
  }finally{await barrier.query("ROLLBACK");barrier.release();}
  const res=await work!;expect(res.map(x=>x.status)).toEqual([200,200]);const [a,b]=await Promise.all(res.map(x=>x.json()));
  expect(a).toEqual(b);expect(a).toMatchObject({amountMinor:"35",status:"pending"});
  expect((await h.client.query(`select count(*)::int n from ${schema}.refunds where payment_id=$1`,[paymentId])).rows[0].n).toBe(1);
  expect((await write(embedded,"refunds",{...v,amountMinor:"36"},csrf)).status).toBe(409);
  operatorLimit="10";expect((await write(second,"refunds",v,csrf)).status).toBe(403);operatorLimit="60";
  authority=true;expect((await write(embedded,"refunds",v,csrf)).status).toBe(403);
  expect((await h.client.query(`select count(*)::int n from ${schema}.audit_logs where action='admin.refund' and command_ref=$1 and actor_ref='staff' and reason_code=$2 and outcome in ('reserved','replayed')`,[v.commandId,reason])).rows[0].n).toBe(2);
  expect((await h.client.query(`select count(*)::int n from ${schema}.audit_logs where action='admin.refund' and command_ref=$1 and outcome='IDEMPOTENCY_CONFLICT'`,[v.commandId])).rows[0].n).toBe(1);
});
test("owner credit adjustment exact once, insufficient deduction rollback, role denial and marker rejection",async()=>{
  authority="owner";const csrf=await proof(),v={commandId:id(),reason:"correction",customerId,direction:"up",units:"17"};
  const a=await write(embedded,"credits/adjust",v,csrf),b=await write(second,"credits/adjust",v,csrf);
  expect(a.status).toBe(200);expect(await a.json()).toEqual(await b.json());
  expect((await (await embedded.adminHandler()(new Request(route("balances?customerId="+customerId)))).json()).available).toBe("17");
  expect((await write(embedded,"credits/adjust",{...v,direction:"down"},csrf)).status).toBe(409);
  expect((await write(embedded,"credits/adjust",{...v,commandId:id(),direction:"down",units:"18"},csrf)).status).toBe(400);
  expect((await write(embedded,"credits/adjust",{...v,commandId:id(),reason:marker},csrf)).status).toBe(400);
  authority="operator";expect((await write(embedded,"credits/adjust",v,csrf)).status).toBe(403);
  const sink=(await h.client.query(`select string_agg(row_to_json(a)::text,'') as j from ${schema}.audit_logs a`)).rows[0].j;
  expect(sink).not.toContain(marker);expect(sink).not.toContain(csrf);
});
test("standalone signed, digest-only sessions across instances, exact CSRF and fresh reauth, logout and secure attributes",async()=>{
  const authenticated=await login(stand);
  const get=()=>new Request(route("session",secureOrigin),{headers:{cookie:authenticated.cookie}});
  expect((await stand2.nextHandler().GET(get())).status).toBe(200);
  expect((await stand2.adminHandler()(new Request(route("session",secureOrigin),{headers:{cookie:authenticated.cookie+"; "+authenticated.cookie}}))).status).toBe(403);
  expect((await stand2.adminHandler()(new Request(route("session",secureOrigin),{headers:{cookie:authenticated.cookie+"x"}}))).status).toBe(403);
  const stored=(await h.client.query(`select session_digest,authenticated_at,expires_at from ${schema}.admin_sessions where revoked_at is null order by created_at desc limit 1`)).rows[0];
  expect(stored.session_digest).toEqual(createHash("sha256").update(authenticated.cookie.split("=")[1]!).digest());
  expect(stored.expires_at.getTime()-stored.authenticated_at.getTime()).toBe(8*3600000);
  expect((await stand2.adminHandler()(postReq("logout",{},authenticated.csrf,authenticated.cookie,secureOrigin,{"x-rqxp-admin":"0"}))).status).toBe(403);
  const re=await stand2.adminHandler()(postReq("reauthenticate",{secret},authenticated.csrf,authenticated.cookie,secureOrigin));expect(re.status).toBe(200);
  const c=re.headers.get("set-cookie")!.split(";")[0]!,pr=(await re.json()).csrf;
  expect((await stand.adminHandler()(get())).status).toBe(403);
  expect((await stand.adminHandler()(postReq("logout",{},pr,c,secureOrigin))).status).toBe(200);
  expect((await stand2.adminHandler()(new Request(route("session",secureOrigin),{headers:{cookie:c}}))).status).toBe(403);
});
test("actual Node standalone loopback exception appends cookies; untrusted proxy blocked",async()=>{
  const old=process.env.ROOQX_ADMIN_SECRET;process.env.ROOQX_ADMIN_SECRET=secret;
  try{active=instance({mode:"standalone"});}finally{if(old===undefined)delete process.env.ROOQX_ADMIN_SECRET;else process.env.ROOQX_ADMIN_SECRET=old;}
  const g=await fetch(route("login"));expect(g.status).toBe(200);
  const csrf=(await g.json()).csrf;
  const args={method:"POST",headers:{"content-type":"application/json",origin,"sec-fetch-site":"same-origin","x-rqxp-admin":"1","x-rqxp-csrf":csrf},body:JSON.stringify({secret})};
  expect((await fetch(route("login"),{...args,headers:{...args.headers,"x-forwarded-for":"127.0.0.1"}})).status).toBe(403);
  const result=await fetch(route("login"),args);expect(result.status).toBe(200);
  const cookies=result.headers.getSetCookie();expect(cookies).toHaveLength(2);expect(cookies[0]).toContain("host_cookie=synthetic");expect(cookies[1]).toContain("rqxp_admin_loopback=");expect(cookies[1]).not.toContain("Secure");
  active=embedded;
});
test("database clock expiry and five-minute freshness; secret replacement fences old instances",async()=>{
  const sess=standaloneSessions(scope(),epoch.installationId,epoch.readinessNonce,secret,Buffer.from(secret,"base64url"),1,secureOrigin);
  const old=await tx(async t=>{const now=await t.readClockTimestamp();return sess.issue(t,new Date(now.getTime()-9*3600000),new Date(now.getTime()-3600000));});
  expect((await stand.adminHandler()(new Request(route("session",secureOrigin),{headers:{cookie:"__Host-rqxp_admin_session="+old.token}}))).status).toBe(403);
  const stale=await tx(async t=>{const now=await t.readClockTimestamp();return sess.issue(t,new Date(now.getTime()-301000),new Date(now.getTime()+3600000));});
  const c="__Host-rqxp_admin_session="+stale.token;
  const get=await stand.adminHandler()(new Request(route("session",secureOrigin),{headers:{cookie:c}}));expect(get.status).toBe(200);
  const csrf=(await get.json()).csrf;
  expect((await stand.adminHandler()(postReq("credits/adjust",{commandId:id(),reason:"correction",customerId,direction:"up",units:"1"},csrf,c,secureOrigin))).status).toBe(403);
  const newWrongVersion=standalone(replacement,1);
  expect((await newWrongVersion.adminHandler()(new Request(route("login",secureOrigin)))).status).toBe(403);
  const newStand=standalone(replacement,2);
  expect((await newStand.adminHandler()(new Request(route("login",secureOrigin)))).status).toBe(200);
  expect((await stand.adminHandler()(new Request(route("session",secureOrigin),{headers:{cookie:c}}))).status).toBe(403);
  expect((await stand.adminHandler()(new Request(route("login",secureOrigin)))).status).toBe(403);
  expect(Number((await h.client.query(`select count(*) from ${schema}.admin_sessions where revoked_at is null`)).rows[0].count)).toBe(0);
});
test("concurrent five-failure keyed-IP admission across instances before comparison, rate rows contain no raw IP/secret",async()=>{
  const a=standalone(replacement,2,pool),b=standalone(replacement,2,pool2);
  const g=await a.adminHandler()(new Request(route("login",secureOrigin)));expect(g.status).toBe(200);const csrf=(await g.json()).csrf;
  const replies=await Promise.all(Array.from({length:8},(_,i)=>(i%2?a:b).adminHandler()(postReq("login",{secret:"wrong-synthetic"},csrf,undefined,secureOrigin))));
  expect(replies.filter(r=>r.status===403)).toHaveLength(5);expect(replies.filter(r=>r.status===429)).toHaveLength(3);
  const rows=(await h.client.query(`select action,encode(ip_hash,'hex') hash from ${schema}.login_attempts where created_at>clock_timestamp()-interval '15 minutes'`)).rows;
  expect(rows.filter(x=>x.action==="admin.login.failure")).toHaveLength(5);expect(new Set(rows.map(x=>x.hash)).size).toBe(1);
  expect(JSON.stringify(rows)).not.toContain("192.0.2.12");expect(JSON.stringify(rows)).not.toContain(replacement);
});
test("local cardless trial extension and scheduled cancellation reuse protected commands; hook replay is one effect",async()=>{
  // The trial owns its customer and credits; neither depends on the adjustment test.
  const trialCustomerId=id();await insertRow("customers",{id:trialCustomerId,external_id:marker+"_"+trialCustomerId});
  authority="owner";const ownerCsrf=await proof();
  expect((await write(embedded,"credits/adjust",{commandId:id(),reason:"correction",customerId:trialCustomerId,direction:"up",units:"17"},ownerCsrf)).status).toBe(200);
  authority="operator";const csrf=await proof();
  const plan=await tx(t=>persistPlanRevision(t,{...scope(),accountId,providerPlanId:"plan_"+id(),planKey:"admin-pro",revision:1,
    amountMinor:100n,currency:"USD",interval:"month",productRevision:"v1",features:["read"]}));
  const subscriptionId=await tx(t=>startTrial(t,{owner:{...scope(),customerId:trialCustomerId},commandKey:id(),correlationId:id(),accountId,
    planKey:plan.planKey,planRevisionId:plan.id,kind:"cardless",duration:{days:1}}));
  const extend={commandId:id(),reason,customerId:trialCustomerId,subscriptionId,end:new Date(Date.now()+2*86400000).toISOString()};
  const e=await write(embedded,"subscriptions/extend-trial",extend,csrf);expect(e.status).toBe(200);
  expect(await e.json()).toMatchObject({id:subscriptionId,status:"completed"});
  expect((await write(second,"subscriptions/extend-trial",extend,csrf)).status).toBe(200);
  const cancel={commandId:id(),reason,customerId:trialCustomerId,subscriptionId};
  expect((await write(embedded,"subscriptions/cancel",cancel,csrf)).status).toBe(200);
  const row=(await h.client.query(`select auto_renew,cancel_at,trial_end from ${schema}.subscriptions where id=$1`,[subscriptionId])).rows[0];
  expect(row.auto_renew).toBe(false);expect(row.cancel_at.getTime()).toBe(row.trial_end.getTime());
  expect((await h.client.query(`select count(*)::int n from ${schema}.subscription_events where subscription_id=$1 and kind='trial_extended'`,[subscriptionId])).rows[0].n).toBe(1);
  const deliveryKey=id(),hookId=id();
  await insertRow("hook_deliveries",{id:hookId,event_key:id(),delivery_key:deliveryKey,destination:"sdk",envelope:JSON.stringify({version:1,kind:"synthetic"}),state:"dead_letter",attempts:4});
  const rv={commandId:id(),reason,deliveryKey};
  const rs=await Promise.all([write(embedded,"hooks/replay",rv,csrf),write(second,"hooks/replay",rv,csrf)]);
  expect(rs.some(r=>r.status===200)).toBe(true);
  expect(rs.every(r=>[200,409].includes(r.status))).toBe(true);
  expect((await h.client.query(`select state,attempts,generation::int from ${schema}.hook_deliveries where id=$1`,[hookId])).rows[0]).toMatchObject({state:"pending",attempts:0,generation:1});
  // A later independent dead letter is not authorization to requeue an already completed command.
  await h.client.query(`update ${schema}.hook_deliveries set state='dead_letter' where id=$1`,[hookId]);
  expect((await write(embedded,"hooks/replay",rv,csrf)).status).toBe(200);
  expect((await h.client.query(`select state,generation::int from ${schema}.hook_deliveries where id=$1`,[hookId])).rows[0]).toMatchObject({state:"dead_letter",generation:1});
  const list=await embedded.adminHandler()(new Request(route("entitlements?customerId="+trialCustomerId)));
  expect(list.status).toBe(200);expect(await list.json()).toMatchObject({spendableCredits:"17",features:["read"]});
});
test("F20 synthetic independently verified same-merchant rotation, overlap, compromise and historic payment lookup; runtime cannot change credentials",async()=>{
  authority="owner";const csrf=await proof();
  const binding:MerchantBinding={...scope(),accountId,provider:"stripe",merchantRef};
  const e=(version:number,status:"verified"|"revoked"="verified",b=binding):CredentialEvidence=>({binding:b,purpose:"api",version,source:"environment",status});
  const asPublic=(x:CredentialEvidence):AdminCredentialEvidence=>({...x.binding,purpose:"api",version:x.version,source:x.source,status:x.status});
  await tx(t=>stageEnvironmentCredential(t,binding,"api",{evidence:e(1),action:"stage",auditRef:id()}),vaultDb);
  await tx(t=>activateCredential(t,binding,"api",{evidence:e(1),action:"activate",auditRef:id()}),vaultDb);
  evidence=[asPublic(e(1))];
  const read=(version:number,otherAccount=accountId)=>write(embedded,"credentials/validate",{commandId:id(),reason:"operator_review",accountId:otherAccount,
    purpose:"api",version,customerId,paymentId},csrf);
  const first=await read(1);expect(first.status).toBe(200);expect(await first.json()).toMatchObject({accountId,version:1,hint:"••••",status:"eligible"});
  await tx(t=>stageEnvironmentCredential(t,binding,"api",{evidence:e(2),action:"stage",auditRef:id()}),vaultDb);
  await tx(t=>activateCredential(t,binding,"api",{evidence:e(2),action:"activate",auditRef:id()},new Date(Date.now()+3600000)),vaultDb);
  evidence=[asPublic(e(1)),asPublic(e(2))];
  expect((await read(1)).status).toBe(200);expect((await read(2)).status).toBe(200);
  const other:MerchantBinding={...binding,accountId:id(),merchantRef:"acct_new_"+id()};
  await tx(t=>registerMerchant(t,other,e(1,"verified",other)),vaultDb);
  await tx(t=>stageEnvironmentCredential(t,other,"api",{evidence:e(1,"verified",other),action:"stage",auditRef:id()}),vaultDb);
  await tx(t=>activateCredential(t,other,"api",{evidence:e(1,"verified",other),action:"activate",auditRef:id()}),vaultDb);
  evidence=[asPublic(e(1,"verified",other))];
  expect((await read(1)).status).toBe(503);expect((await read(1,other.accountId)).status).toBe(403);
  await tx(t=>revokeCredential(t,binding,"api",{evidence:e(1,"revoked"),action:"revoke",auditRef:id()}),vaultDb);
  evidence=[asPublic(e(1)),asPublic(e(2))]; // Stale independent approval cannot override locally committed revocation.
  expect((await read(1)).status).toBe(503);expect((await read(2)).status).toBe(200);
  await tx(t=>stageEnvironmentCredential(t,binding,"api",{evidence:e(3),action:"stage",auditRef:id()}),vaultDb);
  await tx(t=>activateCredential(t,binding,"api",{evidence:e(3),action:"activate",auditRef:id()}),vaultDb);
  evidence=[asPublic(e(2)),asPublic(e(3))];
  expect((await read(2)).status).toBe(503);expect((await read(3)).status).toBe(200);
  for(const action of ["replace","rotate","revoke"]){
    expect((await write(embedded,"credentials/"+action,{commandId:id(),reason:"rotation",accountId,purpose:"api",version:3},csrf)).status).toBe(503);
  }
  await expect(pool.query(`update ${schema}.credential_versions set revoked_at=clock_timestamp() where account_id=$1`,[accountId])).rejects.toMatchObject({code:"42501"});
  await expect(pool.query(`select * from ${schema}.encrypted_secrets`)).rejects.toMatchObject({code:"42501"});
  const resp=await embedded.adminHandler()(new Request(route("credentials?accountId="+accountId)));
  expect(resp.status).toBe(200);const content=await resp.text();expect(content).not.toContain(merchantRef);expect(content).not.toContain(marker);
  expect(content).toContain("••••");
});
test("scope readiness, masked privacy, owner unavailable operations, and stale host principal fail closed",async()=>{
  const {c:customerId,pay:paymentId,account:accountId,merchant:merchantRef}=await financialFixture();
  // Populate the masked reads independently of the trial and rotation tests.
  const plan=await tx(t=>persistPlanRevision(t,{...scope(),accountId,providerPlanId:"plan_"+id(),planKey:"admin-privacy",revision:1,
    amountMinor:100n,currency:"USD",interval:"month",productRevision:"v1",features:["read"]}));
  const subscriptionId=await tx(t=>startTrial(t,{owner:{...scope(),customerId},commandKey:id(),correlationId:id(),accountId,
    planKey:plan.planKey,planRevisionId:plan.id,kind:"cardless",duration:{days:1}}));
  const binding:MerchantBinding={...scope(),accountId,provider:"stripe",merchantRef};
  const credential:CredentialEvidence={binding,purpose:"api",version:1,source:"environment",status:"verified"};
  await tx(t=>stageEnvironmentCredential(t,binding,"api",{evidence:credential,action:"stage",auditRef:id()}),vaultDb);
  await tx(t=>activateCredential(t,binding,"api",{evidence:credential,action:"activate",auditRef:id()}),vaultDb);
  const eventId=id();
  await insertRow("payment_events",{id:eventId,customer_id:customerId,account_id:accountId,payment_id:paymentId,fact_key:id(),
    kind:marker,source:"lookup",correlation_id:id(),observed_at:new Date(),facts:JSON.stringify({private:marker})});
  authority="owner";const csrf=await proof();
  const reservation=await write(embedded,"refunds",{commandId:id(),reason,customerId,paymentId,amountMinor:"35"},csrf);
  expect(reservation.status).toBe(200);
  const refund=await reservation.json();
  expect(refund).toMatchObject({id:expect.any(String),paymentId,amountMinor:"35",status:"pending"});
  for(const [path,data] of [
    ["refunds/retry-bank",{customerId,paymentId,refundId:refund.id}],
    ["exports",{customerId,requestId:id()}],
  ] as const)expect((await write(embedded,path,{commandId:id(),reason:"operator_review",...data},csrf)).status).toBe(503);
  expect((await h.client.query(`select id,status from ${schema}.refunds where project_id=$1 and environment=$2 and payment_id=$3`,[projectId,env,paymentId])).rows).toEqual([{id:refund.id,status:"pending"}]);
  authority={authorized:true,actorId:"owner",role:"owner",reauthenticatedAt:Date.now()-301000} satisfies AdminAuthority;
  expect((await write(embedded,"credits/adjust",{commandId:id(),reason:"correction",customerId,direction:"up",units:"1"},csrf)).status).toBe(403);
  authority=true;
  for(const r of ["timeline?kind=payment&customerId="+customerId+"&resourceId="+paymentId,"payments","customers","subscriptions","backlog","health","credentials"]){
    const x=await embedded.adminHandler()(new Request(route(r)));expect(x.status).toBe(200);
    const content=await x.text();expect(content).not.toContain(marker);expect(content).not.toContain(merchantRef);
    const result=JSON.parse(content);
    if(r.startsWith("timeline"))expect(result.items).toEqual(expect.arrayContaining([expect.objectContaining({id:eventId,kind:"other"})]));
    if(r==="subscriptions")expect(result.items).toEqual(expect.arrayContaining([expect.objectContaining({id:subscriptionId})]));
    if(r==="credentials")expect(result.items).toEqual(expect.arrayContaining([expect.objectContaining({accountId,version:1,hint:"••••"})]));
  }
  await h.client.query(`update ${schema}.privacy_scopes set ready=false where project_id=$1 and environment='test'`,[projectId]);
  try{expect((await embedded.adminHandler()(new Request(route("customers")))).status).toBe(409);}
  finally{await h.client.query(`update ${schema}.privacy_scopes set ready=true where project_id=$1 and environment='test'`,[projectId]);}
});
test("standalone account/global budget, compromise revokes all sessions, audited actor is actual session",async()=>{
  const p=standalone(replacement,2),a=await login(p,replacement),b=await login(p,replacement);
  const revoke=await p.adminHandler()(postReq("sessions/revoke",{commandId:id(),reason:"compromise"},a.csrf,a.cookie,secureOrigin));
  expect(revoke.status).toBe(200);
  expect((await p.adminHandler()(new Request(route("session",secureOrigin),{headers:{cookie:b.cookie}}))).status).toBe(403);
  const audit=(await h.client.query(`select actor_ref,reason_code,outcome from ${schema}.audit_logs where action='admin.revokeSessions' order by created_at desc limit 1`)).rows[0];
  expect(audit.actor_ref).toMatch(/^session:/);expect(audit.reason_code).toBe("compromise");
  await h.client.query(`update ${schema}.login_attempts set created_at=clock_timestamp()-interval '16 minutes'`);
  // Distinct keyed IPs cannot evade the single-account budget.
  const statuses=await Promise.all(Array.from({length:22},async(_,i)=>{
    const q=standalone(replacement,2,i%2?pool:pool2,"192.0.2."+(i+1));
    const challenge=await q.adminHandler()(new Request(route("login",secureOrigin)));
    expect(challenge.status).toBe(200);
    const proof=(await challenge.json()).csrf;
    return (await q.adminHandler()(postReq("login",{secret:"wrong-synthetic"},proof,undefined,secureOrigin))).status;
  }));
  expect(statuses.filter(x=>x===403)).toHaveLength(20);expect(statuses.filter(x=>x===429)).toHaveLength(2);
  // Database-wide budget counts all account attempts before secret comparison.
  await h.client.query(`update ${schema}.login_attempts set created_at=clock_timestamp()-interval '16 minutes'`);
  for(let i=0;i<60;i++)await insert(h.client,schema,"login_attempts",{id:id(),project_id:projectId,environment:"live",ip_hash:Buffer.alloc(32,i),action:"admin.login.attempt"});
  const g=await p.adminHandler()(new Request(route("login",secureOrigin)));expect(g.status).toBe(200);
  expect((await p.adminHandler()(postReq("login",{secret:replacement},(await g.json()).csrf,undefined,secureOrigin))).status).toBe(429);
});
test("owner local reviewed case disposition uses only existing protected destination; no payment effect, no provider dispute override",async()=>{
  authority="owner";const csrf=await proof(),f=await financialFixture(),caseId=id();
  await insertRow("adjustment_cases",{id:caseId,customer_id:f.c,account_id:f.account,payment_id:f.pay,case_ref:id(),kind:"surplus_payment",
    amount_minor:"100",currency:"USD",state:"open",assigned_to:"review",deadline:new Date(Date.now()+3600000)});
  const v={commandId:id(),reason:"operator_review",customerId:f.c,paymentId:f.pay,caseId,revision:"1",disposition:"accepted_no_fulfillment",evidenceRef:id()};
  expect((await write(embedded,"cases/resolve",v,csrf)).status).toBe(503);
  const event=id(),correlation=id();
  await insertRow("payment_events",{id:event,customer_id:f.c,account_id:f.account,payment_id:f.pay,case_id:caseId,fact_key:id(),
    kind:"case_transition",source:"lookup",correlation_id:correlation,observed_at:new Date(),facts:"{}"});
  await insertRow("hook_deliveries",{id:id(),event_key:"case-transition:"+correlation,destination:"synthetic-existing-case-destination",delivery_key:id(),state:"delivered",envelope:"{}"});
  const r=await write(embedded,"cases/resolve",v,csrf);expect(r.status).toBe(200);
  expect(await r.json()).toMatchObject({id:caseId,status:"completed"});
  expect((await write(second,"cases/resolve",v,csrf)).status).toBe(200);
  const row=(await h.client.query(`select state,resolution from ${schema}.adjustment_cases where id=$1`,[caseId])).rows[0];
  expect(row).toMatchObject({state:"resolved",resolution:"accepted_no_fulfillment"});
  expect((await h.client.query(`select count(*)::int n from ${schema}.payment_events where case_id=$1 and kind='case_resolution'`,[caseId])).rows[0].n).toBe(1);
  expect((await h.client.query(`select count(*)::int n from ${schema}.purchase_receipts where payment_id=$1`,[f.pay])).rows[0].n).toBe(0);
  expect((await h.client.query(`select count(*)::int n from ${schema}.refunds where payment_id=$1`,[f.pay])).rows[0].n).toBe(0);
  expect((await write(embedded,"cases/resolve",{...v,disposition:"reviewed_no_change"},csrf)).status).toBe(409);
  const dispute=id();
  await insertRow("adjustment_cases",{id:dispute,customer_id:f.c,account_id:f.account,payment_id:f.pay,case_ref:id(),kind:"dispute",amount_minor:"10",
    currency:"USD",state:"open",assigned_to:"review",deadline:new Date(Date.now()+3600000)});
  expect((await write(embedded,"cases/resolve",{...v,commandId:id(),caseId:dispute},csrf)).status).toBe(503);
});
test("installed cleanup respects short network retention and cleans expired/revoked sessions under cleanup role",async()=>{
  const recent=id(),held=id(),old=id();
  const sessions=standaloneSessions(scope(),epoch.installationId,epoch.readinessNonce,secret,Buffer.from(secret,"base64url"),1,secureOrigin);
  const {expired,revoked,activeSession}=await tx(async t=>{
    expect(await sessions.current(t)).toBe(true);
    const now=await t.readClockTimestamp();
    const expired=await sessions.issue(t,new Date(now.getTime()-9*3600000),new Date(now.getTime()-3600000));
    const revoked=await sessions.issue(t,new Date(now.getTime()-60000),new Date(now.getTime()+3600000));
    const activeSession=await sessions.issue(t,now,new Date(now.getTime()+8*3600000));
    await sessions.revoke(t,revoked.id,now);
    return {expired:expired.id,revoked:revoked.id,activeSession:activeSession.id};
  });
  const sessionRows=async()=> (await h.client.query(`select id,revoked_at is not null as revoked,expires_at<=clock_timestamp() as expired from ${schema}.admin_sessions where project_id=$1 and environment=$2 and id=any($3::uuid[]) order by id`,[projectId,env,[expired,revoked,activeSession]])).rows;
  expect(await sessionRows()).toEqual(expect.arrayContaining([
    {id:expired,revoked:false,expired:true},{id:revoked,revoked:true,expired:false},{id:activeSession,revoked:false,expired:false},
  ]));
  await h.client.query(`insert into ${schema}.login_attempts(id,project_id,environment,action,ip_hash,created_at) values
    ($1,$4,'test','admin.login.attempt',decode('aa','hex'),clock_timestamp()),
    ($2,$4,'test','admin.login.attempt',decode('bb','hex'),clock_timestamp()-interval '2 days'),
    ($3,$4,'test','admin.login.attempt',decode('cc','hex'),clock_timestamp()-interval '2 days')`,[recent,held,old,projectId]);
  await insertRow("privacy_holds",{id:id(),record_kind:"network",record_id:held,owner_id:id(),reason_ref:id(),review_at:new Date(Date.now()+86400000)});
  const lease=await acquireLease(db,scope(),"repair:sweep");expect(lease).not.toBeNull();
  const c=await h.connect();
  try{
    await c.query("SET ROLE "+roles.cleanup);
    expect((await c.query("select current_user as role")).rows[0].role).toBe(roles.cleanup);
    for(let i=0;i<25;i++){
      const r=await c.query(`select ${schema}.privacy_cleanup_one($1,'test',$2,$3,$4,$5,$6) result`,[projectId,epoch.installationId,lease!.id,lease!.owner,lease!.generation,epoch.readinessNonce]);
      if(r.rows[0].result==="empty")break;
    }
    const remain=(await h.client.query(`select id from ${schema}.login_attempts where id=any($1::uuid[])`,[[recent,held,old]])).rows.map(r=>r.id);
    expect(remain).toEqual(expect.arrayContaining([recent,held]));expect(remain).not.toContain(old);
    expect(await sessionRows()).toEqual([{id:activeSession,revoked:false,expired:false}]);
    expect(await releaseLease(db,lease!)).toBe(true);
  }finally{await h.close(c);}
});
test("both standalone and actual embedded mounted writes share authorization and ledger replay",async()=>{
  // Database time and a real cookie session in this isolated fixture.
  const p=standalone(replacement,2),q=standalone(replacement,2,pool2),a=await login(p,replacement);
  const v={commandId:id(),reason:"correction",customerId:otherId,direction:"up",units:"5"};
  const r=await p.nextHandler().POST(postReq("credits/adjust",v,a.csrf,a.cookie,secureOrigin));expect(r.status).toBe(200);
  const replay=await q.adminHandler()(postReq("credits/adjust",v,a.csrf,a.cookie,secureOrigin));expect(replay.status).toBe(200);
  expect(await r.json()).toEqual(await replay.json());
  const row=(await h.client.query(`select actor_ref from ${schema}.audit_logs where action='admin.adjustCredits' and command_ref=$1 order by created_at`,[v.commandId])).rows;
  expect(row).toHaveLength(2);expect(row[0].actor_ref).toMatch(/^session:/);
  authority="owner";active=embedded;
  const csrf=await proof(),v2={...v,commandId:id(),units:"7"};
  const node=await fetch(route("credits/adjust"),{method:"POST",headers:{"content-type":"application/json",origin,"sec-fetch-site":"same-origin",
    "x-rqxp-admin":"1","x-rqxp-csrf":csrf},body:JSON.stringify(v2)});
  expect(node.status).toBe(200);
  const require=createRequire(import.meta.url);
  const {Hono}=require("../../../../../apps/standalone/node_modules/hono") as {Hono:new()=>import("../../../src/types").HonoMount&
    {route(path:string,app:unknown):unknown;request(input:Request):Promise<Response>}};
  const app=new Hono();app.route("/api/pay",embedded.honoHandler(new Hono()));
  const hono=await app.request(postReq("credits/adjust",v2,csrf));expect(hono.status).toBe(200);
  expect(await node.json()).toEqual(await hono.json());
  expect((await (await embedded.adminHandler()(new Request(route("balances?customerId="+otherId)))).json()).available).toBe("12");
});
test("ambiguous hook completion cannot requeue again; authorized restart observes exact domain audit",async()=>{
  authority="operator";const csrf=await proof(),deliveryKey=id(),hookId=id(),commandId=id();
  await insertRow("hook_deliveries",{id:hookId,event_key:id(),delivery_key:deliveryKey,destination:"sdk",envelope:"{}",state:"dead_letter",attempts:4});
  const v={commandId,reason,deliveryKey};failBridgeFinish=true;bridgeAuths=0;
  try{expect((await write(embedded,"hooks/replay",v,csrf)).status).toBe(403);}
  finally{failBridgeFinish=false;}
  expect((await h.client.query(`select state,generation::int from ${schema}.hook_deliveries where id=$1`,[hookId])).rows[0]).toMatchObject({state:"pending",generation:1});
  const cmd=(await h.client.query(`select id,state from ${schema}.idempotency_keys where operation_kind='admin.replayHook' and business_key=$1`,[commandId])).rows[0];
  expect(cmd.state).toBe("pending");
  await h.client.query(`update ${schema}.idempotency_keys set lease_until=clock_timestamp()-interval '1 second' where id=$1`,[cmd.id]);
  await h.client.query(`update ${schema}.hook_deliveries set state='dead_letter' where id=$1`,[hookId]);
  const recovered=await write(second,"hooks/replay",v,csrf);expect(recovered.status).toBe(200);
  expect(await recovered.json()).toMatchObject({id:deliveryKey,status:"completed"});
  expect((await h.client.query(`select state,generation::int from ${schema}.hook_deliveries where id=$1`,[hookId])).rows[0]).toMatchObject({state:"dead_letter",generation:1});
  expect((await h.client.query(`select count(*)::int n from ${schema}.audit_logs where correlation_id=$1 and action='hook.replay'`,[cmd.id])).rows[0].n).toBe(1);
});
test("reauthentication expiry while waiting on a real payment lock rolls back all reservation evidence",async()=>{
  const f=await financialFixture();
  const deadline=Date.now()+1200;
  authority={authorized:true,actorId:"owner",role:"owner",reauthenticatedAt:deadline-300000} satisfies AdminAuthority;
  const csrf=await proof(),v={commandId:id(),reason,customerId:f.c,paymentId:f.pay,amountMinor:"20"};
  const lock=await pool.connect();let result:Promise<Response>|undefined;
  try{
    await lock.query("BEGIN");await lock.query(`select id from ${schema}.payments where id=$1 for update`,[f.pay]);
    const pid=(await lock.query("select pg_backend_pid() pid")).rows[0].pid;
    result=write(embedded,"refunds",v,csrf);
    const limit=Date.now()+10000;
    while(Date.now()<limit){
      if(Number((await h.client.query("select count(*) from pg_stat_activity where $1=any(pg_blocking_pids(pid))",[pid])).rows[0].count)>0)break;
      await new Promise<void>(r=>setImmediate(r));
    }
    expect(Number((await h.client.query("select count(*) from pg_stat_activity where $1=any(pg_blocking_pids(pid))",[pid])).rows[0].count)).toBeGreaterThan(0);
    // Wait on the actual database time boundary, not a mock or fixed delay.
    while((await h.client.query("select clock_timestamp() as now")).rows[0].now.getTime()<deadline)await new Promise<void>(r=>setImmediate(r));
  }finally{await lock.query("ROLLBACK");lock.release();}
  expect((await result!).status).toBe(403);
  expect((await h.client.query(`select count(*)::int n from ${schema}.refunds where payment_id=$1`,[f.pay])).rows[0].n).toBe(0);
  expect((await h.client.query(`select count(*)::int n from ${schema}.idempotency_keys where operation_kind='admin.refund' and business_key=$1`,[v.commandId])).rows[0].n).toBe(0);
});
test("T29 malformed secret, bank and personal input never enters admin audit, command cache, delivery or session rows",async()=>{
  authority="owner";const csrf=await proof();
  const canary="SECRET_BANK_PERSONAL_CANARY_"+id();
  const v={commandId:id(),reason:"correction",customerId,direction:"up",units:"1",bankDetails:canary};
  const r=await write(embedded,"credits/adjust",v,csrf);expect(r.status).toBe(400);expect(await r.text()).not.toContain(canary);
  for(const table of ["audit_logs","idempotency_keys","hook_deliveries","webhook_events","admin_sessions","login_attempts"]){
    const q=await h.client.query(`select count(*)::int n from ${schema}.${table} t where row_to_json(t)::text like $1`,["%"+canary+"%"]);
    expect(q.rows[0].n).toBe(0);
  }
});
test("case command recovery never attributes a competing actor's disposition to this admission",async()=>{
  authority="owner";const csrf=await proof(),f=await financialFixture(),caseId=id(),correlation=id();
  await insertRow("adjustment_cases",{id:caseId,customer_id:f.c,account_id:f.account,payment_id:f.pay,case_ref:id(),kind:"surplus_payment",
    amount_minor:"100",currency:"USD",state:"open",assigned_to:"review",deadline:new Date(Date.now()+3600000)});
  await insertRow("payment_events",{id:id(),customer_id:f.c,account_id:f.account,payment_id:f.pay,case_id:caseId,fact_key:id(),
    kind:"case_transition",source:"lookup",correlation_id:correlation,observed_at:new Date(),facts:"{}"});
  await insertRow("hook_deliveries",{id:id(),event_key:"case-transition:"+correlation,destination:"synthetic-existing-case-destination",delivery_key:id(),state:"delivered",envelope:"{}"});
  const evidenceRef=id(),revision="1",disposition="accepted_no_fulfillment",reason="operator_review";
  // Already committed under a different verified operator; the new command
  // cannot infer its own success merely from this matching case state.
  await createCaseService(db,async()=>true).resolve({...scope(),customerId:f.c,paymentId:f.pay},caseId,
    {revision,disposition,reason,evidenceRef,actorRef:"independent-staff",destination:"synthetic-existing-case-destination"});
  const v={commandId:id(),reason,customerId:f.c,paymentId:f.pay,caseId,revision,disposition,evidenceRef};
  expect((await write(embedded,"cases/resolve",v,csrf)).status).toBe(409);
  expect((await write(second,"cases/resolve",v,csrf)).status).toBe(409);
  expect((await h.client.query(`select state from ${schema}.idempotency_keys where operation_kind='admin.resolveCase' and business_key=$1`,[v.commandId])).rows[0].state).toBe("pending");
  expect((await h.client.query(`select count(*)::int n from ${schema}.payment_events where case_id=$1 and kind='case_resolution'`,[caseId])).rows[0].n).toBe(1);
});
