import { createHash } from "node:crypto";
import { constants,openSync,fstatSync,readFileSync,closeSync,realpathSync,lstatSync } from "node:fs";
import { dirname,isAbsolute,resolve } from "node:path";
import { networkInterfaces } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { sql } from "kysely";
import { OperationsAuthorityStore,type AuthorityStorePaths,type OperatorGrant,actionPermission } from "../../infra/database/operations-authority";
import { record,type Intent,type Payload } from "../../infra/database/operations-protocol";
import { startOperationsTransport,type CheckoutSocketAccess,type OperationsEndpoint } from "./local-transport";
import { createAuthenticatedHandler } from "./authenticated-handler";
import { bound } from "./installed-host";
import { validateOperation } from "./target";
import { doctorInstallation } from "./installation";
import { createDatabaseClient,type DatabaseClient } from "../../infra/database/client";
import type { DatabaseSchema,JsonValue } from "../../infra/database/schema";
import { generateUuidV7 } from "../../infra/database/uuid";
import { runTransaction } from "../../infra/database/transaction";
import { parseConfig,assertAllowedDestination } from "../../foundation/config";
import { resolveCredential } from "../../infra/vault/credentials";
import type { CredentialEvidence,MerchantBinding } from "../../infra/vault/eligibility";
import { stripe,STRIPE_API_VERSION } from "../../infra/providers/stripe";
import { validateTerms } from "../../domain/checkout/orders";
import { checkoutCapabilityDigest } from "../../orchestration/reconciliation/status";
import { slice2Runtime } from "../http/webhooks/runtime";
import type { InstalledPrivacyDependencies } from "../../orchestration/privacy/installed";
import type { CheckoutApproval,ProviderAccount } from "../../types";
import { createCheckoutStart } from "../hosted-checkout/start";
import type { checkoutBinding } from "../hosted-checkout/config";
import { RooqxError } from "../../foundation/errors";

declare const CORE_OPERATIONS_VERSION:string;
const denied=():Payload=>({status:"denied"});
const unavailable=():Payload=>({status:"unavailable"});
const fail=():never=>{throw new RooqxError("UNSUPPORTED_CAPABILITY");};
const digest=(v:string)=>createHash("sha256").update(v).digest("hex");
const attemptKey=(g:OperatorGrant,attempt:string)=>digest(JSON.stringify([g.projectId,g.accountId,attempt]));
const uuid=z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const opaque=z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
const hash=z.string().regex(/^[a-f0-9]{64}$/);
const minor=z.string().regex(/^[1-9][0-9]{0,15}$/);
/** Bounded scheduler page; cursor is scheduling only, never payment authority.
 * Each eligible original attempt remains discoverable after wrap, even if its
 * terminal state is followed by a late signed inbox or recipient effect. */
