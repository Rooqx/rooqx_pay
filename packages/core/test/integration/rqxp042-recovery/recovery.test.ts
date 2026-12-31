import { test,expect } from "vitest";
import { randomBytes } from "node:crypto";
import { chmodSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { Pool } from "pg";
import { startPostgres } from "../postgres";
import { migrateInstallation } from "../../../src/interfaces/operations/installation";
import { generateUuidV7 as id } from "../../../src/infra/database/uuid";
import { parseConfig } from "../../../src/foundation/config";
import { createDatabaseClientFromConfig } from "../../../src/infra/database/client";
import type { DatabaseSchema } from "../../../src/infra/database/schema";
import { slice2Runtime } from "../../../src/interfaces/http/webhooks/runtime";
import { stripe,type StripeAuthorization } from "../../../src/infra/providers/stripe";
import type { Capability,ProviderRequest } from "../../../src/infra/providers/contract";
import { closeCheckout } from "../../../src/domain/checkout/orders";
import { committed } from "../../../src/orchestration/webhooks/inbox";
import { dispatchRefund } from "../../../src/domain/refunds";
import { createPay } from "../../../src";
import type { PayConfig,SyntheticCheckoutSend } from "../../../src/types";
import { Authority,version } from "./authority";
import { openShop,MerchantApproval, type PublicOrder, type Hook } from "../../../../../apps/playground/test/recovery-a/shop.mjs";

const schema="recovery_a",journalSchema="privacy_journal";
const roles={owner:"rqxp_owner",runtime:"rqxp_runtime",credentialWorker:"rqxp_credentials",reporting:"rqxp_reporting",cleanup:"rqxp_cleanup",reportingEnvironment:"test" as const};
const secret=()=>randomBytes(32).toString("hex");
const sleep=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
const scrub=(id:string)=>id.slice(-8);
function sqliteCount(file:string,sql:string){const db=new DatabaseSync(file,{readOnly:true});try{return Number(db.prepare(sql).get()?.n);}finally{db.close();}}

test.each(["ordinary","lost","negative"] as const)("installed Option A: real checkout, signed recovery and financial boundaries (%s)",async mode=>{
  const lost=mode==="lost";
  // Each execution owns a fresh official postgres:16 container and all stores.
  const dir=mkdtempSync(join(tmpdir(),"rqxp042_recovery_"));chmodSync(dir,0o700);
  const h=await startPostgres().catch(e=>{rmSync(dir,{recursive:true,force:true});throw e;});
  const dbs:ReturnType<typeof createDatabaseClientFromConfig<DatabaseSchema>>[]=[];
  const ownedPools:Pool[]=[];
  let shop:Awaited<ReturnType<typeof openShop>>|undefined,ownerRuntime:ReturnType<typeof slice2Runtime>|undefined;
  const originalFetch=globalThis.fetch,oldCron=process.env.RQXP_CRON_SECRET,oldScheduled=process.env.CRON_SECRET;
  let providerCalls=0,reconcileCalls=0;let primaryError:unknown;
  try{
    const rootUrl=new URL(h.databaseUrl);
    expect(["127.0.0.1","localhost","[::1]"]).toContain(rootUrl.hostname);
    expect((await h.client.query("SHOW server_version_num")).rows[0]?.server_version_num).toMatch(/^16\d{4}$/);
    const databaseName=decodeURIComponent(rootUrl.pathname.slice(1));
    expect(databaseName).toMatch(/^[A-Za-z0-9_]+$/);
    const passwords=new Map<string,string>();
    const url=(role:string,database=databaseName)=>{const u=new URL(rootUrl);u.username=role;u.password=passwords.get(role)!;u.pathname="/"+database;return u.toString();};
    for(const role of [...Object.values(roles).slice(0,5),"rqxp_operator","rqxp_journal"]){
      const password=secret();passwords.set(role,password);
      await h.client.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    }
    await h.client.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT CREATE ON DATABASE "${databaseName}" TO ${roles.owner}`);
    console.log("fixture: isolated role setup complete");
    const result=await migrateInstallation({target:{databaseName,schema,roles},ownerConnectionUrl:url(roles.owner)});
    expect(result).toEqual({status:"applied",appliedCount:7,alreadyAppliedCount:0,cleanupFailed:false});
    console.log("fixture: public migration complete");
    const projectId=(await h.client.query(`SELECT id FROM ${schema}.projects`)).rows[0]!.id as string;
    const scope={projectId,environment:"test" as const},installationId="recovery-"+id(),nonce=id(),accountId=id(),merchantRef="acct_rqxp"+secret().slice(0,12),account={provider:"stripe" as const,accountId,merchantRef};
    const epoch={installationId,readinessNonce:nonce},providerScope={provider:"stripe" as const,merchantRef,environment:"test" as const,apiVersion:version};
    const signing=secret(),key="sk_test_"+secret(),cron=secret()+secret(),scheduled=secret()+secret();
    process.env.RQXP_CRON_SECRET=cron;process.env.CRON_SECRET=scheduled;
    await h.client.query(`INSERT INTO ${schema}.privacy_scopes(project_id,environment,installation_id,readiness_nonce,ready) VALUES($1,'test',$2,$3,true)`,[projectId,installationId,nonce]);
    await h.client.query(`INSERT INTO ${schema}.merchant_provider_accounts(id,project_id,environment,provider,merchant_ref,verified_at) VALUES($1,$2,'test','stripe',$3,clock_timestamp())`,[accountId,projectId,merchantRef]);
    await h.client.query(`INSERT INTO ${schema}.credential_versions(id,project_id,environment,account_id,purpose,version,source,activated_at) VALUES($1,$2,'test',$3,'api',1,'environment',clock_timestamp())`,[id(),projectId,accountId]);
    const customers=Array.from({length:6},()=>id());
    for(const customer of customers){
      await h.client.query(`INSERT INTO ${schema}.customers(id,project_id,environment,external_id) VALUES($1,$2,'test',$3)`,[customer,projectId,"synthetic_"+customer]);
      await h.client.query(`INSERT INTO ${schema}.customer_provider_links(id,project_id,environment,customer_id,account_id,remote_id) VALUES($1,$2,'test',$3,$4,$5)`,[id(),projectId,customer,accountId,"cus_"+customer.replaceAll("-","")]);
    }
    await h.client.query(`GRANT USAGE ON SCHEMA ${schema} TO rqxp_operator; GRANT SELECT,UPDATE(mutex,ready,readiness_nonce) ON ${schema}.privacy_scopes TO rqxp_operator`);
    await h.client.query("CREATE DATABASE rqxp_privacy_journal");
    const journalRoot=new URL(rootUrl);journalRoot.pathname="/rqxp_privacy_journal";
    const journalOwner=new Pool({connectionString:journalRoot.toString()});ownedPools.push(journalOwner);
    await journalOwner.query(`REVOKE CONNECT ON DATABASE rqxp_privacy_journal FROM PUBLIC; GRANT CONNECT ON DATABASE rqxp_privacy_journal TO rqxp_journal; CREATE SCHEMA ${journalSchema}; SET search_path TO ${journalSchema}`);
    await journalOwner.query(readFileSync(new URL("../../../src/infra/database/migrations/privacy-journal.sql",import.meta.url),"utf8"));
    await journalOwner.query("INSERT INTO privacy_journal_scopes VALUES($1,$2,'test')",[installationId,projectId]);
    await journalOwner.query(`GRANT USAGE ON SCHEMA ${journalSchema} TO rqxp_journal; GRANT SELECT ON privacy_journal_scopes TO rqxp_journal; GRANT SELECT,INSERT ON privacy_suppressions TO rqxp_journal`);
    console.log("fixture: journal and privacy role setup complete");
    // Explicit login identity, not SET ROLE on a superuser connection.
    const runtimePool=new Pool({connectionString:url(roles.runtime),max:4});ownedPools.push(runtimePool);
    const role=(await runtimePool.query(`SELECT current_user AS role,rolsuper,rolcreaterole,rolcreatedb,rolbypassrls,
      has_table_privilege(current_user,'${schema}.privacy_scopes','UPDATE') AS epoch_write,
      has_schema_privilege(current_user,'${schema}','CREATE') AS create_schema FROM pg_roles WHERE rolname=current_user`)).rows[0];
    expect(role).toMatchObject({role:roles.runtime,rolsuper:false,rolcreaterole:false,rolcreatedb:false,rolbypassrls:false,epoch_write:false,create_schema:false});
    for(const restricted of [roles.owner,roles.cleanup,roles.credentialWorker,"rqxp_operator","rqxp_journal"]){
      expect((await runtimePool.query("SELECT pg_has_role(current_user,$1,'MEMBER') AS member",[restricted])).rows[0]?.member).toBe(false);
    }
    expect((await runtimePool.query("SELECT has_database_privilege(current_user,'rqxp_privacy_journal','CONNECT') AS journal_access")).rows[0]?.journal_access).toBe(false);

    const make=(role:string,s=schema,database=databaseName)=>{
      const db=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:url(role,database),schema:s}));dbs.push(db);return db;
    };
    const db=make(roles.runtime),worker=make(roles.cleanup),operator=make("rqxp_operator"),journal=make("rqxp_journal",journalSchema,"rqxp_privacy_journal");
    let authority=new Authority(join(dir,"provider.sqlite"),projectId,accountId,merchantRef,key,signing);const approval=new MerchantApproval(join(dir,"approval.sqlite"));
    const guestsFile=join(dir,"guests.sqlite");
    {const j=new DatabaseSync(guestsFile);j.exec("CREATE TABLE guests(actor TEXT PRIMARY KEY,customer TEXT UNIQUE)");j.close();chmodSync(guestsFile,0o600);}
    const provisionGuest=async(actor:string)=>{
      const j=new DatabaseSync(guestsFile);try{
        j.exec("BEGIN IMMEDIATE");const existing=j.prepare("SELECT customer FROM guests WHERE actor=?").get(actor);
        const customer=existing?String(existing.customer):customers.find(c=>!j.prepare("SELECT 1 FROM guests WHERE customer=?").get(c));
        expect(customer).toBeDefined();if(!existing)j.prepare("INSERT INTO guests VALUES(?,?)").run(actor,customer!);j.exec("COMMIT");return customer!;
      }catch(e){if(j.isTransaction)j.exec("ROLLBACK");throw e;}finally{j.close();}
    };
    const eligible=async()=>{
      expect(await ownerRuntime?.privacy?.ready()).toBe(true);
      const q=await runtimePool.query(`SELECT v.id FROM ${schema}.credential_versions v JOIN ${schema}.merchant_provider_accounts a ON a.id=v.account_id
        WHERE v.project_id=$1 AND v.environment='test' AND a.project_id=$1 AND a.environment='test' AND a.id=$2 AND a.merchant_ref=$3 AND a.provider='stripe'
          AND a.verified_at IS NOT NULL AND a.disabled_at IS NULL AND v.purpose='api' AND v.version=1 AND v.source='environment'
          AND v.activated_at IS NOT NULL AND v.revoked_at IS NULL AND (v.valid_until IS NULL OR v.valid_until>clock_timestamp())`,[projectId,accountId,merchantRef]);
      expect(q.rows).toHaveLength(1);
    };
    const capability=(operation:Capability["operation"],endpoints:Capability["endpoints"]):Capability=>({operation,endpoints,region:"US",method:"card",currency:"USD",minMinor:1n,maxMinor:1000000n,apiVersion:version});
    const capabilities=[capability("verifyPayment",[{method:"GET",path:"/v1/checkout/sessions/:id"},{method:"GET",path:"/v1/payment_intents/:id"}]),capability("getRefund",[{method:"GET",path:"/v1/refunds/:id"}]),capability("createRefund",[{method:"POST",path:"/v1/refunds"}])];
    const adapter=(authorize:(r:ProviderRequest)=>StripeAuthorization|undefined,readOnly=true)=>stripe({scope:providerScope,capabilities:readOnly?capabilities.filter(c=>c.operation!=="createRefund"):capabilities,credential:{scope:providerScope,readSecret:()=>key},webhookVersion:version,readWebhookSecret:()=>signing,authorize});
    globalThis.fetch=async(input,init)=>{providerCalls++;return authority.fetch(input,init);}; // no DNS or network fallback
    const checkBinding=(b:{projectId:string;environment:string;accountId:string;merchantRef:string;provider:string})=>{
      expect(b).toEqual({...scope,...account});
    };
    // Only the identified refund-success notification loses its ACK. Abort the
    // admitted owner sweep after the real recipient commits, not before.
    let noticeFault:{refund:string;payment:string;delivery?:Hook;controller?:AbortController;early?:HookRow|undefined;completion?:Promise<unknown>;resumed:boolean}|undefined;
    const compose=()=>slice2Runtime(db,scope,{
      policy:{destination:"sdk",assignee:"synthetic_review"},paused:()=>false,
      privacy:{installationId,worker,operator,journal,verify:async()=>{throw Error("no independent rights approval");},deliver:async()=>{throw Error("no protected export requested");}},
      resolvePayment:async(terms,budget)=>{
        checkBinding(terms.binding);expect(terms.target.projectId).toBe(projectId);await eligible();
        const original=await runtimePool.query(`SELECT credential_version FROM ${schema}.provider_transactions WHERE id=$1 AND project_id=$2 AND environment='test' AND account_id=$3`,[terms.target.attemptId,projectId,accountId]);
        expect(original.rows[0]?.credential_version).toBe(1);
        const start=authority.byReference(terms.reference);
        expect(start).toMatchObject({attempt:terms.target.attemptId,customer:terms.target.customerId,session:terms.target.sessionId,remoteCustomer:terms.remoteCustomerId,amount:Number(terms.amount.amountMinor),currency:terms.amount.currency});
        if(terms.remoteSessionId)expect(terms.remoteSessionId).toBe(start.remoteSession);
        return {scope:providerScope,region:"US",method:"card",verifyPayment:r=>{
          expect(r.resourceId===start.remoteSession||r.resourceId===start.intent).toBe(true);
          return adapter(request=>({request,deadlineMs:budget.deadline,signal:budget.signal,terms:{customerId:start.remoteCustomer}})).verifyPayment(r);
        }};
      },
      resolveRefund:async(terms,budget)=>{
        checkBinding(terms.binding);await eligible();expect(terms.target.projectId).toBe(projectId);
        return {scope:providerScope,region:"US",method:"card",getRefund:r=>{
          const external=authority.refundFor(terms.refundId);
          expect(r.resourceId).toBe(external.remote);expect(terms.captureId).toBe(external.charge);expect(terms.reference).toBe(external.reference);
          return adapter(request=>({request,deadlineMs:budget.deadline,signal:budget.signal,terms:{}})).getRefund(r);
        }};
      },
      destinations:new Map([["sdk",async(d,s)=>{
        expect(shop).toBeDefined();
        await shop!.hook(d,s);
        const e=d.envelope as Record<string,unknown>;
        const fault=noticeFault;
        if(fault&&!fault.resumed&&e.kind==="onRefundSucceeded"&&e.refundId===fault.refund){
          expect(e.paymentId).toBe(fault.payment);expect(fault.delivery).toBeUndefined();
          expect(fault.controller).toBeDefined();
          // The recipient has committed, but the callback has not returned:
          // this observation deterministically precedes fenced completion.
          fault.early=(await hookRows()).find(row=>row.delivery_key===d.deliveryKey);
          expect(fault.early).toMatchObject({state:"claimed",last_error_code:null});
          fault.delivery=d;fault.controller!.abort();
          throw Error("synthetic refund notification committed; acknowledgement interrupted");
        }
      }]])
    });
    ownerRuntime=compose();await ownerRuntime.privacy!.activate(nonce);console.log("fixture: recovery privacy activation complete");
    const send=async(r:Readonly<SyntheticCheckoutSend>,signal:AbortSignal)=>{
      await eligible();
      // SyntheticCheckoutSend intentionally omits private customer/attempt data.
      // Read the committed original claim once, BEFORE recording the provider start,
      // not from the webhook or during verification. No engine writes here.
      const q=await runtimePool.query(`SELECT a.id AS attempt,a.customer_id AS customer,a.session_id AS session,l.remote_id AS "remoteCustomer",
        a.request_hash,a.credential_version,r.amount_minor,r.currency FROM ${schema}.provider_transactions a
        JOIN ${schema}.order_revisions r ON r.id=a.revision_id AND r.project_id=a.project_id AND r.environment=a.environment
        JOIN ${schema}.customer_provider_links l ON l.project_id=a.project_id AND l.environment=a.environment AND l.customer_id=a.customer_id AND l.account_id=a.account_id
        WHERE a.project_id=$1 AND a.environment='test' AND a.account_id=$2 AND a.reference=$3 AND a.state='sending' AND a.sent_at IS NOT NULL`,[projectId,accountId,r.reference]);
      expect(q.rows).toHaveLength(1);const row=q.rows[0]!;
      expect(row.credential_version).toBe(1);expect(row.request_hash).toBe(r.requestHash);expect(row.amount_minor).toBe(r.amountMinor);expect(row.currency).toBe(r.currency);
      return authority.start(r,row,signal,lost&&r.amountMinor==="7950");
    };
    const config:Omit<PayConfig,"authorize"|"hooks"|"environment"|"deployment"|"allowedDestinations"|"appOrigin">={...scope,database:url(roles.runtime),schema,providers:[account],routing:{byCurrency:{USD:"stripe"}},privacy:epoch,
      security:{checkoutSigningKey:randomBytes(32),tempDataEncryptionKey:randomBytes(32)},status:{rateKey:randomBytes(32),clientIp:()=>"127.0.0.1"},
      cron:{enabled:true},vercelCron:{enabled:true},recovery:{...scope,...epoch,reconcile:s=>{
        reconcileCalls++;const running=ownerRuntime!.reconcile(s);
        if(noticeFault&&!noticeFault.resumed)noticeFault.completion=running;
        return running;
      }},
      webhooks:[{provider:"stripe",adapter:adapter(()=>undefined),admit:async()=>authority.admit()}],
      checkoutStart:{kind:"synthetic-checkout-v1",...scope,...epoch,brand:"Rooqx Studio synthetic",
        qualification:{account,credentialVersion:1,credentialSource:"environment",credentialEvidence:{binding:{...scope,...account},purpose:"api",version:1,source:"environment",status:"verified"},method:"card",region:"US",apiVersion:version,currency:"USD",minMinor:"1",maxMinor:"1000000",validUntil:new Date(Date.now()+3600000).toISOString(),origins:["https://checkout.synthetic.test"],endpoints:[{method:"POST",path:"/v1/checkout/sessions"}]},
        withApproval:async(_lookup,use)=>use(null),send,reserveNonce:async(f,n)=>authority.nonce(f,n),isTempKeyActive:()=>true}
    };
    shop=await openShop(dir,{config,provisionGuest,approveReturn:async(i,o)=>approval.matches(i,o)},approval,originalFetch);
    const s=shop, pay=async()=>{const p=(await s.runtime()).pay;expect(p).not.toBeNull();return p!;};
    const postCron=async(token=cron,signal?:AbortSignal)=>(await pay()).nextHandler().POST(new Request(s.origin+"/api/pay/cron/reconcile",{method:"POST",headers:{Authorization:"Bearer "+token},...(signal?{signal}:{})}));
    const scheduledGet=async(token=scheduled)=>(await pay()).scheduledHandler()(new Request(s.origin+"/api/pay/scheduled/reconcile",{headers:{Authorization:"Bearer "+token}}));
    const count=async(table:string,where="true")=>Number((await runtimePool.query(`SELECT count(*) n FROM ${schema}.${table} WHERE project_id=$1 AND environment='test' AND (${where})`,[projectId])).rows[0]!.n);
    const reference=async(orderId:string)=>String((await runtimePool.query(`SELECT a.reference FROM ${schema}.provider_transactions a JOIN ${schema}.orders o ON o.id=a.order_id WHERE a.project_id=$1 AND a.environment='test' AND o.external_ref=$2`,[projectId,orderId])).rows[0]!.reference);
    const event=(e:{raw:string;signature:string},tamper=false)=>s.call("/api/pay/webhooks/stripe",{method:"POST",headers:{"Stripe-Signature":e.signature,"content-type":"application/json"},body:e.raw+(tamper?" ":"")});
    const sweep=async()=>{
      const fault=noticeFault;
      if(!fault||fault.resumed){expect((await postCron()).status).toBe(200);return;}
      // No further scheduler call may occur before the explicit restart once
      // this exact event has committed at the recipient but lost its ACK.
      expect(fault.delivery).toBeUndefined();
      const controller=new AbortController();fault.controller=controller;
      try{const r=await postCron(cron,controller.signal);expect(r.status).toBe(fault.delivery?503:200);}
      finally{delete fault.controller;}
    };
    const awaitEffect=async(check:()=>Promise<boolean>,label:string)=>{
      const deadline=Date.now()+120000;
      while(Date.now()<deadline){if(await check())return;await sweep();if(await check())return;await sleep(400);}
      throw Error("Timed out waiting for "+label);
    };
    const sum=async(table:"payments"|"refunds",where:string)=>String((await runtimePool.query(`SELECT coalesce(sum(amount_minor),0)::text n FROM ${schema}.${table} WHERE project_id=$1 AND environment='test' AND (${where})`,[projectId])).rows[0]!.n);
    const snapshot=async(label:string)=>console.log(JSON.stringify({label,capturedMinor:await sum("payments","capture_id IS NOT NULL"),confirmedRefundMinor:await sum("refunds","status='succeeded'"),provider:authority.counts(),captures:await count("payments","capture_id IS NOT NULL"),receipts:await count("purchase_receipts"),grants:await count("entitlement_grants"),activeGrants:await count("entitlement_grants","revoked_at IS NULL"),reviewCases:await count("adjustment_cases","resolution IS NULL"),pendingHooks:await count("hook_deliveries","state IN ('pending','claimed','failed')"),refunds:await count("refunds"),inbox:await count("webhook_events"),hooks:await count("hook_deliveries"),deadLetters:await count("hook_deliveries","state='dead_letter'")}));
    type HookRow={delivery_key:string;event_key:string;destination:string;receipt_id:string|null;state:string;attempts:number;generation:string;last_error_code:string|null;envelope:{kind:string;paymentId?:string;attemptId?:string;refundId?:string;caseId?:string|null}};
    const hookRows=async():Promise<HookRow[]> => (await runtimePool.query(
      `SELECT delivery_key,event_key,destination,receipt_id,state,attempts,generation,last_error_code,envelope FROM ${schema}.hook_deliveries WHERE project_id=$1 AND environment='test' ORDER BY delivery_key`,[projectId])).rows;
    const redacted=(row:HookRow)=>({delivery:scrub(row.delivery_key),event:row.event_key.split(":").map(part=>/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(part)?scrub(part):part).join(":"),kind:row.envelope.kind,payment:row.envelope.paymentId?scrub(row.envelope.paymentId):null,attempt:row.envelope.attemptId?scrub(row.envelope.attemptId):null,refund:row.envelope.refundId?scrub(row.envelope.refundId):null,reviewCase:row.envelope.caseId?scrub(row.envelope.caseId):null,state:row.state,attempts:row.attempts,generation:row.generation,error:row.last_error_code});
    const matchNotice=(row:HookRow)=>{
      const records=approval.notices().filter(n=>n.delivery===row.delivery_key);expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({event:row.event_key,envelope_kind:row.envelope.kind,payment:row.envelope.paymentId??null,attempt:row.envelope.attemptId??null,refund:row.envelope.refundId??null,review_case:row.envelope.caseId??null,receipt:row.receipt_id});
      expect(row.destination).toBe("sdk");
      return records[0]!;
    };
    const successfulRefunds=new Set<string>(),failedRefunds=new Set<string>(),reversedRefunds=new Set<string>();
    const assertAllNotices=async(label:string)=>{
      await awaitEffect(async()=>{const rows=await hookRows();expect(rows.filter(r=>r.state==="dead_letter")).toHaveLength(0);return rows.every(r=>r.state==="delivered");},label);
      const rows=await hookRows();
      expect(rows).not.toHaveLength(0);expect(approval.notices()).toHaveLength(rows.length);
      expect(rows.filter(r=>r.envelope.kind==="onPaymentSucceeded")).toHaveLength(await count("purchase_receipts"));
      expect(rows.filter(r=>r.envelope.kind==="onRefundSucceeded").map(r=>r.envelope.refundId).sort()).toEqual([...successfulRefunds].sort());
      for(const refund of failedRefunds)expect(rows.some(r=>r.envelope.kind==="onRefundSucceeded"&&r.envelope.refundId===refund)).toBe(false);
      for(const refund of reversedRefunds)expect(rows.some(r=>r.envelope.kind==="onRefundNeedsAttention"&&r.envelope.refundId===refund)).toBe(true);
      for(const row of rows){
        const notice=matchNotice(row);expect(row.state).toBe("delivered");expect(row.last_error_code).toBeNull();expect(notice.invocations).toBeGreaterThanOrEqual(1);
        expect(notice.invocations).toBeLessThanOrEqual(row.attempts);
        if(row.envelope.kind==="onPaymentSucceeded"){
          expect(row.event_key).toBe("receipt:"+row.receipt_id);
          expect(["onPaymentSucceeded","merchant_receipt_review"]).toContain(notice.kind);
          const receipt=await runtimePool.query(`SELECT payment_id FROM ${schema}.purchase_receipts WHERE project_id=$1 AND environment='test' AND id=$2`,[projectId,row.receipt_id]);
          expect(receipt.rows).toEqual([{payment_id:row.envelope.paymentId}]);
        }else if(row.envelope.kind==="onPaymentQuarantined"){
          expect(notice.kind).toBe(row.envelope.kind);
          if(row.envelope.caseId)expect(row.event_key).toBe("case:"+row.envelope.caseId);
          else{
            expect(row.envelope.attemptId).toBeTruthy();expect(row.event_key).toBe("payment-read-review:"+row.envelope.attemptId);
            expect((await runtimePool.query(`SELECT id FROM ${schema}.provider_transactions WHERE project_id=$1 AND environment='test' AND id=$2`,[projectId,row.envelope.attemptId])).rowCount).toBe(1);
          }
        }else{
          expect(["onRefundSucceeded","onRefundNeedsAttention"]).toContain(row.envelope.kind);expect(notice.kind).toBe(row.envelope.kind);
          expect(row.event_key).toBe("refund:"+row.envelope.refundId+":"+row.envelope.kind+(row.envelope.kind==="onRefundNeedsAttention"&&row.envelope.caseId?":"+row.envelope.caseId:""));
          const refund=await runtimePool.query(`SELECT payment_id FROM ${schema}.refunds WHERE project_id=$1 AND environment='test' AND id=$2`,[projectId,row.envelope.refundId]);
          expect(refund.rows).toEqual([{payment_id:row.envelope.paymentId}]);
        }
        if(row.envelope.caseId){
          const incident=await runtimePool.query(`SELECT payment_id FROM ${schema}.adjustment_cases WHERE project_id=$1 AND environment='test' AND id=$2`,[projectId,row.envelope.caseId]);
          expect(incident.rows).toEqual([{payment_id:row.envelope.paymentId}]);
        }
        console.log(JSON.stringify({label,...redacted(row),recipient:notice.kind,effects:1,invocations:notice.invocations}));
      }
      expect(await count("hook_deliveries","state<>'delivered'")).toBe(0);
    };
    // No guest scheduler, wrong/cross-route secrets, foreign startup scope,
    // cancelled calls and absence of explicit binding all fail without reads.
    const calls=providerCalls,serviceCalls=reconcileCalls;
    for(const r of [await postCron("wrong"),await postCron(scheduled),await scheduledGet(cron),await scheduledGet("wrong")])expect(r.status).toBe(401);
    expect((await s.call("/api/pay/cron/reconcile",{method:"POST",headers:{Authorization:"Bearer "+cron}})).status).toBe(404);
    const stopped=new AbortController();stopped.abort();expect((await postCron(cron,stopped.signal)).status).toBe(503);
    const {recovery,...unbound}=config,baseConfig={...unbound,environment:"test" as const,deployment:"local" as const,appOrigin:s.origin,allowedDestinations:[s.origin+"/"],authorize:()=>null};
    expect(()=>createPay(baseConfig)).toThrow();
    expect(()=>createPay({...baseConfig,recovery:{...recovery!,projectId:id()}})).toThrow();
    expect(()=>createPay({...baseConfig,recovery:{...recovery!,readinessNonce:id()}})).toThrow();
    expect(providerCalls).toBe(calls);expect(reconcileCalls).toBe(serviceCalls);await snapshot("denied_scope");
    const alice=await s.guest(),bob=await s.guest();
    let lateFixture:{cookie:string;order:PublicOrder;reference:string}|undefined;
    if(mode==="negative"){
      const cookie=await s.guest(),late=await s.shortLived(cookie,false),lateRef=await reference(late.order.id);
      expect(authority.counts().starts).toBe(1);
      // Wait for the actual persisted merchant expiry; never age the database.
      await sleep(Math.max(0,late.expires-Date.now()+100));
      expect((await s.state(cookie)).orders.find(o=>o.id===late.order.id)?.state).toBe("released");
      lateFixture={cookie,order:late.order,reference:lateRef};
    }
    const expectedStarts=lateFixture?2:1;
    const physical=await s.begin(alice,[{sku:"weekender",quantity:1}],lost);
    expect(physical.quote.totalMinor).toBe(7950);const ref=await reference(physical.id);
    expect(authority.counts().starts).toBe(expectedStarts);expect(await count("purchase_receipts")).toBe(0);
    expect((await s.post(bob,{action:"refresh",orderId:physical.id},404))).toBeDefined();
    // Paid-looking valid signature without independent capture does not settle.
    const falsePaid=authority.paymentEvent(ref,"evt_unconfirmed_"+id(),true);
    expect((await event(falsePaid,true)).status).toBe(401);
    expect((await event(authority.paymentEvent(ref,"evt_foreign_"+id(),true,"acct_foreign"))).status).toBe(401);
    expect((await event(authority.paymentEvent(ref,"evt_live_"+id(),true,merchantRef,true))).status).toBe(401);
    expect((await event(falsePaid)).status).toBe(200);expect((await event(falsePaid)).status).toBe(200);
    expect(await count("webhook_events")).toBe(1);
    await awaitEffect(async()=>authority.readCount(ref,"payment")>0,"independent pending payment read");expect(await count("purchase_receipts")).toBe(0);expect(authority.counts().captures).toBe(0);
    await snapshot("pending_signed_hint");
    // Explicit independent synthetic capture, signed intake and actual recovery.
    authority.permitCapture(ref,7950,"USD");authority.capture(ref);
    const confirmed=authority.paymentEvent(ref,"evt_confirmed_"+id());
    expect((await event(confirmed)).status).toBe(200);expect((await event(confirmed)).status).toBe(200);
    if(lost)s.loseNextHook();
    await awaitEffect(async()=>approval.count("onPaymentSucceeded")===1,"physical merchant fulfillment");
    expect(await count("payments","capture_id IS NOT NULL")).toBe(1);expect(await count("purchase_receipts")).toBe(1);
    expect((await s.state(alice)).orders.find(o=>o.id===physical.id)?.state).toBe("paid");
    // Actual close and fresh installed runtime/DB connections against durable stores.
    await ownerRuntime.close();authority=new Authority(join(dir,"provider.sqlite"),projectId,accountId,merchantRef,key,signing);ownerRuntime=compose();await ownerRuntime.privacy!.activate(nonce);await s.restart();
    expect((await event(confirmed)).status).toBe(200);
    await awaitEffect(async()=>await count("hook_deliveries","state='delivered' AND receipt_id IS NOT NULL")===1,"success hook replay acknowledgement");
    expect(authority.counts().starts).toBe(expectedStarts);expect(await count("purchase_receipts")).toBe(1);
    expect(sqliteCount(join(s.storeDir,"merchant.sqlite"),"SELECT count(*) n FROM receipts")).toBe(1);
    expect(sqliteCount(join(s.storeDir,"merchant.sqlite"),"SELECT count(*) n FROM delivery")).toBe(1);
    // The actual carrier helper is run in separate processes; a crash after
    // external commit leaves a durable unknown claim, then lookup only.
    const {rt}=await s.currentOrder(physical.id),carrierDir=join(dir,"rqxp042_carrier_fixture");mkdirSync(carrierDir,{mode:0o700});
    const carrier=join(carrierDir,"carrier.sqlite"),carrierConfig=join(dir,"carrier.json");
    writeFileSync(carrierConfig,JSON.stringify({store:join(s.storeDir,"merchant.sqlite"),scope:rt.store.scope,carrier}),{mode:0o600});
    const child=fileURLToPath(new URL("../../../../../apps/playground/test/recovery-a/carrier-child.ts",import.meta.url));
    if(lost){const r=spawnSync(process.execPath,[child,carrierConfig,"lose"],{encoding:"utf8",env:{...process.env,NODE_ENV:"test"}});expect(r.status).toBe(73);expect(sqliteCount(carrier,"SELECT count(*) n FROM shipments")).toBe(1);}
    // Hand off to the actual installed worker only after the owner has
    // drained every success delivery. Its SDK poller must claim zero rows;
    // no concurrent pollers are running and no destination is paused.
    const workerConfig=join(dir,"worker.json"),q=config.checkoutStart!;
    writeFileSync(workerConfig,JSON.stringify({projectId,database:config.database,schema,providers:config.providers,routing:config.routing,privacy:epoch,
      signing:Buffer.from(config.security!.checkoutSigningKey!).toString("hex"),temp:Buffer.from(config.security!.tempDataEncryptionKey!).toString("hex"),rate:Buffer.from(config.status!.rateKey).toString("hex"),
      checkoutStart:{kind:q.kind,...scope,...epoch,brand:q.brand,qualification:q.qualification}}),{mode:0o600});
    const workerModule=fileURLToPath(new URL("../../../../../apps/playground/test/recovery-a/worker-installation.mjs",import.meta.url));
    const workerEntry=fileURLToPath(new URL("../../../../../apps/playground/app/store/worker.ts",import.meta.url));
    const workerRun=()=>{
      const env={...process.env,RQXP042_INSTALLATION_MODULE:workerModule,RQXP042_RECOVERY_WORKER_CONFIG:workerConfig,RQXP042_CARRIER_DIR:carrierDir,NODE_ENV:"test"};
      const r=spawnSync(process.execPath,[workerEntry],{encoding:"utf8",env});
      expect(r.status,r.stderr.includes("Worker unavailable")?"worker unavailable":"worker exit").toBe(0);
      const summary=JSON.parse(r.stdout.trim()) as {hooks:{delivered:number;failed:number;deadLetter:number};syntheticCarrier:Record<string,number>};
      expect(summary.hooks).toEqual({delivered:0,failed:0,deadLetter:0});return summary.syntheticCarrier;
    };
    expect(workerRun()).toEqual({[lost?"recovered":"delivered"]:1});
    expect(workerRun()).toEqual({});
    expect(sqliteCount(carrier,"SELECT count(*) n FROM shipments")).toBe(1);
    expect((await s.state(alice)).orders.find(o=>o.id===physical.id)?.delivery?.state).toBe("delivered");
    await snapshot("physical_replay_"+scrub(physical.id));
    async function purchase(cookie:string,basket:{sku:string;quantity:number}[]){
      const order=await s.begin(cookie,basket),referenceId=await reference(order.id);
      authority.permitCapture(referenceId,order.quote.totalMinor,"USD");authority.capture(referenceId);
      const e=authority.paymentEvent(referenceId,"evt_"+id());
      expect((await event(e)).status).toBe(200);
      await awaitEffect(async()=>(await s.state(cookie)).orders.find(o=>o.id===order.id)?.state==="paid","digital receipt");
      return order.id;
    }
    const download=(sku:string,cookie:string)=>s.call("/api/download/"+sku,{headers:{cookie}});
    async function awaitRefundLease(refundId:string){
      // The original coordinator deliberately retains a 60s claim. Never
      // age the financial row or alter clock/lease settings. Observe the
      // actual database clock and admit the signed follow-up only when due.
      const deadline=Date.now()+70000;let first=true;
      for(;;){
        const q=await runtimePool.query(`SELECT greatest(0,coalesce(extract(epoch FROM (lease_until-clock_timestamp()))*1000,0))::int ms FROM ${schema}.refunds WHERE id=$1 AND project_id=$2`,[refundId,projectId]);
        const remaining=Number(q.rows[0]?.ms);expect(Number.isFinite(remaining)).toBe(true);
        if(first){console.log(JSON.stringify({label:"refund_lease_observed",id:scrub(refundId),remainingMs:remaining}));first=false;}
        if(remaining<=0)return;
        if(Date.now()>=deadline)throw Error("original refund lease did not expire");
        await sleep(Math.min(1000,remaining+20));
      }
    }
    async function refundOne(cookie:string,orderId:string,index:number,amount:number,remaining:number,lose=false,outcome:"succeeded"|"failed"="succeeded"){
      const current=(await s.state(cookie)).orders.find(o=>o.id===orderId) as PublicOrder;
      const next=current.returnBook.next!;expect(next).not.toBeNull();
      const intent={action:"return",orderId,returnId:next.id,previousId:next.previousId,items:[{lineId:"field-notes",quantity:1}],shippingMinor:0};
      const before=await count("refunds"),beforeSends=authority.counts().refunds;
      expect((await s.post(cookie,intent,202)).awaitingApproval).toBe(true);
      expect(await count("refunds")).toBe(before);expect(authority.counts().refunds).toBe(beforeSends);
      await s.post(cookie===alice?bob:alice,intent,404);
      const exact=await s.authorizeReturn(orderId,next.id,next.previousId,intent.items,0);
      expect(exact.amountMinor).toBe(amount);
      await s.post(cookie,intent);await s.post(cookie,intent);
      expect(await count("refunds")).toBe(before+1);
      const {order,rt}=await s.currentOrder(orderId),saved=rt.store.returns(orderId).find(x=>x.id===next.id)!;expect(saved.amount).toBe(amount);expect(saved.refund_id).toBeTruthy();
      const refundId=saved.refund_id!,row=(await runtimePool.query(`SELECT r.*,p.capture_id FROM ${schema}.refunds r JOIN ${schema}.payments p ON p.id=r.payment_id WHERE r.id=$1 AND r.project_id=$2 AND r.environment='test'`,[refundId,projectId])).rows[0]!;
      expect(row).toMatchObject({payment_id:order.payment,customer_id:order.customer,account_id:accountId,amount_minor:String(amount),currency:"USD",status:"pending",sent_at:null});
      expect(approval.get(row.business_key)).toEqual(exact);
      if(lose)noticeFault={refund:refundId,payment:row.payment_id,resumed:false};
      const line=row.allocation?.lines?.[0];expect(row.allocation).toMatchObject({version:1,shippingMinor:"0",shippingTaxMinor:"0",lines:[{lineId:"field-notes",quantity:1,grossMinor:"1500"}]});
      expect(Number(line.grossMinor)-Number(line.discountMinor)+Number(line.taxMinor)).toBe(amount);
      // Only the owner admits the exact persisted reservation for first-send.
      await eligible();
      authority.permitRefund({operation:refundId,reference:row.provider_ref,charge:row.capture_id,amount,currency:"USD",lost:lose});
      const target={...scope,customerId:order.customer!,paymentId:order.payment!};
      await dispatchRefund(db,target,refundId,async terms=>{
        checkBinding(terms.binding);await eligible();expect(terms.claim.refund.id).toBe(refundId);expect(terms.claim.refund.business_key).toBe(row.business_key);
        expect(terms.route).toEqual({apiVersion:version,region:"US",method:"card"});
        return {...terms.route,connect:async request=>{
          expect(request.operationId).toBe(refundId);expect(request.amount.amountMinor).toBe(BigInt(amount));expect(request.originalChargeId).toBe(row.capture_id);
          return adapter(r=>r.operation==="createRefund"&&r.operationId===refundId?{request,deadlineMs:Date.now()+12000,terms:{},firstDispatch:true}:undefined,false);
        }};
      });
      // A repeat must not reconnect or dispatch; signed independent recovery
      // handles both acknowledged and lost replies.
      let reconnected=0;await dispatchRefund(db,target,refundId,async()=>{reconnected++;throw Error("duplicate first dispatch");});expect(reconnected).toBe(0);
      expect(authority.counts().refunds).toBe(beforeSends+1);
      const pending=(await runtimePool.query(`SELECT status FROM ${schema}.refunds WHERE id=$1`,[refundId])).rows[0]?.status;
      expect(["processing","sending","needs_attention","uncertain"]).toContain(pending);
      if(lose){
        // Complete the actual attention delivery while the external refund
        // remains pending. This deterministically establishes the OLD
        // acceptance predicate before independently confirming success.
        await awaitEffect(async()=> (await hookRows()).some(r=>r.envelope.kind==="onRefundNeedsAttention"&&r.envelope.refundId===refundId&&r.state==="delivered"),"exact lost refund attention delivery");
        const attention=(await hookRows()).filter(r=>r.envelope.kind==="onRefundNeedsAttention"&&r.envelope.refundId===refundId);
        expect(attention.length).toBeGreaterThan(0);
        for(const r of attention){expect(r.envelope.paymentId).toBe(row.payment_id);expect(r.envelope.caseId).toBeTruthy();expect(matchNotice(r).kind).toBe("onRefundNeedsAttention");
          console.log(JSON.stringify({label:"attention_before_success",...redacted(r),effects:1}));}
      }
      const beforeRead=authority.readCount(row.provider_ref,"refund");
      authority.completeRefund(refundId,outcome);
      await awaitRefundLease(refundId);
      const e=authority.refundEvent(refundId,"evt_refund_"+id());
      expect((await event(e)).status).toBe(200);expect((await event(e)).status).toBe(200);
      await awaitEffect(async()=>{
        const state=(await runtimePool.query(`SELECT status FROM ${schema}.refunds WHERE id=$1`,[refundId])).rows[0]?.status;
        return state===outcome;
      },"verified refund result");
      expect(authority.readCount(row.provider_ref,"refund")).toBeGreaterThan(beforeRead);
      await s.post(cookie,{action:"returnStatus",orderId,returnId:next.id});
      const book=(await s.state(cookie)).orders.find(o=>o.id===orderId)!.returnBook;
      expect(book.rows.find(x=>x.id===next.id)).toMatchObject({amount,state:outcome});expect(book.remaining[0]?.quantity).toBe(remaining);
      await s.post(cookie,intent);expect(authority.counts().refunds).toBe(beforeSends+1);
      (outcome==="succeeded"?successfulRefunds:failedRefunds).add(refundId);
      await snapshot("refund_"+index+"_"+scrub(refundId));return {refundId,returnId:next.id};
    }
    if(mode==="ordinary"){
      const notes=await purchase(alice,[{sku:"field-notes",quantity:3}]),atlas=await purchase(alice,[{sku:"studio-atlas",quantity:1}]);
      expect(atlas).not.toBe(notes);
      expect(await count("purchase_receipts")).toBe(3);expect(await count("entitlement_grants","revoked_at IS NULL")).toBe(4);
      for(const sku of ["field-notes","studio-atlas"]){expect((await download(sku,alice)).status).toBe(200);expect((await download(sku,bob)).status).toBe(404);}
      expect((await s.state(alice)).features.sort()).toEqual(["field-notes","studio-atlas","studio-library"]);
      await refundOne(alice,notes,0,1613,2);expect((await download("field-notes",alice)).status).toBe(200);
      await refundOne(alice,notes,1,1612,1);expect((await download("field-notes",alice)).status).toBe(200);
      await refundOne(alice,notes,2,1613,0);
      expect((await s.state(alice)).orders.find(o=>o.id===notes)?.returnBook.next).toBeNull();
      await s.post(alice,{action:"return",orderId:notes,returnId:"overrefund",previousId:null,items:[{lineId:"field-notes",quantity:1}],shippingMinor:0},409);
      expect(await count("refunds","status='succeeded'")).toBe(3);expect(authority.counts().refunds).toBe(3);
      expect((await runtimePool.query(`SELECT sum(amount_minor)::text n FROM ${schema}.refunds WHERE project_id=$1 AND status='succeeded'`,[projectId])).rows[0]?.n).toBe("4838");
      await awaitEffect(async()=>approval.count("onRefundSucceeded")===3,"refund notification owner");
      await s.restart();expect((await download("field-notes",alice)).status).toBe(404);expect((await download("studio-atlas",alice)).status).toBe(200);expect((await download("studio-atlas",bob)).status).toBe(404);
      expect((await s.state(alice)).features.sort()).toEqual(["studio-atlas","studio-library"]);
      expect(await count("entitlement_grants","revoked_at IS NULL")).toBe(2);
      expect(await count("purchase_receipts")).toBe(3);expect(await count("hook_deliveries","state='dead_letter'")).toBe(0);
      await snapshot("sibling_entitlement_preserved");
    }
    // Lost refund receipt is separately tested on a separate order.
    // A durable open review on that payment must NOT be bypassed just to
    // complete the independent three-unit allocation/sibling test above.
    if(lost){
      const separate=await purchase(bob,[{sku:"field-notes",quantity:2}]);
      const recovered=await refundOne(bob,separate,0,1594,1,true);
      const {order}=await s.currentOrder(separate);
      const incidents=await runtimePool.query(`SELECT id,kind,state,resolution FROM ${schema}.adjustment_cases WHERE project_id=$1 AND environment='test' AND payment_id=$2 ORDER BY id`,[projectId,order.payment]);
      expect(incidents.rows.some(r=>r.resolution===null)).toBe(true);
      const next=(await s.state(bob)).orders.find(o=>o.id===separate)!.returnBook.next!;
      const request={action:"return",orderId:separate,returnId:next.id,previousId:next.previousId,items:[{lineId:"field-notes",quantity:1}],shippingMinor:0};
      const sent=authority.counts().refunds,before=await count("refunds");
      await s.post(bob,request,202);await s.authorizeReturn(separate,next.id,next.previousId,request.items,0);
      // Frozen core intentionally fails closed while the original ambiguity
      // incident is unresolved; merchant return reservation stays durable.
      await s.post(bob,request,503);
      expect(await count("refunds")).toBe(before);expect(authority.counts().refunds).toBe(sent);
      expect((await runtimePool.query(`SELECT status FROM ${schema}.refunds WHERE id=$1`,[recovered.refundId])).rows[0]?.status).toBe("succeeded");
      // The old count-only test could exit with a different event pending.
      // Independently prove both semantic events for the SAME actual refund,
      // and deliberately lose only the success notification ACK.
      const fault=noticeFault!;
      expect(fault.refund).toBe(recovered.refundId);expect(fault.payment).toBe(order.payment);
      await awaitEffect(async()=>!!fault.delivery,"identified refund success notification interruption");
      const early=fault.early!;expect(early).toBeDefined();expect(fault.completion).toBeDefined();
      const identity=(row:HookRow)=>({delivery_key:row.delivery_key,event_key:row.event_key,destination:row.destination,
        receipt_id:row.receipt_id,envelope:row.envelope,attempts:row.attempts,generation:row.generation});
      const first=(await hookRows()).find(r=>r.delivery_key===fault.delivery!.deliveryKey)!;
      expect(first).toBeDefined();expect(identity(first)).toEqual(identity(early));
      expect(first.state==="claimed"&&first.last_error_code===null||first.state==="failed"&&first.last_error_code==="cancelled").toBe(true);
      console.log(JSON.stringify({label:"early_interrupted_notice",...redacted(early),firstState:first.state}));
      // The HTTP abort can settle before its admitted hook completion. Await
      // that same sweep, then observe the exact durable completion without
      // starting a retry. Both early and already-completed snapshots converge.
      await fault.completion;
      const until=Date.now()+5000;
      let interrupted:HookRow|undefined;
      do {
        interrupted=(await hookRows()).find(r=>r.delivery_key===early.delivery_key);
        expect(interrupted).toBeDefined();expect(identity(interrupted!)).toEqual(identity(early));
        if(interrupted!.state==="failed"&&interrupted!.last_error_code==="cancelled")break;
        expect(interrupted).toMatchObject({state:"claimed",last_error_code:null});
      }while(Date.now()<until);
      expect(interrupted).toMatchObject({state:"failed",last_error_code:"cancelled"});
      if(!interrupted)throw Error("original hook completion not observed");
      console.log(JSON.stringify({label:"quiescent_interrupted_notice",...redacted(interrupted)}));
      expect(interrupted).toBeDefined();
      expect(interrupted.event_key).toBe("refund:"+recovered.refundId+":onRefundSucceeded");
      expect(interrupted.envelope).toMatchObject({kind:"onRefundSucceeded",paymentId:order.payment,refundId:recovered.refundId});
      expect(["failed","claimed"]).toContain(interrupted.state);
      expect(matchNotice(interrupted).invocations).toBe(1);
      expect(approval.count("onRefundNeedsAttention")).toBeGreaterThanOrEqual(1);
      expect(await count("hook_deliveries","state IN ('pending','claimed','failed')")).toBeGreaterThan(0);
      console.log(JSON.stringify({label:"identified_interrupted_notice",...redacted(interrupted),effects:1,invocations:1}));
      // The original predicate does not establish this success delivery.
      // The independent owner and SDK restart before any redelivery.
      const mutations=()=>{const {starts,captures,refunds}=authority.counts();return {starts,captures,refunds};};
      const beforeReplay={provider:mutations(),receipts:await count("purchase_receipts"),refunds:await count("refunds"),shipments:sqliteCount(carrier,"SELECT count(*) n FROM shipments")};
      await ownerRuntime.close();authority=new Authority(join(dir,"provider.sqlite"),projectId,accountId,merchantRef,key,signing);
      ownerRuntime=compose();await ownerRuntime.privacy!.activate(nonce);await s.restart();
      const persisted=(await hookRows()).find(r=>r.delivery_key===interrupted.delivery_key)!;
      expect(persisted).toEqual(interrupted);
      expect(new MerchantApproval(approval.file).notices().filter(n=>n.delivery===interrupted.delivery_key)).toEqual([matchNotice(interrupted)]);
      fault.resumed=true;
      await awaitEffect(async()=> (await hookRows()).some(r=>r.delivery_key===interrupted.delivery_key&&r.state==="delivered"),"same refund notification redelivery");
      const redelivered=(await hookRows()).find(r=>r.delivery_key===interrupted.delivery_key)!;
      expect(redelivered.event_key).toBe(interrupted.event_key);expect(redelivered.envelope).toEqual(interrupted.envelope);
      expect(redelivered.attempts).toBe(interrupted.attempts+1);
      expect(BigInt(redelivered.generation)).toBeGreaterThan(BigInt(interrupted.generation));
      expect(matchNotice(redelivered).invocations).toBe(2);
      const attentionRows=(await hookRows()).filter(r=>r.envelope.kind==="onRefundNeedsAttention"&&r.envelope.refundId===recovered.refundId);
      expect(attentionRows.length).toBeGreaterThan(0);
      await assertAllNotices("lost_notice_completion");
      for(const attention of attentionRows){
        expect(attention.envelope.paymentId).toBe(order.payment);expect(attention.delivery_key).not.toBe(redelivered.delivery_key);
        expect(attention.event_key).not.toBe(redelivered.event_key);expect(attention.envelope.caseId).toBeTruthy();
        expect(matchNotice(attention).kind).toBe("onRefundNeedsAttention");
      }
      expect(await count("hook_deliveries","envelope->>'kind'='onRefundSucceeded'")).toBe(1);
      expect({provider:mutations(),receipts:await count("purchase_receipts"),refunds:await count("refunds"),shipments:sqliteCount(carrier,"SELECT count(*) n FROM shipments")}).toEqual(beforeReplay);
      expect((await runtimePool.query(`SELECT id,kind,state,resolution FROM ${schema}.adjustment_cases WHERE project_id=$1 AND environment='test' AND payment_id=$2 ORDER BY id`,[projectId,order.payment])).rows).toEqual(incidents.rows);
      await s.post(bob,request,503);expect(await count("refunds")).toBe(before);expect(authority.counts().refunds).toBe(sent);
      await snapshot("lost_refund_recovered_review_fence");
    }
    const failures:unknown[]=[];
    async function phase(name:string,execute:()=>Promise<void>){
      try{await execute();console.log("negative phase passed",name);}
      catch(e){failures.push(e);console.error("negative phase failed",name,e instanceof Error?e.message:"unknown");}
    }
    if(mode==="negative"){
      const stranger=await s.guest();
      await phase("definitive refund failure and reversal",async()=>{
        // Definitive failure releases only the allocation it owns, and a fresh
        // command after that failure can be independently admitted.
        const charlie=await s.guest(),failedOrder=await purchase(charlie,[{sku:"field-notes",quantity:2}]);
        await refundOne(charlie,failedOrder,0,1594,2,false,"failed");
        const good=await refundOne(charlie,failedOrder,1,1594,1);
        // An independently confirmed refund reversal is not a new refund or a
        // reason to silently release the merchant hold.
        authority.reverseRefund(good.refundId);
        await awaitRefundLease(good.refundId);
        const reversed=authority.refundEvent(good.refundId,"evt_reversal_"+id());
        expect((await event(reversed)).status).toBe(200);
        await awaitEffect(async()=>((await runtimePool.query(`SELECT status FROM ${schema}.refunds WHERE id=$1`,[good.refundId])).rows[0]?.status)==="reversed","refund reversal");
        reversedRefunds.add(good.refundId);
        await s.post(charlie,{action:"returnStatus",orderId:failedOrder,returnId:good.returnId},409);
        expect((await s.state(charlie)).orders.find(o=>o.id===failedOrder)?.returnBook.review).toBe(true);
        await snapshot("definitive_failure_and_reversal");
      });
      await phase("distinct second capture retention",async()=>{
        // Independent genuine extra charge for the already fulfilled physical
        // order: no second receipt or shipment; retain the money for review.
        const first=authority.byReference(ref),capturesBefore=await count("payments","capture_id IS NOT NULL"),receiptsBefore=await count("purchase_receipts");
        authority.permitVariant(ref,first.amount,first.remoteCustomer);authority.captureVariant(ref);
        const extra=authority.paymentEvent(ref,"evt_distinct_charge_"+id());
        expect((await event(extra)).status).toBe(200);
        await awaitEffect(async()=>await count("payments","capture_id IS NOT NULL")===capturesBefore+1,"distinct captured charge");
        expect(await count("purchase_receipts")).toBe(receiptsBefore);expect(sqliteCount(carrier,"SELECT count(*) n FROM shipments")).toBe(1);
        const captured=(await runtimePool.query(`SELECT count(*)::int n,sum(p.amount_minor)::text amount FROM ${schema}.payments p JOIN ${schema}.orders o ON o.id=p.order_id WHERE o.external_ref=$1 AND p.project_id=$2 AND p.capture_id IS NOT NULL`,[physical.id,projectId])).rows[0];
        expect(captured).toEqual({n:2,amount:"15900"});
        await awaitEffect(async()=>approval.count("onPaymentQuarantined")>=1,"surplus review notification");
        await snapshot("distinct_capture_retained");
      });
      await phase("mismatched capture review",async()=>{
        // Independently captured wrong amount/customer must not grant access.
        const beforeMismatch=await count("purchase_receipts");
        const mismatch=await s.begin(stranger,[{sku:"studio-atlas",quantity:1}]),badRef=await reference(mismatch.id);
        const badOriginal=authority.byReference(badRef);
        authority.permitVariant(badRef,badOriginal.amount+1,"cus_wrong");authority.captureVariant(badRef);
        const badEvent=authority.paymentEvent(badRef,"evt_mismatch_"+id());expect((await event(badEvent)).status).toBe(200);
        const beforeReview=approval.count("onPaymentQuarantined");
        await awaitEffect(async()=>approval.count("onPaymentQuarantined")>beforeReview,"mismatch review notification");
        expect(await count("purchase_receipts")).toBe(beforeMismatch);expect((await download("studio-atlas",stranger)).status).toBe(404);
        expect((await s.state(stranger)).orders.find(o=>o.id===mismatch.id)?.receipt).toBeNull();
        const badCases=await runtimePool.query(`SELECT c.kind FROM ${schema}.adjustment_cases c JOIN ${schema}.payments p ON p.id=c.payment_id JOIN ${schema}.orders o ON o.id=p.order_id WHERE o.external_ref=$1 AND c.project_id=$2 AND c.resolution IS NULL`,[mismatch.id,projectId]);
        expect(badCases.rows.length).toBeGreaterThan(0);
        await snapshot("mismatch_no_grant");
      });
      await phase("presentation cancellation",async()=>{
        // Legitimate domain presentation cancellation (not a direct row write).
        // Closing a presentation cannot retract a provider send already admitted.
        // The previous mismatched payment intentionally leaves this guest's
        // reservation unresolved. Confirm that fence instead of bypassing it,
        // then exercise presentation cancellation with a different guest.
        await s.post(stranger,{action:"approve",basket:[{sku:"studio-atlas",quantity:1}],command:id(),presentation:"hosted_page"},409);
        const cancellationGuest=await s.guest();
        const cancelled=await s.post(cancellationGuest,{action:"approve",basket:[{sku:"studio-atlas",quantity:1}],command:id(),presentation:"hosted_page"});
        const checkout=await s.post(cancellationGuest,{action:"checkout",orderId:cancelled.order.id}),page=await s.call(checkout.url,{headers:{cookie:cancellationGuest}});
        expect(page.status).toBe(200);
        const proof=(await page.text()).match(/name="proof" value="([^"]+)"/)?.[1];expect(proof).toBeTruthy();
        const session=(await s.currentOrder(cancelled.order.id)).order;
        const coreOrder=(await runtimePool.query(`SELECT id FROM ${schema}.orders WHERE project_id=$1 AND external_ref=$2`,[projectId,session.id])).rows[0]!.id;
        await committed(db,tx=>closeCheckout(tx,{...scope,customerId:session.customer!,orderId:coreOrder,sessionId:session.session!}));
        const deniedBefore=authority.counts().starts;
        const deniedStart=await s.call(checkout.url+"/start",{method:"POST",headers:{cookie:cancellationGuest,origin:s.origin,"sec-fetch-site":"same-origin","content-type":"application/x-www-form-urlencoded"},body:"proof="+proof});
        console.log("cancelled presentation start HTTP status",deniedStart.status);
        expect([403,404]).toContain(deniedStart.status);expect(authority.counts().starts).toBe(deniedBefore);
        await snapshot("presentation_cancellation_fence");
      });
      await phase("late captured money",async()=>{
        // Money genuinely captured after the physical merchant reservation
        // expired remains accounted for; the merchant must not create delivery.
        const beforeLate=await count("purchase_receipts"),late=lateFixture!;expect(late).toBeDefined();
        authority.permitCapture(late.reference,7950,"USD");authority.capture(late.reference);
        const lateEvent=authority.paymentEvent(late.reference,"evt_late_"+id());
        expect((await event(lateEvent)).status).toBe(200);
        await awaitEffect(async()=>approval.count("merchant_receipt_review")===1,"late paid merchant review");
        expect(await count("purchase_receipts")).toBe(beforeLate+1);
        expect(sqliteCount(carrier,"SELECT count(*) n FROM shipments")).toBe(1);
        expect((await s.state(late.cookie)).orders.find(o=>o.id===late.order.id)?.state).toBe("review");
        expect(sqliteCount(join(s.storeDir,"merchant.sqlite"),"SELECT count(*) n FROM resolution WHERE reason='late_or_surplus_capture'")).toBe(1);
        await snapshot("late_capture_accounted_without_fulfillment");
      });
      const beforePending=await count("purchase_receipts");
      const pendingOrder=await s.begin(bob,[{sku:"studio-atlas",quantity:1}]),pendingRef=await reference(pendingOrder.id);
      await phase("in-flight cancellation",async()=>{
        // A bounded sweep can legitimately complete other due work without
        // admitting this particular item. Wait for actual admission, not
        // merely one invocation or an arbitrary sleep. No timers/leases or
        // persisted due dates are modified. Cancel ONLY the sweep that
        // reached the independent provider read gate.
        const reached=authority.holdRead(pendingRef),readBefore=authority.readCount(pendingRef,"payment");
        const eventId="evt_cancelled_read_"+id();
        expect((await event(authority.paymentEvent(pendingRef,eventId,true))).status).toBe(200);
        const until=Date.now()+120000;let admitted=false,sweeps=0;
        while(Date.now()<until&&!admitted){
          const controller=new AbortController(),running=postCron(cron,controller.signal);
          let timer:ReturnType<typeof setTimeout>|undefined;
          sweeps++;
          try{
            const result=await Promise.race([
              reached.then(()=>({kind:"read" as const})),
              running.then(response=>({kind:"finished" as const,response})),
              new Promise<{kind:"timeout"}>(resolve=>{timer=setTimeout(()=>resolve({kind:"timeout"}),Math.max(1,until-Date.now()));})
            ]);
            if(result.kind==="read"){
              admitted=true;controller.abort();
              expect((await running).status).toBe(503);
            }else if(result.kind==="finished"){
              expect(result.response.status).toBe(200);
              // Wait only between known finished scheduler calls; actual
              // account/job admission and inbox due time remain authoritative.
              await sleep(200);
            }else{
              throw Error("cancelled read admission deadline elapsed");
            }
          }finally{
            if(timer)clearTimeout(timer);
            controller.abort();await running;
          }
        }
        expect(admitted).toBe(true);expect(authority.readCount(pendingRef,"payment")).toBe(readBefore);
        expect(await count("purchase_receipts")).toBe(beforePending);
        console.log("cancelled an actually admitted provider read after",sweeps,"scheduler calls");
        await snapshot("cancelled_inflight_read");
      });
      await phase("revoked credential fence",async()=>{
        // Disable the pinned test credential using its separate restricted worker.
        // Verified account claims or raw events cannot restore its eligibility.
        const credentialPool=new Pool({connectionString:url(roles.credentialWorker),max:1});ownedPools.push(credentialPool);
        const revoked=await credentialPool.query(`UPDATE ${schema}.credential_versions SET revoked_at=clock_timestamp() WHERE project_id=$1 AND environment='test' AND account_id=$2 AND version=1 AND purpose='api' AND revoked_at IS NULL`,[projectId,accountId]);
        expect(revoked.rowCount).toBe(1);
        const beforeDenied=providerCalls;
        authority.permitCapture(pendingRef,pendingOrder.quote.totalMinor,"USD");authority.capture(pendingRef);
        const credentialEventId="evt_revoked_credential_"+id();
        expect((await event(authority.paymentEvent(pendingRef,credentialEventId))).status).toBe(200);
        await awaitEffect(async()=>Number((await runtimePool.query(`SELECT attempts FROM ${schema}.webhook_events WHERE project_id=$1 AND event_id=$2`,[projectId,credentialEventId])).rows[0]?.attempts)>0,"revoked credential inbox admission");
        expect(providerCalls).toBe(beforeDenied);expect(await count("purchase_receipts")).toBe(beforePending);
        const pendingCredential=(await runtimePool.query(`SELECT state FROM ${schema}.webhook_events WHERE project_id=$1 AND event_id=$2`,[projectId,credentialEventId])).rows[0]?.state;
        expect(["pending","claimed","failed","review"]).toContain(pendingCredential);
        await snapshot("cancelled_read_and_revoked_credential");
      });
    }
    // Every mode must complete all exact durable notifications before a
    // deliberately invalidated readiness epoch. No unexplained backlog.
    await assertAllNotices("before_restore_fence");
    // Restore failure invalidates old epoch without manufacturing readiness.
    const beforeRestore=providerCalls;const abort=new AbortController();abort.abort();
    await expect(ownerRuntime.privacy!.restore(async()=>{throw Error("unexpected import");},abort.signal)).rejects.toBeDefined();
    expect((await scheduledGet()).status).toBe(503);expect(providerCalls).toBe(beforeRestore);expect(await count("hook_deliveries","state<>'delivered'")).toBe(0);await snapshot("restore_fenced");
    if(failures.length)throw new AggregateError(failures,"Option A independent negative phases failed");
  }catch(e){primaryError=e;throw e;}finally{
    globalThis.fetch=originalFetch;
    if(oldCron===undefined)delete process.env.RQXP_CRON_SECRET;else process.env.RQXP_CRON_SECRET=oldCron;
    if(oldScheduled===undefined)delete process.env.CRON_SECRET;else process.env.CRON_SECRET=oldScheduled;
    const errors:unknown[]=[];
    const close=async(f:()=>Promise<unknown>)=>{try{await f();}catch(e){errors.push(e);console.error("cleanup step failed",e instanceof Error?e.name:"unknown",typeof (e as {code?:unknown})?.code==="string"?(e as {code:string}).code:"");}};
    if(shop)await close(()=>shop!.close());
    if(ownerRuntime)await close(()=>ownerRuntime!.close());
    for(const db of dbs)await close(()=>db.close());
    for(const pool of ownedPools)await close(()=>pool.end());
    await close(async()=>{
      // Pool close must complete before stopping the isolated container.
      const deadline=Date.now()+5000;let active=-1;
      do {active=Number((await h.client.query("SELECT count(*)::int n FROM pg_stat_activity WHERE usename=ANY($1) AND pid<>pg_backend_pid()",[[...Object.values(roles).slice(0,5),"rqxp_operator","rqxp_journal"]])).rows[0]!.n);if(active===0)break;await sleep(50);}while(Date.now()<deadline);
      expect(active).toBe(0);console.log("cleanup: zero fixture database sessions");
    });
    await close(()=>h.stop());rmSync(dir,{recursive:true,force:true});console.log("cleanup: private stores removed; fixture container stop attempted");
    if(errors.length&&!primaryError)throw Error("Option A cleanup failed ("+errors.length+" steps)");
  }
},900000);
