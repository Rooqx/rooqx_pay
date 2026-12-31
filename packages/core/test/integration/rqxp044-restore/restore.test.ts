import { test,expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { generateUuidV7 as id } from "../../../src/infra/database/uuid";
import { parseConfig,parseEncryptionKeys } from "../../../src/foundation/config";
import { createDatabaseClientFromConfig } from "../../../src/infra/database/client";
import type { DatabaseSchema } from "../../../src/infra/database/schema";
import { migrateInstallation } from "../../../src/interfaces/operations/installation";
import { resolveCustomer,bindProviderCustomer } from "../../../src/domain/customers";
import { createOrder,approveRevision,openCheckout } from "../../../src/domain/checkout/orders";
import { claimCheckout } from "../../../src/domain/checkout/attempts";
import { settleObservation, type VerifiedObservation } from "../../../src/domain/settlement";
import { reserveRefund,claimRefund,importRefundEvidence,observeRefund } from "../../../src/domain/refunds";
import { committed } from "../capacity-purchase-fixture";
import type { VerifiedRequester, SubjectScope } from "../../../src/orchestration/privacy/rights";
import { rightsBacklog, type PaymentFact } from "../../../src/orchestration/privacy/service";
import { assertProjection } from "./projection";
import { installedPrivacy } from "../../../src/orchestration/privacy/installed";
import { acquireLease,withFence,releaseLease, type RepairDb } from "../../../src/orchestration/reconciliation/leases";
import { pollHooks, type HookHandler } from "../../../src/orchestration/hooks";
import { standaloneSessions } from "../../../src/interfaces/admin/sessions";
import { registerMerchant,stageEnvironmentCredential,activateCredential,revokeCredential,resolveCredential } from "../../../src/infra/vault/credentials";
import type { MerchantBinding, CredentialEvidence } from "../../../src/infra/vault/eligibility";
import { sealSecret,useSecret, type VaultAuthority, type SecretContext } from "../../../src/infra/vault/cipher";
import { openDrill, sourceName,destinationName,journalName, type UserRole } from "./container";
import { DrillAuthority } from "./authority";

const schema="drill",journalSchema="journal";
const roles={owner:"drill_owner",runtime:"drill_runtime",credentialWorker:"drill_vault",reporting:"drill_report",cleanup:"drill_cleanup",reportingEnvironment:"test"} as const;
const policy={destination:"drill-recipient",assignee:"drill-review"};
const route={region:"US",method:"card",apiVersion:"2025-03-31.basil"} as const;
const metadata=()=>({id:id(),jurisdiction:"NG",dueAt:new Date(Date.now()+86400000),reviewerId:id(),copyRefs:[id()],recipientRefs:[id()],exceptionRefs:[]});
const signal=()=>new AbortController().signal;
const recoveryDeadline=()=>({deadline:Date.now()+30000,limit:10,signal:signal()});
/** Compare identities in memory and never expose even synthetic opaque IDs in logs. */
const sameLocal=(a:unknown,b:unknown)=>expect(JSON.stringify(a)===JSON.stringify(b)).toBe(true);

test.each(["clean","interrupted"] as const)("T30/T32 actual consistent backup, independent authority and restart (%s)",async mode=>{
  const started=performance.now();
  console.info(JSON.stringify({stage:"plan",mode,seed:"rqxp044-fixed-scenario-v1",testCustomers:2,liveCustomers:1,testOrders:2,liveFixtureOrders:1,
    rpoTargetMs:120000,rtoTargetMs:180000,alertOwner:"drill-incident-lead",rollback:"hold all outbound classes on missing or conflicting evidence"}));
  const h=await openDrill();
  const key=randomBytes(32),adminKey=randomBytes(32),master=randomBytes(32),salt=randomBytes(32);
  const beforeFetch=globalThis.fetch;
  let networkAttempts=0;
  globalThis.fetch=async()=>{networkAttempts++;throw Error("external network forbidden");};
  let failure:unknown;
  try{
    expect(await migrateInstallation({target:{databaseName:sourceName,schema,roles},ownerConnectionUrl:h.uri(sourceName,roles.owner)}))
      .toMatchObject({status:"applied",appliedCount:7,cleanupFailed:false});
    const projectId=(await h.root.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
    const scope={projectId,environment:"test" as const},installationId="drill-"+id();
    await h.root.query(`INSERT INTO ${schema}.privacy_scopes(project_id,environment,installation_id) VALUES($1,'test',$2),($1,'live',$2)`,[projectId,installationId]);
    await h.root.query(`GRANT USAGE ON SCHEMA ${schema} TO drill_operator;
      GRANT SELECT,UPDATE(mutex,ready,readiness_nonce) ON ${schema}.privacy_scopes TO drill_operator;
      GRANT SELECT,UPDATE(contact_ciphertext,scrubbed_at) ON ${schema}.customers TO drill_operator;
      GRANT SELECT ON ${schema}.payments TO drill_operator;
      GRANT SELECT,INSERT,UPDATE(outcome,export_facts) ON ${schema}.privacy_requests TO drill_operator;
      GRANT SELECT,INSERT,UPDATE(released_at,released_by) ON ${schema}.privacy_holds TO drill_operator;
      GRANT INSERT ON ${schema}.privacy_corrections TO drill_operator`);
    const journalOwner=await h.connect(journalName);
    await journalOwner.query(`CREATE SCHEMA ${journalSchema}; SET search_path TO ${journalSchema}`);
    await journalOwner.query(readFileSync(new URL("../../../src/infra/database/migrations/privacy-journal.sql",import.meta.url),"utf8"));
    await journalOwner.query("INSERT INTO privacy_journal_scopes VALUES($1,$2,'test'),($1,$2,'live')",[installationId,projectId]);
    await journalOwner.query(`GRANT USAGE ON SCHEMA ${journalSchema} TO drill_journal;
      GRANT SELECT ON privacy_journal_scopes TO drill_journal;
      GRANT SELECT,INSERT ON privacy_suppressions TO drill_journal`);
    const make=(database:typeof sourceName|typeof destinationName|typeof journalName,role:UserRole,s:string=schema)=>{
      const db=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",schema:s,database:h.uri(database,role)}));
      h.addCleanup(()=>db.close());return db;
    };
    const source=make(sourceName,roles.runtime),sourceVault=make(sourceName,roles.credentialWorker),
      sourceWorker=make(sourceName,roles.cleanup),sourceOperator=make(sourceName,"drill_operator"),
      journal=make(journalName,"drill_journal",journalSchema);
    const checkRole=await h.connect(sourceName,roles.runtime);
    expect((await checkRole.query(`SELECT current_user name,rolsuper,rolcreaterole,rolcreatedb,rolbypassrls,
       has_database_privilege(current_user,'${journalName}','CONNECT') AS journal,
       has_schema_privilege(current_user,'${schema}','CREATE') AS ddl FROM pg_roles WHERE rolname=current_user`)).rows[0])
      .toEqual({name:roles.runtime,rolsuper:false,rolcreaterole:false,rolcreatedb:false,rolbypassrls:false,journal:false,ddl:false});
    await expect(checkRole.query(`UPDATE ${schema}.privacy_scopes SET ready=true`)).rejects.toMatchObject({code:"42501"});
    await h.stopClient(checkRole);
    const customer=async(env:"test"|"live")=>{
      const s={projectId,environment:env},identity={externalId:id()};
      return committed(source,tx=>resolveCustomer(tx,s,identity,{scope:s,identity}));
    };
    const buyer=await customer("test"),held=await customer("test"),live=await customer("live");
    const subject={...scope,installationId,customerId:buyer.customerId},heldSubject={...subject,customerId:held.customerId};
    let actor:VerifiedRequester={...subject,requesterId:id(),operatorId:id(),permissions:["access","correct","erase","hold","release"]};
    // Independent fixture expectations are declared per approved request, not learned
    // from the protected export callback. Unexpected callbacks fail without logging facts.
    const expectedExports=new Map<string, {customerId:string;facts:readonly PaymentFact[]}>();
    const receipts=new Set<string>();
    let exportAttempts=0,failNextExport=false;
    const expectExport=(request:ReturnType<typeof metadata>,fact:PaymentFact)=>{
      expectedExports.set(request.id,{customerId:subject.customerId,facts:[fact]});
    };
    const dependencies=(worker:RepairDb,operator:RepairDb,j=journal)=>({installationId,worker,operator,journal:j,verify:async()=>actor,
      deliver:async(s:SubjectScope,request:string,facts:readonly PaymentFact[])=>{
        exportAttempts++;
        const expected=expectedExports.get(request);
        if(!expected || s.customerId!==expected.customerId || s.projectId!==scope.projectId ||
           s.environment!==scope.environment || s.installationId!==installationId)
          throw Error("unexpected export approval scope");
        assertProjection(facts,expected.facts);
        if(failNextExport){failNextExport=false;throw Error("synthetic protected handoff failure");}
        receipts.add(request);
      }});
    const originalPrivacy=installedPrivacy(source,scope,dependencies(sourceWorker,sourceOperator));
    const oldNonce=await originalPrivacy.restore(async()=>{},signal());
    expect(await originalPrivacy.ready()).toBe(true);
    await originalPrivacy.rights.correctContact(subject,metadata(),Buffer.from("synthetic-contact-original"));
    await originalPrivacy.rights.correctContact(subject,metadata(),Buffer.from("synthetic-contact-corrected"));
    const liveSubject={...subject,environment:"live" as const,customerId:live.customerId};
    actor={...actor,...liveSubject};
    const livePrivacy=installedPrivacy(source,liveSubject,dependencies(sourceWorker,sourceOperator));
    await livePrivacy.restore(async()=>{},signal());
    await livePrivacy.rights.correctContact(liveSubject,metadata(),Buffer.from("synthetic-contact-other-mode"));
    actor={...actor,...subject};
    actor={...actor,customerId:held.customerId};
    await originalPrivacy.rights.correctContact(heldSubject,metadata(),Buffer.from("synthetic-contact-held"));
    const currentHold=metadata();await originalPrivacy.rights.holdContact(heldSubject,currentHold,id(),new Date(Date.now()+86400000));
    expect(await originalPrivacy.rights.eraseContact(heldSubject,metadata())).toBe("held");
    actor={...actor,customerId:buyer.customerId};
    await expect(originalPrivacy.rights.access(heldSubject,metadata())).rejects.toThrow();
    await expect(originalPrivacy.rights.access({...subject,environment:"live",customerId:live.customerId},metadata())).rejects.toThrow();
    // Independent authority is not restored with the application's database.
    const authorityFile=join(h.dir,"provider-and-recipient.sqlite");
    let authority=new DrillAuthority(authorityFile,key);
    const binding:MerchantBinding={...scope,accountId:id(),provider:"stripe",merchantRef:"acct_"+id().replaceAll("-","")};
    const evidence=(purpose:string,version:number,status:CredentialEvidence["status"]="verified"):CredentialEvidence=>({binding,purpose,version,source:"environment",status});
    const credentialChange=(purpose:string,version:number,action:"stage"|"activate"|"revoke")=>({evidence:evidence(purpose,version,action==="revoke"?"revoked":"verified"),action,auditRef:id()});
    await committed(sourceVault,tx=>registerMerchant(tx,binding,evidence("api",1)));
    for(const purpose of ["api","signing"]){
      await committed(sourceVault,tx=>stageEnvironmentCredential(tx,binding,purpose,credentialChange(purpose,1,"stage")));
      await committed(sourceVault,tx=>activateCredential(tx,binding,purpose,credentialChange(purpose,1,"activate")));
    }
    // A separate live-labelled synthetic account has a genuine pending row. No
    // live provider is contacted; the protected test-scope projection must omit it.
    const liveBinding:MerchantBinding={...binding,environment:"live",accountId:id(),merchantRef:"acct_"+id().replaceAll("-","")};
    const liveEvidence:CredentialEvidence={binding:liveBinding,purpose:"api",version:1,source:"environment",status:"verified"};
    await committed(sourceVault,tx=>registerMerchant(tx,liveBinding,liveEvidence));
    await committed(sourceVault,tx=>stageEnvironmentCredential(tx,liveBinding,"api",{evidence:liveEvidence,action:"stage",auditRef:id()}));
    await committed(sourceVault,tx=>activateCredential(tx,liveBinding,"api",{evidence:liveEvidence,action:"activate",auditRef:id()}));
    const prepare=async(amount:bigint,customerId:string,selectedBinding=binding)=>{
      const purchaser={projectId,environment:selectedBinding.environment,customerId},remoteCustomerId="cus_"+id().replaceAll("-","");
      await committed(source,tx=>bindProviderCustomer(tx,purchaser,selectedBinding,remoteCustomerId,{customer:purchaser,binding:selectedBinding,remoteId:remoteCustomerId}));
      const orderId=await committed(source,tx=>createOrder(tx,purchaser,id()));
      const order={...purchaser,orderId};
      const revisionId=await committed(source,tx=>approveRevision(tx,order,{mode:"payment",amountMinor:amount,currency:"USD",terms:{features:["download"]}}));
      const sessionId=await committed(source,tx=>openCheckout(tx,order,revisionId,new Date(Date.now()+3600000)));
      const dispatch=await committed(source,tx=>claimCheckout(tx,{...order,sessionId,binding:selectedBinding,credentialVersion:1,route}));
      if(dispatch.kind!=="dispatch")throw Error("expected known committed dispatch");
      const terms={projectId,environment:selectedBinding.environment,accountId:selectedBinding.accountId,reference:dispatch.reference,revisionId,customerId,remoteCustomerId,amountMinor:amount.toString(),currency:"USD",attemptId:dispatch.claim.attemptId};
      // A live-mode fixture proves isolation only; do not admit it to the
      // independent synthetic provider, let alone dispatch externally.
      if(selectedBinding.environment==="test")authority.admit(dispatch.reference,terms);
      return {dispatch,terms};
    };
    // Use two distinct customers; binding remote customer identity twice would violate ownership.
    const purchase=await prepare(100n,buyer.customerId),late=await prepare(250n,held.customerId);
    const unrelated=await prepare(999n,live.customerId,liveBinding);
    const identityRows=async(db:typeof h.root)=>(await db.query<{id:string;environment:string;attempt_id:string;order_id:string;customer_id:string;account_id:string;revision_id:string;amount_minor:string;currency:string}>(`
      SELECT id,environment,attempt_id,order_id,customer_id,account_id,revision_id,amount_minor::text,currency
      FROM ${schema}.payments WHERE project_id=$1 ORDER BY id`,[projectId])).rows;
    const paymentSource=await identityRows(h.root);
    expect(paymentSource).toHaveLength(3);
    for(const p of [purchase,late,unrelated]){
      const found=paymentSource.find(row=>row.attempt_id===p.terms.attemptId);
      sameLocal(found&&[found.environment,found.order_id,found.customer_id,found.account_id,found.revision_id,found.amount_minor,found.currency],
        [p.terms.environment,p.dispatch.claim.orderId,p.terms.customerId,p.terms.accountId,p.terms.revisionId,p.terms.amountMinor,p.terms.currency]);
    }
    const confirm=(p:typeof purchase)=>authority.confirm(p.dispatch.reference,p.terms,{captureId:"ch_"+id().replaceAll("-",""),capturedAt:new Date().toISOString(),factKey:id(),correlationId:id()});
    type Capture=Extract<VerifiedObservation,{kind:"capture"}>;
    const recover=async(db:RepairDb,p:typeof purchase)=>{
      const fact=authority.read<{captureId:string;capturedAt:string;factKey:string;correlationId:string}>(p.dispatch.reference,p.terms);
      const observation:Capture={...fact,kind:"capture",capturedAt:new Date(fact.capturedAt),binding,customerId:p.terms.customerId,remoteCustomerId:p.terms.remoteCustomerId,
        reference:p.dispatch.reference,revisionId:p.terms.revisionId,mode:"payment",amountMinor:BigInt(p.terms.amountMinor),currency:"USD",
        source:"reconciliation",generation:p.dispatch.claim.generation,route};
      return committed(db,tx=>settleObservation(tx,p.dispatch.claim,observation,policy));
    };
    confirm(purchase);
    const paid=await recover(source,purchase);
    expect(paid.disposition).toBe("fulfilled");
    sameLocal(paid.paymentId,paymentSource.find(row=>row.attempt_id===purchase.terms.attemptId)?.id);
    const originalCapture=(await h.root.query(`SELECT capture_id FROM ${schema}.payments WHERE id=$1`,[paid.paymentId])).rows[0]!.capture_id;
    sameLocal(originalCapture,authority.read<{captureId:string}>(purchase.dispatch.reference,purchase.terms).captureId);
    const recipient:HookHandler=async delivery=>{
      const e=delivery.envelope as Record<string,unknown>;
      if(e.kind==="onPaymentSucceeded"){
        expect(e.orderId).toBeTypeOf("string");
        authority.fulfill(String(e.orderId),{receipt:delivery.receiptId,payment:e.paymentId,amount:e.amountMinor,currency:e.currency});
      }
      authority.deliver(delivery.eventKey,{delivery:delivery.deliveryKey,receipt:delivery.receiptId,
        kind:e.kind,payment:e.paymentId,refund:e.refundId??null,amount:e.amountMinor,currency:e.currency});
    };
    const poll=(db:RepairDb,paused:boolean)=>pollHooks(db,{...scope,...recoveryDeadline(),paused},new Map([[policy.destination,recipient]]));
    expect((await poll(source,false)).delivered).toBe(1);
    expect(authority.counts().receipts).toBe(1);
    const initialFact:PaymentFact={id:paid.paymentId,amount_minor:"100",currency:"USD",status:"succeeded",refund_status:"none",dispute_status:"none"};
    const access=metadata();expectExport(access,initialFact);
    await originalPrivacy.rights.access(subject,access);
    expect(exportAttempts).toBe(1);expect(receipts.size).toBe(1);expect(receipts.has(access.id)).toBe(true);
    // Failed protected delivery leaves the exact projection stored before the snapshot.
    const pendingExport=metadata();expectExport(pendingExport,initialFact);
    failNextExport=true;
    await expect(originalPrivacy.rights.access(subject,pendingExport)).rejects.toThrow();
    expect(exportAttempts).toBe(2);expect(receipts.has(pendingExport.id)).toBe(false);
    const readPending=async(db:typeof h.root)=>(await db.query<{outcome:string;customer_id:string;export_facts:unknown[]|null}>(`SELECT outcome,customer_id,export_facts FROM ${schema}.privacy_requests WHERE id=$1`,[pendingExport.id])).rows[0];
    const pendingBefore=await readPending(h.root);
    expect(pendingBefore?.outcome).toBe("pending");
    expect(pendingBefore?.customer_id===buyer.customerId).toBe(true);
    assertProjection(pendingBefore?.export_facts??[],[initialFact]);
    await originalPrivacy.rights.appendCorrection(subject,metadata(),paid.paymentId,id());
    const refundScope={...scope,customerId:buyer.customerId,paymentId:paid.paymentId};
    const refund=await committed(source,tx=>reserveRefund(tx,{...refundScope,businessKey:id(),currency:"USD",amountMinor:25n,actorRef:"drill",destination:policy.destination}));
    const refundClaim=await committed(source,tx=>claimRefund(tx,refundScope,refund.id));
    expect(refundClaim.kind).toBe("dispatch");
    if(refundClaim.kind!=="dispatch")throw Error("expected refund dispatch");
    const refundTerms={account:refund.account_id,capture:refundClaim.captureId,reference:refund.provider_ref,amount:"25",currency:"USD"};
    authority.admit(refund.provider_ref,refundTerms);
    // Preserve a genuine old job generation in the snapshot; do not edit clock or lease rows.
    const staleLease=await acquireLease(source,scope,"drill-old-worker",5000);expect(staleLease).not.toBeNull();
    const sessions=standaloneSessions(scope,installationId,oldNonce,"synthetic-admin",adminKey,1,"https://localhost");
    const session=await committed(source,async tx=>{expect(await sessions.current(tx)).toBe(true);const now=await tx.readClockTimestamp();return sessions.issue(tx,now,new Date(now.getTime()+3600000));});
    const oldRequest=new Request("https://localhost",{headers:{cookie:session.header.split(";")[0]!}});
    expect(await committed(source,async tx=>sessions.authenticate(tx,oldRequest,await tx.readClockTimestamp()))).not.toBeNull();
    const ctx:SecretContext={...binding,app:installationId,secretId:id(),purpose:"api",credentialVersion:1};
    let masterActive=true;
    const nonceRecords:{fingerprint:string;nonce:Buffer}[]=[];
    const vaultAuthority:VaultAuthority={masterStatus:v=>masterActive&&v===1?"active":"compromised",allowsSecret:()=>masterActive,reserveNonce:async(f,n)=>{
      nonceRecords.push({fingerprint:f,nonce:Buffer.from(n)});return authority.reserveNonce(f,n);
    }};
    const vault=parseEncryptionKeys({ENCRYPTION_KEY:master.toString("base64")});
    const encrypted=await sealSecret(vault,salt,ctx,Buffer.from("synthetic-master-test"),vaultAuthority);
    let consumed=false;useSecret(vault,salt,ctx,encrypted,vaultAuthority,()=>{consumed=true;});expect(consumed).toBe(true);

    // Pre-existing protected/eligible retention rows are part of the real snapshot.
    // Seed historical synthetic intervals at creation, not by changing a clock.
    const dueDiagnostic=id(),heldDiagnostic=id(),freshDiagnostic=id(),otherModeDiagnostic=id(),retentionHold=id();
    const fixtureOwner=await h.connect(sourceName,roles.owner);
    try{
      for(const [diagnostic,environment,expired] of [[dueDiagnostic,"test",true],[heldDiagnostic,"test",true],
        [freshDiagnostic,"test",false],[otherModeDiagnostic,"live",true]] as const){
        await fixtureOwner.query(`INSERT INTO ${schema}.privacy_diagnostics(id,project_id,environment,created_at,expires_at,approval_ref,ciphertext)
          VALUES($1,$2,$3,clock_timestamp()-interval '2 days',clock_timestamp()+CASE WHEN $4 THEN interval '-1 day' ELSE interval '1 day' END,$5,$6)`,
          [diagnostic,projectId,environment,expired,id(),Buffer.from("synthetic-retention-fixture")]);
      }
    }finally{await h.stopClient(fixtureOwner);}
    // The narrow trusted privacy operator has INSERT, not unrestricted cleanup.
    const holder=await h.connect(sourceName,"drill_operator");
    try{await holder.query(`INSERT INTO ${schema}.privacy_holds(id,project_id,environment,record_kind,record_id,owner_id,reason_ref,review_at)
      VALUES($1,$2,'test','diagnostic',$3,$4,$5,clock_timestamp()+interval '1 day')`,[retentionHold,projectId,heldDiagnostic,actor.operatorId,id()]);}
    finally{await h.stopClient(holder);}
    const stableFinancial=async(db:typeof h.root)=>({
      payments:await identityRows(db),
      receipts:(await db.query(`SELECT id,payment_id,order_id,customer_id FROM ${schema}.purchase_receipts WHERE project_id=$1 AND environment='test' ORDER BY id`,[projectId])).rows,
      grants:(await db.query(`SELECT id,receipt_id,payment_id,customer_id,feature_key FROM ${schema}.entitlement_grants WHERE project_id=$1 AND environment='test' ORDER BY id`,[projectId])).rows,
      hooks:(await db.query(`SELECT id,event_key,delivery_key,receipt_id,envelope FROM ${schema}.hook_deliveries WHERE project_id=$1 AND environment='test' ORDER BY id`,[projectId])).rows,
      refunds:(await db.query(`SELECT id,payment_id,customer_id,account_id,provider_ref,amount_minor::text,currency FROM ${schema}.refunds WHERE project_id=$1 AND environment='test' ORDER BY id`,[projectId])).rows
    });
    const sourceFinancial=await stableFinancial(h.root);
    expect(sourceFinancial.receipts).toHaveLength(1);expect(sourceFinancial.grants).toHaveLength(1);
    expect(sourceFinancial.hooks).toHaveLength(1);expect(sourceFinancial.refunds).toHaveLength(1);
    sameLocal(sourceFinancial.refunds[0]?.id,refund.id);
    const stableAudit=(await h.root.query<{id:string}>(`SELECT id FROM ${schema}.audit_logs WHERE project_id=$1 AND environment='test' ORDER BY id`,[projectId])).rows.map(r=>r.id);
    expect(stableAudit.length).toBeGreaterThan(0);
    const snapshotAt=Date.now(),snapshotStart=performance.now();
    await h.dump();
    console.info(JSON.stringify({stage:"consistent-snapshot",elapsedMs:Math.round(performance.now()-snapshotStart),restoredPendingOrders:1,existingReceipts:1,totalMinor:"100",currency:"USD"}));
    const lateProof=confirm(late);
    authority.confirm(refund.provider_ref,refundTerms,{remoteId:"re_"+id().replaceAll("-",""),factKey:id()});
    // Erasure and independent revocation occur strictly after the backup.
    const erase=metadata();expect(await originalPrivacy.rights.eraseContact(subject,erase)).toBe("scrubbed");
    // A hold decided after the backup exists only in independent operator
    // evidence until its authorized replay in the restored database.
    const postBackupHold=metadata(),postBackupReason=id(),postBackupReview=new Date(Date.now()+86400000);
    const holdDecision={request:{...postBackupHold,dueAt:postBackupHold.dueAt.toISOString()},reason:postBackupReason,reviewAt:postBackupReview.toISOString()};
    authority.recordDecision("post-backup-hold",holdDecision);
    actor={...actor,customerId:held.customerId};
    await originalPrivacy.rights.holdContact(heldSubject,postBackupHold,postBackupReason,postBackupReview);
    actor={...actor,customerId:buyer.customerId};
    const changes=["api","signing"].flatMap(purpose=>[credentialChange(purpose,1,"revoke"),credentialChange(purpose,2,"stage"),credentialChange(purpose,2,"activate")]);
    authority.recordDecision("credential-epochs",{changes});
    for(const change of changes) {
      const p=change.evidence.purpose;
      await committed(sourceVault,tx=>change.action==="revoke"?revokeCredential(tx,binding,p,change):change.action==="stage"?stageEnvironmentCredential(tx,binding,p,change):activateCredential(tx,binding,p,change));
    }
    masterActive=false;
    const oldAuthorityCount=authority.counts();
    // Close old actors and revoke old DB access before restoring. Never reconnect a writer to the old copy.
    await Promise.all([source.close(),sourceVault.close(),sourceWorker.close(),sourceOperator.close()]);
    await h.fenceSource();
    expect((await h.root.query("SELECT has_database_privilege($1,$2,'CONNECT') allowed",[roles.runtime,sourceName])).rows[0]?.allowed).toBe(false);
    await expect(committed(source,tx=>tx.db.selectFrom("payments").select("id").execute())).rejects.toThrow();
    // Closed-source query proves transport fencing only, not access epoch denial.
    const outageAt=Date.now(),restoreStarted=performance.now(),destRoot=await h.restore();
    console.info(JSON.stringify({stage:"database-restored",elapsedMs:Math.round(performance.now()-restoreStarted),backupAgeAtOutageMs:outageAt-snapshotAt}));
    const restoredFinancial=await stableFinancial(destRoot);
    sameLocal(restoredFinancial,sourceFinancial);
    const dest=make(destinationName,roles.runtime),destVault=make(destinationName,roles.credentialWorker),
      destWorker=make(destinationName,roles.cleanup),destOperator=make(destinationName,"drill_operator");
    let privacy=installedPrivacy(dest,scope,dependencies(destWorker,destOperator));
    await expect(privacy.activate(oldNonce)).rejects.toThrow();
    expect(await privacy.ready()).toBe(false);
    await expect(privacy.rights.access(subject,pendingExport)).rejects.toThrow();
    expect(exportAttempts).toBe(2);
    const pendingRestored=await readPending(destRoot);
    expect(pendingRestored?.outcome).toBe("pending");
    assertProjection(pendingRestored?.export_facts??[],[initialFact]);
    const contact=async(customerId:string)=>(await destRoot.query(`SELECT contact_ciphertext IS NULL AS cleared,scrubbed_at IS NOT NULL AS scrubbed FROM ${schema}.customers WHERE id=$1`,[customerId])).rows[0]!;
    expect(await contact(buyer.customerId)).toEqual({cleared:false,scrubbed:false});
    expect(await contact(held.customerId)).toEqual({cleared:false,scrubbed:false});
    // Incomplete journal must prevent readiness. An absent schema is a real missing binding.
    const absent=make(journalName,"drill_journal","missing_journal");
    const missing=installedPrivacy(dest,scope,dependencies(destWorker,destOperator,absent));
    await expect(missing.restore(async()=>{},signal())).rejects.toThrow();
    expect(await missing.ready()).toBe(false);
    // The durable journal contains an erased-but-held identity: forbid opening until lawful release.
    await expect(privacy.restore(async()=>{
      const decision=authority.readDecision<typeof holdDecision>("post-backup-hold");
      actor={...actor,customerId:held.customerId};
      try {await privacy.rights.holdContact(heldSubject,{...decision.request,dueAt:new Date(decision.request.dueAt)},decision.reason,new Date(decision.reviewAt));}
      finally{actor={...actor,customerId:buyer.customerId};}
    },signal())).rejects.toThrow();
    expect(await privacy.ready()).toBe(false);
    expect((await destRoot.query(`SELECT count(*)::int n FROM ${schema}.privacy_holds WHERE record_id=$1 AND released_at IS NULL`,[held.customerId])).rows[0]?.n).toBe(2);
    expect(await contact(held.customerId)).toEqual({cleared:false,scrubbed:false});
    actor={...actor,customerId:held.customerId};
    await privacy.rights.releaseContact(heldSubject,metadata(),currentHold.id);
    expect(await contact(held.customerId)).toEqual({cleared:false,scrubbed:false});
    await privacy.rights.releaseContact(heldSubject,metadata(),authority.readDecision<typeof holdDecision>("post-backup-hold").request.id);
    actor={...actor,customerId:buyer.customerId};
    if(mode==="interrupted"){
      const controller=new AbortController();
      await expect(privacy.restore(async()=>{controller.abort();},controller.signal)).rejects.toThrow();
      expect(await privacy.ready()).toBe(false);
      // Recreate the in-memory orchestrator and reopen the surviving independent journal.
      privacy=installedPrivacy(dest,scope,dependencies(destWorker,destOperator));
      authority=new DrillAuthority(authorityFile,key);
    }
    const firstNonce=await privacy.restore(async()=>{},signal());
    expect(firstNonce).not.toBe(oldNonce);expect(await privacy.ready()).toBe(true);
    // This actor is actually active on the restored database, not attached to a
    // closed source pool. Pause at host verification, rotate the restored epoch,
    // then resume its exact saved request and prove the protected callback never runs.
    let enter!:()=>void,resume!:()=>void;
    const entered=new Promise<void>(resolve=>{enter=resolve;});
    const resumed=new Promise<void>(resolve=>{resume=resolve;});
    const staleExportActor=installedPrivacy(dest,scope,{...dependencies(destWorker,destOperator),
      verify:async()=>{enter();await resumed;return actor;}});
    await staleExportActor.activate(firstNonce);expect(await staleExportActor.ready()).toBe(true);
    const staleResult=staleExportActor.rights.access(subject,pendingExport).then(()=>false,()=>true);
    await Promise.race([entered,staleResult.then(()=>{throw Error("stale export did not reach verifier");})]);
    let newNonce:string;
    try{newNonce=await privacy.restore(async()=>{},signal());}
    finally{resume();}
    expect(newNonce).not.toBe(firstNonce);
    expect(await staleResult).toBe(true);
    expect(await staleExportActor.ready()).toBe(false);
    await expect(staleExportActor.rights.access(subject,pendingExport)).rejects.toThrow();
    expect(exportAttempts).toBe(2);
    expect(receipts.has(pendingExport.id)).toBe(false);
    const stillPending=await readPending(destRoot);
    expect(stillPending?.outcome).toBe("pending");
    assertProjection(stillPending?.export_facts??[],[initialFact]);
    expect(await privacy.ready()).toBe(true);
    expect(await contact(buyer.customerId)).toEqual({cleared:true,scrubbed:true});
    expect(await contact(held.customerId)).toEqual({cleared:true,scrubbed:true});
    expect(await contact(live.customerId)).toEqual({cleared:false,scrubbed:false});
    await expect(privacy.rights.correctContact(subject,metadata(),Buffer.from("synthetic-contact-return"))).rejects.toThrow();
    const peer=installedPrivacy(dest,scope,dependencies(destWorker,destOperator));
    await expect(peer.activate(oldNonce)).rejects.toThrow();expect(await peer.ready()).toBe(false);
    await expect(peer.rights.access(subject,pendingExport)).rejects.toThrow();
    expect(exportAttempts).toBe(2);
    expect((await rightsBacklog(destOperator,{...scope,installationId},signal())).remaining).toBe(1);
    // Rotate independent key and credential evidence before any provider reads/dispatch.
    await expect(committed(dest,tx=>resolveCredential(tx,binding,"api",[evidence("api",1,"revoked")],1))).rejects.toThrow();
    let keyConsumed=false;
    expect(()=>useSecret(parseEncryptionKeys({}),salt,ctx,encrypted,{...vaultAuthority,masterStatus:()=>"active",allowsSecret:()=>true},()=>{keyConsumed=true;})).toThrow();
    expect(()=>useSecret(vault,salt,ctx,encrypted,vaultAuthority,()=>{keyConsumed=true;})).toThrow();
    expect(keyConsumed).toBe(false);
    expect(authority.reserveNonce(nonceRecords[0]!.fingerprint,nonceRecords[0]!.nonce)).toBe(false);
    const currentChanges=authority.readDecision<{changes:typeof changes}>("credential-epochs").changes;
    for(const change of currentChanges) {
      const p=change.evidence.purpose;
      await committed(destVault,tx=>change.action==="revoke"?revokeCredential(tx,binding,p,change):change.action==="stage"?stageEnvironmentCredential(tx,binding,p,change):activateCredential(tx,binding,p,change));
    }
    for(const purpose of ["api","signing"]){
      await expect(committed(dest,tx=>resolveCredential(tx,binding,purpose,[evidence(purpose,1,"revoked")],1))).rejects.toThrow();
      expect((await committed(dest,tx=>resolveCredential(tx,binding,purpose,[evidence(purpose,2)],2))).version).toBe(2);
    }
    const newSessions=standaloneSessions(scope,installationId,newNonce,"synthetic-admin-new",adminKey,2,"https://localhost");
    const currentSession=await committed(dest,async tx=>{
      expect(await newSessions.current(tx)).toBe(true);
      const now=await tx.readClockTimestamp();
      expect(await newSessions.authenticate(tx,oldRequest,now)).toBeNull();
      return newSessions.issue(tx,now,new Date(now.getTime()+3600000));
    });
    // The old lease cannot commit after its real expiry. Wait only the measured remaining duration.
    const leaseTime=(await destRoot.query<{ms:number}>(`SELECT GREATEST(0,ceil(extract(epoch FROM lease_until-clock_timestamp())*1000))::int ms FROM ${schema}.job_leases WHERE id=$1`,[staleLease!.id])).rows[0]!.ms;
    if(leaseTime>0)await delay(leaseTime+10);
    let staleRan=false;
    await expect(withFence(dest,[staleLease!],async()=>{staleRan=true;})).rejects.toThrow();expect(staleRan).toBe(false);
    const nextLease=await acquireLease(dest,scope,"drill-old-worker");expect(nextLease!.generation).not.toBe(staleLease!.generation);await releaseLease(dest,nextLease!);
    // Retention is admitted under a fresh, epoch-stamped repair:sweep lease.
    // The cleanup worker can execute the procedure but cannot DELETE directly.
    const dueRows=async()=>(await destRoot.query<{id:string}>(`SELECT id FROM ${schema}.privacy_diagnostics WHERE project_id=$1 ORDER BY id`,[projectId])).rows.map(r=>r.id);
    sameLocal(await dueRows(),[dueDiagnostic,heldDiagnostic,freshDiagnostic,otherModeDiagnostic].sort());
    const restrictedWorker=await h.connect(destinationName,roles.cleanup);
    try{
      await expect(restrictedWorker.query(`DELETE FROM ${schema}.privacy_diagnostics WHERE id=$1`,[dueDiagnostic])).rejects.toMatchObject({code:"42501"});
    }finally{await h.stopClient(restrictedWorker);}
    const cleanupJob=await acquireLease(dest,scope,"repair:sweep");
    if(!cleanupJob)throw Error("cleanup lease unavailable");
    const work={...scope,job:cleanupJob,limit:10,deadline:Date.now()+30000,signal:signal(),
      commit:()=>{throw Error("cleanup must use the restricted worker");}};
    expect(await staleExportActor.cleanup.work(work)).toMatchObject({processed:0,healed:0,error:"unavailable"});
    sameLocal(await dueRows(),[dueDiagnostic,heldDiagnostic,freshDiagnostic,otherModeDiagnostic].sort());
    // Rotating the admin-secret epoch revokes the old session, so it is also
    // legitimately due under the installed privacy_due procedure. Prove each
    // candidate identity independently before counting the cleanup backlog.
    const sessionRows=async()=>(await destRoot.query<{id:string;revoked:boolean;due:boolean}>(`
      SELECT id,revoked_at IS NOT NULL revoked,least(expires_at,revoked_at)<=clock_timestamp() due
      FROM ${schema}.admin_sessions WHERE project_id=$1 AND environment='test' ORDER BY id`,[projectId])).rows;
    sameLocal(await sessionRows(),[
      {id:session.id,revoked:true,due:true},{id:currentSession.id,revoked:false,due:false}
    ].sort((a,b)=>a.id.localeCompare(b.id)));
    const dueIdentities=async()=>(await destRoot.query<{kind:string;id:string}>(`
      SELECT kind,id FROM ${schema}.privacy_due($1,'test',
        (SELECT network_window_ms FROM ${schema}.privacy_scopes WHERE project_id=$1 AND environment='test'))
      ORDER BY kind,id`,[projectId])).rows;
    const diagnosticCandidates=[dueDiagnostic,heldDiagnostic].sort().map(id=>({kind:"diagnostic",id}));
    sameLocal(await dueIdentities(),[...diagnosticCandidates,{kind:"session",id:session.id}]);
    const retentionBefore=await privacy.cleanup.backlog(scope,signal());
    expect(retentionBefore.remaining).toBe(3);
    try{
      expect(await privacy.cleanup.work(work)).toMatchObject({processed:2,healed:2,error:null});
      expect(await privacy.cleanup.work(work)).toMatchObject({processed:0,healed:0,error:null});
    }finally{expect(await releaseLease(dest,cleanupJob)).toBe(true);}
    expect((await privacy.cleanup.backlog(scope,signal())).remaining).toBe(1);
    sameLocal(await dueRows(),[heldDiagnostic,freshDiagnostic,otherModeDiagnostic].sort());
    sameLocal(await sessionRows(),[{id:currentSession.id,revoked:false,due:false}]);
    sameLocal(await dueIdentities(),[{kind:"diagnostic",id:heldDiagnostic}]);
    const currentRequest=new Request("https://localhost",{headers:{cookie:currentSession.header.split(";")[0]!}});
    await committed(dest,async tx=>{
      const now=await tx.readClockTimestamp();
      expect(await newSessions.authenticate(tx,oldRequest,now)).toBeNull();
      expect(await newSessions.authenticate(tx,currentRequest,now)).not.toBeNull();
    });
    expect((await destRoot.query(`SELECT count(*)::int n FROM ${schema}.privacy_holds WHERE id=$1 AND released_at IS NULL`,[retentionHold])).rows[0]?.n).toBe(1);
    sameLocal(await stableFinancial(destRoot),sourceFinancial);
    console.info(JSON.stringify({stage:"retention",eligibleDiagnosticRemoved:1,revokedSessionRemoved:1,currentSessionRetained:1,heldRetained:1,freshRetained:1,otherModeRetained:1,backlogBefore:3,backlogAfter:1,unauthorizedMutations:0}));
    // Readiness for privacy does not authorize outbound effects; the host remains paused until comparisons finish.
    expect((await poll(dest,true)).claimed).toBe(0);
    expect(authority.counts()).toEqual(oldAuthorityCount);
    // Intake is represented by the independent signed provider journal while the database is fenced.
    expect(()=>authority.read(late.dispatch.reference,late.terms,{...lateProof,body:lateProof.body+" "})).toThrow();
    expect(()=>authority.read("missing-observation",late.terms)).toThrow();
    expect(()=>authority.read(late.dispatch.reference,{...late.terms,amountMinor:"251"})).toThrow();
    const recovered=await recover(dest,late);
    expect(recovered.disposition).toBe("fulfilled");
    expect(await recover(dest,late)).toEqual(recovered);
    expect(await recover(dest,purchase)).toEqual(paid);
    const remote=authority.read<{remoteId:string;factKey:string}>(refund.provider_ref,refundTerms);
    const refundEvidence={...remote,outcome:"succeeded" as const,accountId:refund.account_id,captureId:refundClaim.captureId,reference:refund.provider_ref,amountMinor:25n,currency:"USD",actorRef:"drill"};
    expect(await committed(dest,tx=>importRefundEvidence(tx,refundScope,refund.id,refundEvidence))).toBe("applied");
    expect(await committed(dest,tx=>importRefundEvidence(tx,refundScope,refund.id,refundEvidence))).toBe("replayed");
    expect(await committed(dest,tx=>observeRefund(tx,refundScope,refund.id,{...refundEvidence,...refundClaim.lease!}))).toBe("stale");
    expect((await poll(dest,true)).claimed).toBe(0);
    // A fresh authorization retries only the original saved facts, even though
    // the payment now has a partial refund. A new request sees current facts.
    await expect(privacy.rights.access(subject,{...pendingExport,jurisdiction:"US"})).rejects.toThrow();
    expect(exportAttempts).toBe(2);
    await privacy.rights.access(subject,pendingExport);
    expect(exportAttempts).toBe(3);expect(receipts.has(pendingExport.id)).toBe(true);
    const handedOff=await readPending(destRoot);
    expect(handedOff?.outcome).toBe("handed_off");expect(handedOff?.export_facts).toBeNull();
    await privacy.rights.access(subject,pendingExport);expect(exportAttempts).toBe(3);
    const freshAccess=metadata();expectExport(freshAccess,{...initialFact,refund_status:"partial"});
    await privacy.rights.access(subject,freshAccess);
    expect(exportAttempts).toBe(4);expect(receipts.size).toBe(3);
    expect((await rightsBacklog(destOperator,{...scope,installationId},signal())).remaining).toBe(0);
    console.info(JSON.stringify({stage:"protected-export",expectedPaymentFacts:1,failedBeforeBackup:1,staleDeliveries:0,
      retainedForRetry:true,clearedAfterHandoff:true,duplicateHandoffs:0,successfulHandoffs:receipts.size}));
    const totals=(await destRoot.query(`SELECT count(*) FILTER(WHERE status='succeeded')::int captures,COALESCE(sum(amount_minor) FILTER(WHERE status='succeeded'),0)::text total
      FROM ${schema}.payments WHERE project_id=$1 AND environment='test'`,[projectId])).rows[0]!;
    expect(totals).toEqual({captures:2,total:"350"});
    const money=(await destRoot.query(`SELECT count(*)::int n,COALESCE(sum(amount_minor),0)::text total FROM ${schema}.refunds WHERE project_id=$1 AND environment='test' AND status='succeeded'`,[projectId])).rows[0]!;
    expect(money).toEqual({n:1,total:"25"});
    const count=async(table:string)=>Number((await destRoot.query(`SELECT count(*) n FROM ${schema}.${table}`)).rows[0]!.n);
    expect(await count("purchase_receipts")).toBe(2);expect(await count("entitlement_grants")).toBe(2);
    expect(await count("privacy_corrections")).toBe(1);
    expect((await destRoot.query<{id:string}>(`SELECT id FROM ${schema}.audit_logs WHERE id=ANY($1::uuid[]) ORDER BY id`,[stableAudit])).rows.map(r=>r.id)).toEqual(stableAudit);
    const finalFinancial=await stableFinancial(destRoot);
    sameLocal(finalFinancial.payments,sourceFinancial.payments);
    sameLocal(finalFinancial.refunds,sourceFinancial.refunds);
    for(const kind of ["receipts","grants","hooks"] as const){
      expect(finalFinancial[kind]).toHaveLength(kind==="hooks"?3:2);
      const original=sourceFinancial[kind][0]!;
      sameLocal(finalFinancial[kind].find(row=>row.id===original.id),original);
    }
    const captures=(await destRoot.query(`SELECT id,capture_id,amount_minor::text,currency FROM ${schema}.payments WHERE project_id=$1 AND environment='test' AND status='succeeded' ORDER BY id`,[projectId])).rows;
    expect(captures).toHaveLength(2);
    for(const [p,result] of [[purchase,paid],[late,recovered]] as const){
      const proof=authority.read<{captureId:string}>(p.dispatch.reference,p.terms);
      const capture=captures.find(row=>row.id===result.paymentId);
      sameLocal(capture&&[capture.capture_id,capture.amount_minor,capture.currency],[proof.captureId,p.terms.amountMinor,p.terms.currency]);
      const receipt=finalFinancial.receipts.find(row=>row.id===result.receiptId);
      sameLocal(receipt&&[receipt.payment_id,receipt.order_id,receipt.customer_id],[result.paymentId,p.dispatch.claim.orderId,p.terms.customerId]);
      const grant=finalFinancial.grants.find(row=>row.receipt_id===result.receiptId);
      sameLocal(grant&&[grant.payment_id,grant.customer_id,grant.feature_key],[result.paymentId,p.terms.customerId,"download"]);
    }
    const refundFinal=(await destRoot.query(`SELECT remote_id,status FROM ${schema}.refunds WHERE id=$1`,[refund.id])).rows[0];
    sameLocal(refundFinal,{remote_id:remote.remoteId,status:"succeeded"});
    const preserved=(await destRoot.query(`SELECT id FROM ${schema}.purchase_receipts WHERE id=$1`,[paid.receiptId])).rows;
    expect(preserved).toHaveLength(1);
    const before=authority.counts();expect(before.receipts).toBe(1);
    const queue=await count("hook_deliveries");expect(queue).toBe(3);
    const lateHook=finalFinancial.hooks.find(row=>row.event_key==="receipt:"+recovered.receiptId);
    sameLocal(lateHook&&[lateHook.receipt_id,lateHook.envelope.kind,lateHook.envelope.paymentId,lateHook.envelope.orderId,lateHook.envelope.amountMinor,lateHook.envelope.currency],
      [recovered.receiptId,"onPaymentSucceeded",recovered.paymentId,late.dispatch.claim.orderId,late.terms.amountMinor,"USD"]);
    const refundHook=finalFinancial.hooks.find(row=>row.event_key==="refund:"+refund.id+":onRefundSucceeded");
    sameLocal(refundHook&&[refundHook.receipt_id,refundHook.envelope.kind,refundHook.envelope.refundId,refundHook.envelope.paymentId,refundHook.envelope.amountMinor,refundHook.envelope.currency],
      [null,"onRefundSucceeded",refund.id,paid.paymentId,"25","USD"]);
    expect((await destRoot.query(`SELECT count(*)::int n FROM ${schema}.hook_deliveries WHERE state<>'delivered'`)).rows[0]!.n).toBe(2);
    expect(networkAttempts).toBe(0);
    expect(authority.counts()).toEqual(oldAuthorityCount);
    authority.assertFulfilled(purchase.dispatch.claim.orderId,{receipt:paid.receiptId,payment:paid.paymentId,amount:"100",currency:"USD"});
    // Reopen only verified recipient delivery after privacy, keys, provider and financial fences.
    expect((await poll(dest,false)).delivered).toBe(2);expect((await poll(dest,false)).claimed).toBe(0);
    const after=authority.counts();
    expect(after.admissions).toBe(before.admissions);expect(after.observations).toBe(before.observations);
    expect(after.receipts).toBe(2);expect(after.deliveries).toBe(3);
    for(const [p,result] of [[purchase,paid],[late,recovered]] as const){
      authority.assertFulfilled(p.dispatch.claim.orderId,{receipt:result.receiptId,payment:result.paymentId,amount:p.terms.amountMinor,currency:p.terms.currency});
    }
    for(const row of finalFinancial.hooks){
      const envelope=row.envelope;
      authority.assertDelivered(row.event_key,{delivery:row.delivery_key,receipt:row.receipt_id,kind:envelope.kind,
        payment:envelope.paymentId,refund:envelope.refundId??null,amount:envelope.amountMinor,currency:envelope.currency});
    }
    const pending=(await destRoot.query(`SELECT count(*)::int n FROM ${schema}.hook_deliveries WHERE state<>'delivered'`)).rows[0]!.n;
    expect(pending).toBe(0);expect(networkAttempts).toBe(0);
    const rpo=outageAt-snapshotAt,rto=Math.round(performance.now()-restoreStarted);
    expect(rpo).toBeLessThanOrEqual(120000);expect(rto).toBeLessThanOrEqual(180000);
    console.info(JSON.stringify({stage:"recovery-verified",mode,sourceIdentityMatched:true,recoveredIdentityMatched:true,currency:"USD",capturedMinor:totals.total,refundedMinor:money.total,receipts:2,grants:2,fulfillment:after.receipts,hookEffects:after.deliveries,unresolvedHooks:pending,unauthorizedNetworkCalls:networkAttempts,
      backupAgeAtOutageMs:rpo,restoreToVerifiedMs:rto,elapsedMs:Math.round(performance.now()-started),rpoGoalMet:rpo<=120000,rtoGoalMet:rto<=180000}));
  }catch(e){failure=e;throw e;}
  finally{
    globalThis.fetch=beforeFetch;key.fill(0);adminKey.fill(0);master.fill(0);salt.fill(0);
    try{await h.close();}catch(e){if(failure)throw new AggregateError([failure,e],"drill and cleanup failed");throw e;}
  }
},180000);


test("interrupted operator run disposes its owned real backup and container",async()=>{
  const controlledFault=async()=>{
    const h=await openDrill();
    try{
      expect(await migrateInstallation({target:{databaseName:sourceName,schema,roles},ownerConnectionUrl:h.uri(sourceName,roles.owner)}))
        .toMatchObject({status:"applied",appliedCount:7,cleanupFailed:false});
      await h.dump();
      throw Error("synthetic interruption after consistent backup");
    }finally{await h.close();}
  };
  // An unexpected teardown error must fail this test, not be accepted as the injected fault.
  await expect(controlledFault()).rejects.toThrow(/^synthetic interruption after consistent backup$/);
},180000);