export async function installedRecoveryPage(t:import("../../domain/checkout/orders").CheckoutTx,
  owner:OperationsAuthorityStore,g:OperatorGrant,permission:ReturnType<typeof actionPermission>,limit=100){
  if(!Number.isInteger(limit)||limit<1||limit>100)return fail();
  const stream="checkout:eligible:"+digest(g.installationId);
  const key={project_id:g.projectId,environment:"test" as const,account_id:g.accountId,stream};
  // Serialize cursor writers in existing scoped cursor row; no provider I/O.
  await t.db.insertInto("recovery_cursors").values({id:generateUuidV7(),...key,cursor_value:null,watermark:null})
    .onConflict(c=>c.columns(["project_id","environment","account_id","stream"]).doNothing()).execute();
  const row=await t.db.selectFrom("recovery_cursors").select("cursor_value")
    .where("project_id","=",g.projectId).where("environment","=","test").where("account_id","=",g.accountId)
    .where("stream","=",stream).forUpdate().executeTakeFirstOrThrow();
  const cursor=row.cursor_value;
  if(cursor!==null&&!uuid.safeParse(cursor).success)return fail();
  const read=async(after:string|null)=>sql<{id:string;reference:string;request_key:string|null;credential_version:number|null;external_ref:string;facts:unknown;fact_key:string}>`
    SELECT a.id,a.reference,a.request_key,a.credential_version,o.external_ref,e.facts,e.fact_key
    FROM provider_transactions a JOIN payments p ON p.attempt_id=a.id AND p.project_id=a.project_id
      AND p.environment=a.environment AND p.account_id=a.account_id AND p.customer_id=a.customer_id
    JOIN payment_events e ON e.payment_id=p.id AND e.project_id=p.project_id AND e.environment=p.environment
      AND e.account_id=p.account_id AND e.customer_id=p.customer_id AND e.kind='checkout_dispatch'
    JOIN orders o ON o.id=p.order_id AND o.project_id=p.project_id AND o.environment=p.environment AND o.customer_id=p.customer_id
    WHERE a.project_id=${g.projectId} AND a.environment='test' AND a.account_id=${g.accountId}
      AND (${after}::uuid IS NULL OR a.id>${after}::uuid)
      AND (
        (a.state IN ('sending','usable','uncertain','review','superseded')
          AND (coalesce(a.next_reconcile_at,a.created_at)<=statement_timestamp()
            OR coalesce(a.sent_at,a.created_at)+interval '72 hours'<=statement_timestamp()))
        OR (p.status IN ('pending','processing','uncertain','quarantined') AND coalesce(p.next_reconcile_at,p.created_at)<=statement_timestamp())
        OR EXISTS(SELECT 1 FROM webhook_events w WHERE w.project_id=a.project_id AND w.environment=a.environment AND w.account_id=a.account_id
          AND w.kind='payment' AND ((w.state IN ('pending','failed') AND coalesce(w.next_reconcile_at,w.created_at)<=statement_timestamp())
            OR (w.state='claimed' AND coalesce(w.lease_until,w.created_at)<=statement_timestamp()))
          AND (w.resource_ref=a.reference OR w.envelope->'hints'->0->'ids'->>'session'=a.remote_session_id
            OR w.envelope->'hints'->0->'ids'->>'intent'=a.remote_intent_id))
        OR EXISTS(SELECT 1 FROM adjustment_cases c WHERE c.project_id=p.project_id AND c.environment=p.environment AND c.account_id=p.account_id
          AND c.payment_id=p.id AND c.state IN ('open','review') AND c.resolution IS NULL
          AND (coalesce(c.next_reconcile_at,c.created_at)<=statement_timestamp() OR c.deadline<=statement_timestamp())
          AND (c.kind='payment_read_review' OR EXISTS(SELECT 1 FROM payment_events ce WHERE ce.project_id=c.project_id AND ce.environment=c.environment
            AND ce.account_id=c.account_id AND ce.payment_id=c.payment_id AND ce.case_id=c.id AND ce.kind IN ('quarantined','capture_observed') AND ce.refund_id IS NULL)))
        OR EXISTS(SELECT 1 FROM hook_deliveries h WHERE h.project_id=p.project_id AND h.environment=p.environment AND h.destination='sdk'
          AND ((h.state IN ('pending','failed') AND coalesce(h.next_reconcile_at,h.created_at)<=statement_timestamp())
            OR (h.state='claimed' AND coalesce(h.lease_until,h.created_at)<=statement_timestamp())) AND
          (h.event_key='payment-read-review:'||a.id::text OR EXISTS(SELECT 1 FROM purchase_receipts r WHERE r.project_id=p.project_id
            AND r.environment=p.environment AND r.payment_id=p.id AND r.id=h.receipt_id)
            OR EXISTS(SELECT 1 FROM adjustment_cases c WHERE c.project_id=p.project_id AND c.environment=p.environment AND c.payment_id=p.id
              AND (h.event_key='case:'||c.id::text OR h.event_key='case-review-overdue:'||c.id::text)
              AND (c.kind='payment_read_review' OR EXISTS(SELECT 1 FROM payment_events ce WHERE ce.project_id=c.project_id AND ce.environment=c.environment
                AND ce.account_id=c.account_id AND ce.payment_id=c.payment_id AND ce.case_id=c.id AND ce.kind IN ('quarantined','capture_observed') AND ce.refund_id IS NULL)))))
      ) AND e.fact_key='["checkout_dispatch",1,"'||a.id::text||'"]'
    ORDER BY a.id LIMIT ${limit}`.execute(t.db);
  let rows=(await read(cursor)).rows;
  if(!rows.length&&cursor!==null)rows=(await read(null)).rows;
  await t.db.updateTable("recovery_cursors").set({cursor_value:rows.at(-1)?.id??null})
    .where("project_id","=",g.projectId).where("environment","=","test").where("account_id","=",g.accountId).where("stream","=",stream).execute();
  const ids=new Set<string>();
  for(const row of rows){
    const f=record(row.facts);
    if(!f||f.version!==1||typeof f.digest!=="string"||!hash.safeParse(f.digest).success||
      f.operationId!==row.id||f.requestKey!==row.reference||row.request_key!==row.reference||
      f.credentialVersion!==row.credential_version||row.fact_key!==JSON.stringify(["checkout_dispatch",1,row.id])||
      owner.value(g,permission,"checkout.send",attemptKey(g,row.id))!==f.digest||
      !owner.hasCheckoutOrder(g,permission,row.external_ref,row.id,f.digest))continue;
    ids.add(row.id);
  }
  return [...ids];
}
const qualification=z.strictObject({
  projectId:uuid,installationId:opaque,readinessNonce:uuid,accountId:uuid,merchantRef:z.string().regex(/^acct_[A-Za-z0-9_]+$/),
  environment:z.literal("test"),provider:z.literal("stripe"),apiVersion:z.literal(STRIPE_API_VERSION),method:z.literal("card"),
  region:z.literal("US"),currency:z.literal("USD"),credentialVersion:z.number().int().positive(),signingVersion:z.number().int().positive(),
  credentialSource:z.literal("environment"),apiDigest:hash,signingDigest:hash,checkoutKeyDigest:hash,tempKeyDigest:hash,
  binding:opaque,restoreEpoch:z.number().int().positive(),validUntil:z.iso.datetime(),minMinor:minor,maxMinor:minor,appOrigin:z.string(),
  qualificationRef:opaque,offlineOnly:z.literal(true)
});
const approvedOrder=z.strictObject({
  projectId:uuid,environment:z.literal("test"),customerId:uuid,orderReference:opaque,orderRevision:z.literal(1),actorId:opaque,commandKey:opaque,
  mode:z.literal("payment"),amountMinor:minor,currency:z.literal("USD"),terms:z.record(z.string(),z.unknown()),
  reservationExpiresAt:z.union([z.iso.datetime(),z.null()]),account:z.strictObject({provider:z.literal("stripe"),accountId:uuid,merchantRef:opaque}),
  successUrl:z.string().max(512),cancelUrl:z.string().max(512),presentation:z.enum(["hosted_page","custom","redirect"]),
  remoteCustomerId:z.string().regex(/^cus_[A-Za-z0-9_]{1,120}$/),productName:z.string().min(1).max(100),validUntil:z.iso.datetime(),
  qualificationRef:opaque
});
type Qualification=z.infer<typeof qualification>;
type CheckoutIntent=Extract<Intent,{action:`checkout.${string}`}>;
import type { InstalledCheckoutSource } from "./installed-checkout-contract";
/** Offline qualification cannot silently become official sandbox traffic.
 * The owner process must reside in a loopback-only network namespace. A future
 * independently reviewed real rail needs a separate qualification policy. */
