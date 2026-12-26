import { afterAll,beforeAll,expect,test,vi } from "vitest";
import { Pool } from "pg";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createPay } from "../../../src";
import type { Pay,PayConfig } from "../../../src/types";
import { parseConfig } from "../../../src/foundation/config";
import { RooqxError } from "../../../src/foundation/errors";
import { createDatabaseClientFromConfig } from "../../../src/infra/database/client";
import type { DatabaseSchema } from "../../../src/infra/database/schema";
import { generateUuidV7 as id } from "../../../src/infra/database/uuid";
import { resolveCustomer } from "../../../src/domain/customers";
import type { ProviderAdapter } from "../../../src/infra/providers/contract";
import { slice2Runtime } from "../../../src/interfaces/http/webhooks/runtime";
import { acquireLease,releaseLease,resourceKey,type RepairDb } from "../../../src/orchestration/reconciliation/leases";
import { startPostgres,type PostgresHarness } from "../postgres";
import { provision,installConversionSchema,roles } from "../owner-integration-fixtures";
import { capacityPurchase,committed } from "../capacity-purchase-fixture";

const schema="sdk_recovery",journalSchema="sdk_journal",installationId="sdk-install",nonce=id();
let h:PostgresHarness,db:RepairDb,worker:RepairDb,operator:RepairDb,journal:RepairDb,pay:Pay,config:PayConfig;
let runtime:ReturnType<typeof slice2Runtime>,projectId:string,customerId:string;
const pools:Pool[]=[];
const targets=new Map<string,Awaited<ReturnType<typeof capacityPurchase>>>();
const reads:string[]=[];
const deliveries=new Set<string>();
const cronSecret=randomBytes(40).toString("hex"),scheduledSecret=randomBytes(40).toString("hex");
let cancelTarget:string|undefined,entered:()=>void=()=>{};
let serviceCalls=0,abortObserved=false;
const scope=()=>({projectId,environment:"test" as const});
beforeAll(async()=>{
  h=await startPostgres();await provision(h);await installConversionSchema(h,schema);
  projectId=(await h.client.query(`SELECT id FROM ${schema}.projects`)).rows[0].id;
  await h.client.query(`INSERT INTO ${schema}.privacy_scopes(project_id,environment,installation_id,readiness_nonce,ready) VALUES($1,'test',$2,$3,true)`,[projectId,installationId,nonce]);
  await h.client.query("CREATE DATABASE sdk_journal");
  const journalUrl=new URL(h.databaseUrl);journalUrl.pathname="/sdk_journal";
  const owner=new Pool({connectionString:journalUrl.toString()});
  try {
    await owner.query(`CREATE SCHEMA ${journalSchema}; SET search_path TO ${journalSchema}`);
    await owner.query(readFileSync(new URL("../../../src/infra/database/migrations/privacy-journal.sql",import.meta.url),"utf8"));
    await owner.query("INSERT INTO privacy_journal_scopes VALUES($1,$2,'test')",[installationId,projectId]);
    await owner.query(`CREATE ROLE sdk_journal_writer NOLOGIN; GRANT USAGE ON SCHEMA ${journalSchema} TO sdk_journal_writer;
      GRANT SELECT ON privacy_journal_scopes TO sdk_journal_writer; GRANT SELECT,INSERT ON privacy_suppressions TO sdk_journal_writer;`);
  } finally {await owner.end();}
  await h.client.query(`CREATE ROLE sdk_operator NOLOGIN; GRANT USAGE ON SCHEMA ${schema} TO sdk_operator;
    GRANT SELECT,UPDATE(mutex,ready,readiness_nonce) ON ${schema}.privacy_scopes TO sdk_operator;`);
  function client(s:string,role:string,url=h.databaseUrl) {
    const pool=new Pool({connectionString:url,options:`-c role=${role}`,max:8});pools.push(pool);
    return createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:pool,schema:s}));
  }
  db=client(schema,roles.runtime);worker=client(schema,roles.cleanup);operator=client(schema,"sdk_operator");journal=client(journalSchema,"sdk_journal_writer",journalUrl.toString());
  const identity={externalId:"scheduler-owner"};
  customerId=(await committed(db,t=>resolveCustomer(t,scope(),identity,{scope:scope(),identity}))).customerId;
  runtime=slice2Runtime(db,scope(),{
    policy:{destination:"synthetic",assignee:"review"},paused:()=>false,
    privacy:{installationId,worker,operator,journal,verify:async()=>{throw Error("no rights approval");},deliver:async()=>{throw Error("no rights delivery");}},
    resolvePayment:async(terms,budget)=>{
      const target=targets.get(terms.target.attemptId);
      if(!target) throw new RooqxError("UNSUPPORTED_CAPABILITY");
      expect(terms.binding).toEqual(target.fact.binding);
      expect(budget.deadline-Date.now()).toBeGreaterThan(0);
      expect(budget.deadline-Date.now()).toBeLessThanOrEqual(16000);
      const providerScope={provider:"stripe",merchantRef:target.fact.binding.merchantRef,environment:"test",apiVersion:"2025-03-31.basil"} as const;
      const verifyPayment:ProviderAdapter["verifyPayment"]=async()=>{
        reads.push(terms.target.attemptId);
        if(cancelTarget===terms.target.attemptId) {
          entered();
          await new Promise<void>(resolve=>{
            if(budget.signal.aborted) resolve();
            else budget.signal.addEventListener("abort",()=>resolve(),{once:true});
          });
          abortObserved=true;throw new RooqxError("OUTCOME_UNKNOWN");
        }
        const at=Date.now(),captureId=target.fact.captureId;
        return {observations:[{...providerScope,reference:target.dispatch.reference,resource:"payment",source:"api_read",
          schemaVersion:1,observedAt:at,effectiveAt:at,ids:{charge:captureId,payment:captureId,intent:terms.remoteIntentId!},
          outcome:"verified_success",reason:"confirmed",nextAction:"none",amount:{kind:"canonical_money",amountMinor:100n,currency:"USD"}}]};
      };
      return {scope:providerScope,verifyPayment,region:"US",method:"card"};
    },
    destinations:new Map([["synthetic",async envelope=>{deliveries.add(envelope.deliveryKey);}]]),
  });
  await runtime.privacy!.activate(nonce);
  vi.stubEnv("RQXP_CRON_SECRET",cronSecret);vi.stubEnv("CRON_SECRET",scheduledSecret);
  config={...scope(),deployment:"local",schema,database:pools[0]!,authorize:()=>null,privacy:{installationId,readinessNonce:nonce},
    cron:{enabled:true},vercelCron:{enabled:true},
    recovery:{...scope(),installationId,readinessNonce:nonce,reconcile:signal=>{serviceCalls++;return runtime.reconcile(signal);}}};
  pay=createPay(config);
});
afterAll(async()=>{
  vi.unstubAllEnvs();await pay?.close();await runtime?.close();
  await Promise.allSettled([db?.close(),worker?.close(),operator?.close(),journal?.close()]);
  await Promise.allSettled(pools.map(p=>p.end()));await h?.stop();
});
async function due() {
  const target=await capacityPurchase(h,schema,db,scope(),customerId);
  const attemptId=target.dispatch.claim.attemptId;targets.set(attemptId,target);
  await h.client.query(`UPDATE ${schema}.provider_transactions SET next_reconcile_at=clock_timestamp()-interval '1 second',remote_intent_id=$2 WHERE id=$1`,[attemptId,"pi_"+attemptId]);
  await h.client.query(`UPDATE ${schema}.payments SET next_reconcile_at=clock_timestamp()-interval '1 second' WHERE attempt_id=$1`,[attemptId]);
  return target;
}
const post=(secret:string,signal?:AbortSignal)=>pay.nextHandler().POST(new Request("https://shop.example/api/pay/cron/reconcile",{method:"POST",headers:{Authorization:"Bearer "+secret},...(signal?{signal}:{})}));
const get=(secret:string)=>pay.scheduledHandler()(new Request("https://shop.example/api/pay/scheduled/reconcile",{headers:{Authorization:"Bearer "+secret}}));
async function receipts(attemptId:string) {
  return (await h.client.query(`SELECT count(*)::int n FROM ${schema}.purchase_receipts r JOIN ${schema}.payments p ON p.id=r.payment_id WHERE p.attempt_id=$1`,[attemptId])).rows[0].n;
}
test("public POST and scheduled GET run the installed service, isolate secrets, honor cooldown, and recover real due payments once",async()=>{
  const first=await due(),firstId=first.dispatch.claim.attemptId;
  const initialCalls=serviceCalls;
  for(const res of [await post("wrong"),await get("wrong"),await post(scheduledSecret),await get(cronSecret)]) expect(res.status).toBe(401);
  expect(serviceCalls).toBe(initialCalls);expect(reads).toHaveLength(0);expect(await receipts(firstId)).toBe(0);
  const lease=await acquireLease(db,scope(),resourceKey(first.fact.binding.accountId,"account",""));
  expect(lease).not.toBeNull();expect(await releaseLease(db,lease!,undefined,60000)).toBe(true);
  const blocked=await post(cronSecret);expect(blocked.status).toBe(200);expect(reads).not.toContain(firstId);
  expect(await receipts(firstId)).toBe(0);
  // Advance only this disposable fixture's cooldown; runtime owns all admissions.
  await h.client.query(`UPDATE ${schema}.job_leases SET lease_until=clock_timestamp()-interval '1 second',started_at=clock_timestamp()-interval '2 seconds' WHERE id=$1`,[lease!.id]);
  await h.client.query(`UPDATE ${schema}.provider_transactions SET next_reconcile_at=clock_timestamp()-interval '1 second' WHERE id=$1`,[firstId]);
  const recovered=await post(cronSecret);expect(recovered.status).toBe(200);
  expect(await recovered.json()).toMatchObject({healed:expect.any(Number),processed:expect.any(Number),partialFailures:expect.any(Number)});
  expect(await receipts(firstId)).toBe(1);
  const second=await due(),secondId=second.dispatch.claim.attemptId;
  const scheduled=await get(scheduledSecret);expect(scheduled.status).toBe(200);expect(await receipts(secondId)).toBe(1);
  expect((await get(scheduledSecret)).status).toBe(200);
  expect(reads.filter(x=>x===firstId)).toHaveLength(1);expect(reads.filter(x=>x===secondId)).toHaveLength(1);
  expect(await receipts(firstId)).toBe(1);expect(await receipts(secondId)).toBe(1);
});
test("public scheduler rejects unbound or mismatched scope and cancelled requests; installed stale epoch is denied",async()=>{
  const {recovery,...unbound}=config;
  expect(()=>createPay(unbound)).toThrow(expect.objectContaining({code:"UNSUPPORTED_CAPABILITY"}));
  expect(()=>createPay({...config,recovery:{...recovery!,projectId:id()}})).toThrow(expect.objectContaining({code:"VALIDATION_ERROR"}));
  expect(()=>createPay({...config,recovery:{...recovery!,readinessNonce:id()}})).toThrow(expect.objectContaining({code:"VALIDATION_ERROR"}));
  const calls=serviceCalls;
  const aborted=new AbortController();aborted.abort();
  expect((await post(cronSecret,aborted.signal)).status).toBe(503);expect(serviceCalls).toBe(calls);
  const target=await due(),attemptId=target.dispatch.claim.attemptId;cancelTarget=attemptId;
  const wait=new Promise<void>(resolve=>{entered=resolve;});
  const controller=new AbortController(),pending=post(cronSecret,controller.signal);
  await Promise.race([wait,new Promise<never>((_,reject)=>{const timer=setTimeout(()=>reject(Error("provider read not admitted")),5000);timer.unref();})]);
  controller.abort();expect((await pending).status).toBe(503);
  expect(abortObserved).toBe(true);expect(await receipts(attemptId)).toBe(0);
  const next=await due(),nextId=next.dispatch.claim.attemptId;
  cancelTarget=nextId;abortObserved=false;
  const another=createPay(config);
  try {
    const waiting=new Promise<void>(resolve=>{entered=resolve;});
    const running=another.nextHandler().POST(new Request("https://shop.example/api/pay/cron/reconcile",{method:"POST",headers:{Authorization:"Bearer "+cronSecret}}));
    await Promise.race([waiting,new Promise<never>((_,reject)=>{const timer=setTimeout(()=>reject(Error("shutdown read not admitted")),5000);timer.unref();})]);
    await another.close();expect((await running).status).toBe(503);
    expect(abortObserved).toBe(true);expect(await receipts(nextId)).toBe(0);
  } finally {await another.close();}
  // Local installation activation failed even though the DB nonce still matches.
  // The existing service must reject, and the HTTP route must redact that error.
  await expect(runtime.privacy!.activate(id())).rejects.toBeDefined();
  const serviceFailure=await get(scheduledSecret);expect(serviceFailure.status).toBe(503);expect(await serviceFailure.text()).toBe("");
  const before=serviceCalls;
  await h.client.query(`UPDATE ${schema}.privacy_scopes SET readiness_nonce=$1 WHERE project_id=$2 AND environment='test'`,[id(),projectId]);
  expect((await get(scheduledSecret)).status).toBe(503);expect(serviceCalls).toBe(before);
});