function offlineNetwork(){
  try{return Object.keys(networkInterfaces()).length===1&&Object.hasOwn(networkInterfaces(),"lo")&&
    readFileSync("/proc/net/route","utf8").trim().split("\n").length===1&&
    readFileSync("/proc/net/ipv6_route","utf8").trim().split("\n").every(line=>!line.trim()||line.trim().endsWith("lo"));}
  catch{return false;}
}
function readPrivate(path:string):string{
  if(!isAbsolute(path)||resolve(path)!==path||realpathSync(path)!==path)throw Error("credential path");
  const parent=lstatSync(dirname(path));if(parent.uid!==process.getuid?.()||(parent.mode&0o077)!==0)throw Error("credential directory");
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{const s=fstatSync(fd);if(!s.isFile()||s.uid!==process.getuid?.()||s.nlink!==1||(s.mode&0o077)!==0||s.size<1||s.size>8192)throw Error("credential identity");
    const raw=readFileSync(fd,"utf8");if(/[\r\n]/.test(raw)||Buffer.byteLength(raw)!==s.size)throw Error("credential format");return raw;
  }finally{closeSync(fd);}
}
function proof(g:OperatorGrant,q:Qualification,purpose:"api"|"signing"):CredentialEvidence{
  return {binding:merchant(g),purpose,source:"environment",version:purpose==="api"?q.credentialVersion:q.signingVersion,status:"verified"};
}
function merchant(g:OperatorGrant):MerchantBinding{return {projectId:g.projectId,environment:"test",accountId:g.accountId,provider:"stripe",merchantRef:g.merchantRef};}
function account(g:OperatorGrant):ProviderAccount{return {accountId:g.accountId,provider:"stripe",merchantRef:g.merchantRef};}

/** A dedicated authenticated owner host; unlike general operations, this
 * endpoint must be accessible by a distinct unprivileged runtime UID. */
export async function startInstalledCheckoutHost(endpoint:OperationsEndpoint,access:CheckoutSocketAccess,paths:AuthorityStorePaths,source:InstalledCheckoutSource):Promise<{close():Promise<void>}>{
  if(endpoint.version!==CORE_OPERATIONS_VERSION||process.getuid?.()!==access.ownerUid||access.ownerUid<=0||access.runtimeUid<=0||access.ownerUid===access.runtimeUid||
    source.installationId!==paths.installationId||
    !uuid.safeParse(source.projectId).success||!uuid.safeParse(source.readinessNonce).success||!offlineNetwork())throw Error("invalid checkout owner installation");
  const target=validateOperation(source.catalog,"runtimeConnectionUrl");
  const config=parseConfig({environment:"test",deployment:"deployed",database:target.url,schema:target.target.schema,
    appOrigin:source.appOrigin,allowedDestinations:source.allowedDestinations,checkout:{pullVerifyOnStatus:false},
    security:{checkoutSigningKey:source.checkoutSigningKey,tempDataEncryptionKey:source.tempDataEncryptionKey}},{});
  const database=createDatabaseClient<DatabaseSchema>({database:target.database,schema:target.target.schema,
    poolOptions:{maxConnections:4,connectionTimeoutMillis:5000,idleTimeoutMillis:5000,statementTimeoutMillis:5000,queryTimeoutMillis:7000}});
  const clients:DatabaseClient<DatabaseSchema>[]=[];
  const privacyClient=async(url:string,schema:string,role:string,sameDatabase:boolean)=>{
    const parsed=parseConfig({environment:"test",deployment:"local",database:url,schema},{});
    if(parsed.database.kind!=="url"||decodeURIComponent(new URL(url).username)!==role||
      (parsed.database.databaseName===target.target.databaseName)!==sameDatabase||
      [target.target.roles.owner,target.target.roles.runtime,target.target.roles.credentialWorker,target.target.roles.reporting].includes(role))return fail();
    const db=createDatabaseClient<DatabaseSchema>({database:parsed.database,schema,
      poolOptions:{maxConnections:1,connectionTimeoutMillis:5000,idleTimeoutMillis:5000,statementTimeoutMillis:5000,queryTimeoutMillis:7000}});
    clients.push(db);
    const verified=await runTransaction(db,{maxRetries:0},async t=>{
      const r=await sql<{login:string;safe:boolean}>`SELECT SESSION_USER::text AS login,NOT(rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls OR
        EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid)) AS safe FROM pg_roles r WHERE rolname=CURRENT_USER`.execute(t.db);
      return r.rows.length===1&&r.rows[0]?.login===role&&r.rows[0]?.safe===true;
    });
    if(verified.status!=="committed"||verified.cleanupFailed||!verified.value)return fail();
    return db;
  };
  const closeDatabases=async()=>{
    const results=await Promise.allSettled([database.close(),...clients.map(c=>c.close())]);
    if(results.some(r=>r.status==="rejected"))throw Error("checkout database closure unconfirmed");
  };
  let store:OperationsAuthorityStore|undefined;
  const stop=new AbortController();
  try{
    const privacy=source.privacy;
    if(new Set([target.target.roles.cleanup,privacy.operatorRole,privacy.journalRole]).size!==3)return fail();
    const privacyDeps:InstalledPrivacyDependencies={installationId:source.installationId,
      worker:await privacyClient(privacy.workerConnectionUrl,target.target.schema,target.target.roles.cleanup,true),
      operator:await privacyClient(privacy.operatorConnectionUrl,target.target.schema,privacy.operatorRole,true),
      journal:await privacyClient(privacy.journalConnectionUrl,privacy.journalSchema,privacy.journalRole,false),
      verify:privacy.verify,deliver:privacy.deliver};
    store=await OperationsAuthorityStore.open(paths);
    const owner=store;
    const dispatch=async(g:OperatorGrant,intent:CheckoutIntent,signal:AbortSignal):Promise<Payload>=>{
      // Fixed stage names only: no capability, approval, credentials, user IDs
      // or exception text are logged. The authenticated public reply stays masked.
      let phase="scope";
      try{
      const permission=actionPermission(intent.action),scope={projectId:g.projectId,environment:"test" as const};
      if(g.provider!=="stripe"||g.projectId!==source.projectId||g.installationId!==source.installationId||
        intent.projectId!==g.projectId||intent.installationId!==g.installationId||intent.readinessNonce!==source.readinessNonce){process.stderr.write("installed checkout denied phase=scope\n");return denied();}
      const current=()=>{
        const raw=qualification.safeParse(owner.approval(g,permission,"checkout.installation",source.installationId));
        if(!raw.success)return fail();
        const q=raw.data;
        if(q.projectId!==g.projectId||q.installationId!==g.installationId||q.readinessNonce!==source.readinessNonce||
          q.accountId!==g.accountId||q.merchantRef!==g.merchantRef||q.binding!==g.binding||q.restoreEpoch!==g.restoreEpoch||
          q.appOrigin!==config.appOrigin||Date.parse(q.validUntil)<=Date.now()||BigInt(q.minMinor)>BigInt(q.maxMinor)||
          q.checkoutKeyDigest!==digest(Buffer.from(source.checkoutSigningKey).toString("base64"))||q.tempKeyDigest!==digest(Buffer.from(source.tempDataEncryptionKey).toString("base64")))return fail();
        return q;
      };
      phase="qualification";
      const q=current();
      const active=()=>{try{return !signal.aborted&&offlineNetwork()&&isDeepStrictEqual(current(),q);}catch{return false;}};
      // External attestation is independent of local SQL readiness and the
      // control grant. Sample it after async lock/approval waits and at every
      // effect boundary; a mismatched or unavailable witness is not reusable.
      const witnessCurrent=async()=>{
        if(!active())return false;
        try{
          const w=record(await source.attest(g)),t=source.catalog.target;
          return !!w&&Object.keys(w).length===5&&w.binding===g.binding&&w.restoreEpoch===g.restoreEpoch&&
            w.databaseName===t.databaseName&&w.schema===t.schema&&w.runtimeRole===t.roles.runtime&&active();
        }catch{return false;}
      };
      const secret=(purpose:"api"|"signing")=>{
        if(!active())return fail();
        const key=readPrivate(purpose==="api"?source.apiSecretFile:source.signingSecretFile);
        if(digest(key)!==(purpose==="api"?q.apiDigest:q.signingDigest)||purpose==="api"&&!/^sk_test_[A-Za-z0-9_]+$/.test(key))return fail();
        return key;
      };
      phase="database-binding";
      if(!await bound({catalog:source.catalog,attest:source.attest,database},owner,g,permission,signal)){process.stderr.write("installed checkout unavailable phase=database-binding\n");return unavailable();}
      phase="installation-catalog";
      const installed=await doctorInstallation(source.catalog);if(installed.checks.some(c=>c.status!=="pass")||!active()){process.stderr.write("installed checkout unavailable phase=installation-catalog "+installed.checks.filter(c=>c.status!=="pass").map(c=>c.check+":"+c.status+":"+c.reason).join(",")+"\n");return unavailable();}
      const tx=async<T>(work:(t:import("../../domain/checkout/orders").CheckoutTx)=>Promise<T>):Promise<T>=>{
        const result=await runTransaction(database,{maxRetries:0},async t=>{
          if(!active())return fail();
          const r=await sql<{ready:boolean}>`SELECT ${sql.id(t.schema,"privacy_ready")}(${g.projectId}::uuid,'test',${g.installationId},${source.readinessNonce}::uuid,false,false) AS ready`.execute(t.db);
          if(r.rows[0]?.ready!==true)return fail();
          return work(t);
        });
        if(result.status!=="committed"||result.cleanupFailed||!active())return fail();
        return result.value;
      };
      const eligible=async()=>tx(async t=>{
        await resolveCredential(t,merchant(g),"api",[proof(g,q,"api")],q.credentialVersion);
        await resolveCredential(t,merchant(g),"signing",[proof(g,q,"signing")],q.signingVersion);
      });
      phase="credential-eligibility";await eligible();phase="credential-material";secret("api");secret("signing");
      const providerScope={provider:"stripe" as const,merchantRef:g.merchantRef,environment:"test" as const,apiVersion:STRIPE_API_VERSION};
      // Only a sweep needs an eligible inventory. Raw signed intake and
      // targeted checkout actions never depend on historical dispatch count.
      const ownedAttempts=intent.action==="checkout.reconcile"
        ?await tx(t=>installedRecoveryPage(t,owner,g,permission)): [];
      if(!await witnessCurrent())return unavailable();
      phase="recovery-composition";
      const runtime=slice2Runtime(database,{...scope,checkoutOwner:{accountId:g.accountId,installationId:g.installationId,attemptIds:ownedAttempts}},{
        policy:{destination:"sdk",assignee:"checkout_review"},paused:()=>!active(),privacy:privacyDeps,
        destinations:new Map([["sdk",source.recipient]]),
        resolvePayment:async(terms,budget)=>{
          if(!isDeepStrictEqual(terms.binding,merchant(g))||!terms.remoteCustomerId||terms.mode!=="payment"||terms.amount.currency!=="USD")return fail();
          await eligible();
          // Only the actual checkout dispatch owner fact permits this narrow
          // independent read resolver; old unrelated rails are left untouched.
          const fact=await tx(t=>t.db.selectFrom("payment_events as e").innerJoin("payments as p","p.id","e.payment_id")
            .innerJoin("provider_transactions as a","a.id","p.attempt_id").innerJoin("orders as o","o.id","p.order_id")
            .select(["e.facts","a.reference","a.request_key","a.credential_version","o.external_ref"])
            .where("e.project_id","=",g.projectId).where("e.environment","=","test").where("e.customer_id","=",terms.target.customerId)
            .where("e.account_id","=",g.accountId).where("p.order_id","=",terms.target.orderId).where("a.id","=",terms.target.attemptId)
            .where("a.session_id","=",terms.target.sessionId).where("e.kind","=","checkout_dispatch")
            .where("e.fact_key","=",JSON.stringify(["checkout_dispatch",1,terms.target.attemptId])).executeTakeFirst());
          const wire=fact?.facts as Record<string,unknown>|undefined;
          if(!fact||!wire||wire.version!==1||typeof wire.digest!=="string"||!hash.safeParse(wire.digest).success||
            wire.operationId!==terms.target.attemptId||wire.requestKey!==terms.reference||fact.reference!==terms.reference||fact.request_key!==terms.reference||
            wire.credentialVersion!==fact.credential_version||owner.value(g,"checkout:reconcile","checkout.send",attemptKey(g,terms.target.attemptId))!==wire.digest||
            !owner.hasCheckoutOrder(g,"checkout:reconcile",fact.external_ref,terms.target.attemptId,wire.digest))return fail();
          if(!await witnessCurrent())return fail();
          const adapter=stripe({scope:providerScope,capabilities:[{operation:"verifyPayment",region:"US",method:"card",currency:"USD",
            minMinor:BigInt(q.minMinor),maxMinor:BigInt(q.maxMinor),apiVersion:STRIPE_API_VERSION,endpoints:[{method:"GET",path:"/v1/checkout/sessions/:id"},{method:"GET",path:"/v1/payment_intents/:id"}]}],
            credential:{scope:providerScope,readSecret:()=>secret("api")},webhookVersion:STRIPE_API_VERSION,readWebhookSecret:()=>secret("signing"),
            authorize:request=>active()?{request,terms:{customerId:terms.remoteCustomerId!},deadlineMs:budget.deadline,signal:budget.signal}:undefined});
          return {scope:providerScope,region:"US",method:"card",verifyPayment:async request=>{
            if(!await witnessCurrent())return fail();
            const observed=await adapter.verifyPayment(request);
            if(!await witnessCurrent())return fail();
            return observed;
          }};
        }
      });
      try{
        phase="privacy-activation";await runtime.privacy!.activate(source.readinessNonce);
        if(!await runtime.privacy!.ready()||!await witnessCurrent()){process.stderr.write("installed checkout unavailable phase=privacy-readiness\n");return unavailable();}
        if(intent.action==="checkout.ready")return {status:"ok"};
        if(intent.action==="checkout.reconcile"){if(!await witnessCurrent())return unavailable();return {status:"ok",checkoutRecovery:await runtime.reconcile(signal)};}
        if(intent.action==="checkout.webhook"){
          const adapter=stripe({scope:providerScope,capabilities:[],credential:{scope:providerScope,readSecret:()=>secret("api")},
            webhookVersion:STRIPE_API_VERSION,readWebhookSecret:()=>secret("signing"),authorize:()=>undefined});
          const handle=runtime.webhook({binding:merchant(g),adapter,admit:witnessCurrent});
          const response=await handle(new Request(config.appOrigin+"/api/pay/webhooks/stripe",{method:"POST",headers:{"stripe-signature":intent.signature},
            body:Buffer.from(intent.body,"base64"),signal}));
          return {status:"ok",checkoutWebhookStatus:response.status};
        }
        phase="capability-lookup";const capability=checkoutCapabilityDigest(intent.token);if(!capability)return denied();
        const found=await tx(async t=>t.db.selectFrom("checkout_tokens as k").innerJoin("checkout_sessions as s",j=>j.onRef("s.id","=","k.session_id")
          .onRef("s.project_id","=","k.project_id").onRef("s.environment","=","k.environment"))
          .innerJoin("orders as o",j=>j.onRef("o.id","=","s.order_id").onRef("o.project_id","=","s.project_id").onRef("o.environment","=","s.environment"))
          .innerJoin("order_revisions as v",j=>j.onRef("v.id","=","s.revision_id").onRef("v.project_id","=","s.project_id").onRef("v.environment","=","s.environment"))
          .innerJoin("customer_provider_links as l",j=>j.onRef("l.customer_id","=","s.customer_id").onRef("l.project_id","=","s.project_id").onRef("l.environment","=","s.environment"))
          .select(["s.id as sessionId","s.customer_id as customerId","o.external_ref as orderReference","v.terms_hash as termsHash","l.remote_id as remoteCustomer"])
          .where("l.account_id","=",g.accountId)
          .where("k.project_id","=",g.projectId).where("k.environment","=","test").where("k.token_hash","=",capability).executeTakeFirst());
        if(!found)return denied();
        const order=()=>{
          const parsed=approvedOrder.safeParse(owner.approval(g,permission,"checkout.order",found.orderReference));
          if(!parsed.success)return fail();
          const a=parsed.data;
          if(a.projectId!==g.projectId||a.customerId!==found.customerId||a.orderReference!==found.orderReference||
            a.qualificationRef!==q.qualificationRef||!isDeepStrictEqual(a.account,account(g))||a.remoteCustomerId!==found.remoteCustomer||Date.parse(a.validUntil)<=Date.now()||
            BigInt(a.amountMinor)<BigInt(q.minMinor)||BigInt(a.amountMinor)>BigInt(q.maxMinor)||Array.isArray(a.terms.lineItems))return fail();
          const success=assertAllowedDestination(config,a.successUrl),cancel=assertAllowedDestination(config,a.cancelUrl);
          const policyRef=digest(JSON.stringify([g.accountId,"stripe",success,cancel,a.presentation]));
          if(Object.hasOwn(a.terms,"policyRef")||validateTerms({mode:"payment",amountMinor:BigInt(a.amountMinor),currency:"USD",
            terms:{...a.terms as Record<string,JsonValue>,policyRef},...(a.reservationExpiresAt?{reservationExpiresAt:new Date(a.reservationExpiresAt)}:{})}).hash!==found.termsHash)return fail();
          return a;
        };
        phase="order-approval";const a=order();
        const still=()=>{try{return active()&&isDeepStrictEqual(order(),a);}catch{return false;}};
        const binding:NonNullable<ReturnType<typeof checkoutBinding>>={
          brand:"Rooqx Pay",qualification:{account:account(g),credentialVersion:q.credentialVersion,credentialSource:"environment",
            credentialEvidence:{binding:{...account(g),projectId:g.projectId,environment:"test"},purpose:"api",version:q.credentialVersion,source:"environment",status:"verified"},
            method:"card",region:"US",apiVersion:STRIPE_API_VERSION,currency:"USD",minMinor:q.minMinor,maxMinor:q.maxMinor,validUntil:new Date(Math.min(Date.parse(q.validUntil),Date.parse(a.validUntil))).toISOString(),
            origins:["https://checkout.stripe.com"],endpoints:[{method:"POST",path:"/v1/checkout/sessions"}]},
          withApproval:async(lookup,use)=>{
            const r=await owner.fence(g,permission,async()=>{
              if(!await witnessCurrent()||!still()||lookup.projectId!==g.projectId||lookup.environment!=="test"||lookup.sessionId!==found.sessionId||
                lookup.customerId!==found.customerId||lookup.orderReference!==found.orderReference||lookup.orderRevision!==1)return fail();
              const approval:CheckoutApproval={...lookup,actorId:a.actorId,commandKey:a.commandKey,mode:a.mode,amountMinor:a.amountMinor,currency:"USD",
                terms:a.terms,reservationExpiresAt:a.reservationExpiresAt===null?null:new Date(a.reservationExpiresAt),
                account:a.account,successUrl:a.successUrl,cancelUrl:a.cancelUrl,presentation:a.presentation};
              await use(approval);return await witnessCurrent();
            });if(r!==true)return fail();
          },
          send:async()=>fail(), // Only the private installed Stripe dispatcher can send.
          isTempKeyActive:still,
          reserveNonce:async(fingerprint,nonce)=>still()&&owner.append(g,permission,"checkout.nonce",digest(fingerprint+":"+Buffer.from(nonce).toString("hex")),"reserved")
        };
        phase="checkout-service";const service=createCheckoutStart(config,scope,{installationId:g.installationId,readinessNonce:source.readinessNonce},binding,tx,stop.signal,
          {remoteCustomerId:a.remoteCustomerId,productName:a.productName,qualificationRef:q.qualificationRef,readApiSecret:()=>secret("api"),
            readSigningSecret:()=>secret("signing"),verifyWitness:witnessCurrent,
            recordResponse:(attempt,wire,sessionId,intentId)=>owner.value(g,permission,"checkout.send",attemptKey(g,attempt))===wire&&
              owner.hasCheckoutOrder(g,permission,found.orderReference,attempt,wire)&&
              owner.append(g,permission,"checkout.response",attemptKey(g,attempt),JSON.stringify([wire,sessionId,intentId??null])),
            reserveSend:(attempt,wire)=>still()&&
              // Independent logical-order reservation survives a restore that
              // loses the local attempt. Any partial journal commit is a safe
              // blocker, never permission to send again.
              owner.reserveCheckoutOrder(g,found.orderReference,attempt,wire)&&
              owner.append(g,"checkout:start","checkout.send",attemptKey(g,attempt),wire),
            hasSend:(attempt,wire)=>still()&&owner.value(g,permission,"checkout.send",attemptKey(g,attempt))===wire&&
              owner.hasCheckoutOrder(g,permission,found.orderReference,attempt,wire)});
        try{
          if(intent.action==="checkout.present")return {status:"ok",checkoutView:await service.presentation(intent.token)};
          return {status:"ok",checkoutStart:await service.start(intent.token,intent.presentation,intent.proof,signal)};
        }finally{service.close();}
      }finally{await runtime.close();}
      }catch(error){process.stderr.write("installed checkout failed phase="+phase+"\n");throw error;}
    };
    const authenticated=createAuthenticatedHandler(owner,async(g,r,signal)=>r.intent.action.startsWith("checkout.")?dispatch(g,r.intent as CheckoutIntent,signal):denied());
    const host=await startOperationsTransport(endpoint,async(peer,request,signal)=>{
      const result=await authenticated(peer,request,signal);
      if(result.status!=="ok")process.stderr.write("installed checkout owner unavailable status="+result.status+"\n");
      return result;
    },access);
    return {async close(){stop.abort();await host.close();try{await closeDatabases();}finally{owner.close();}}};
  }catch(e){try{await closeDatabases();}finally{store?.close();}throw e;}
}
