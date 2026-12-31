import {expect,test} from "vitest";
import {Client,Pool} from "pg";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {createPay} from "../../../src";
import type {Pay,CheckoutStartBinding,CheckoutStartResult} from "../../../src/types";
import type {DatabaseSchema} from "../../../src/infra/database/schema";
import {createDatabaseClientFromConfig,type DatabaseClient} from "../../../src/infra/database/client";
import {parseConfig} from "../../../src/foundation/config";
import {runTransaction} from "../../../src/infra/database/transaction";
import {createCheckoutStart} from "../../../src/interfaces/hosted-checkout/start";
import {dueCandidates} from "../../../src/orchestration/reconciliation/due";
import {claimInbox,completeInbox} from "../../../src/orchestration/webhooks/inbox";
import {pollHooks} from "../../../src/orchestration/hooks";
import {checkoutBinding} from "../../../src/interfaces/hosted-checkout/config";
import {DatabaseSync} from "node:sqlite";
import {createHash} from "node:crypto";
import {setTimeout as wait} from "node:timers/promises";
import {startPostgres} from "../postgres";
import {provision,installBindingSchema,roles,insert} from "../owner-integration-fixtures";
import {OperationsAuthorityStore} from "../../../src/infra/database/operations-authority";
import {generateUuidV7 as id} from "../../../src/infra/database/uuid";
// Existing test-only independent SQLite provisioner, never installed runtime.
import {createRequire} from "node:module";
import type {AuthorityStorePaths} from "../../../src/infra/database/operations-authority";
const {fixtureStore,peer,testDirectory,clean}=createRequire(import.meta.url)("../../unit/operations-support-fixture.mjs") as {
  fixtureStore(root:string,peer:string,permissions:string[],setup:{projectId:string;accountId:string;merchantRef:string}):AuthorityStorePaths;
  peer:string;testDirectory():string;clean(root:string):void;
};

test("C1 independent business reservation survives actual older PostgreSQL database restoration and replacement account",async()=>{
  const h=await startPostgres(),root=testDirectory(),schema="offline_c1";
  let store:OperationsAuthorityStore|undefined,source:Client|undefined,restored:Client|undefined;
  const url=(name:string)=>{const u=new URL(h.databaseUrl);u.pathname="/"+name;return u.href;};
  try{
    await provision(h);
    await h.client.query("CREATE DATABASE c1_source");
    await h.client.query(`GRANT CREATE ON DATABASE c1_source TO ${roles.owner}`);
    await installBindingSchema({...h,databaseUrl:url("c1_source")},schema);
    const deadline=Date.now()+5000;
    while((await h.client.query("SELECT count(*)::int n FROM pg_stat_activity WHERE datname='c1_source'")).rows[0]?.n!==0&&Date.now()<deadline)await wait(25);
    source=new Client({connectionString:url("c1_source")});await source.connect();
    const project=(await source.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
    const a=id(),b=id(),customer=id(),order=id(),revision=id(),session=id(),attempt=id(),ref="original-business",wire="a".repeat(64);
    const scope={project_id:project,environment:"test"};
    await insert(source,schema,"customers",{...scope,id:customer,external_id:"fixture-customer"});
    await insert(source,schema,"merchant_provider_accounts",{...scope,id:a,provider:"stripe",merchant_ref:"acct_c1_original"});
    await insert(source,schema,"orders",{...scope,id:order,customer_id:customer,external_ref:ref});
    await insert(source,schema,"order_revisions",{...scope,id:revision,customer_id:customer,order_id:order,amount_minor:"100",currency:"USD",revision:1,mode:"payment",terms:"{}",terms_hash:wire});
    await insert(source,schema,"checkout_sessions",{...scope,id:session,customer_id:customer,order_id:order,revision_id:revision,state:"open",expires_at:new Date(Date.now()+3600000)});
    await source.end();source=undefined;
    // Actual physical copy of older database, before the local attempt.
    await h.client.query("CREATE DATABASE c1_older TEMPLATE c1_source");
    source=new Client({connectionString:url("c1_source")});await source.connect();
    await insert(source,schema,"provider_transactions",{...scope,id:attempt,customer_id:customer,order_id:order,revision_id:revision,session_id:session,account_id:a,reference:"rqx-pay-"+"a".repeat(32),request_hash:wire,state:"uncertain"});
    const paths=fixtureStore(root,peer,["checkout:start","checkout:reconcile"],{projectId:project,accountId:a,merchantRef:"acct_c1_original"});
    store=await OperationsAuthorityStore.open(paths);const grant=store.current(peer)!;
    expect(store.reserveCheckoutOrder(grant,ref,attempt,wire)).toBe(true);
    expect(store.append(grant,"checkout:start","checkout.send",createHash("sha256").update(JSON.stringify([project,a,attempt])).digest("hex"),wire)).toBe(true);
    store.close();store=undefined;
    await source.end();source=undefined;
    await h.client.query("CREATE DATABASE c1_restored TEMPLATE c1_older");
    restored=new Client({connectionString:url("c1_restored")});await restored.connect();
    expect((await restored.query(`SELECT count(*)::int n FROM ${schema}.provider_transactions`)).rows[0]?.n).toBe(0);
    expect((await restored.query(`SELECT id FROM ${schema}.orders WHERE external_ref=$1`,[ref])).rows[0]?.id).toBe(order);
    await insert(restored,schema,"merchant_provider_accounts",{...scope,id:b,provider:"stripe",merchant_ref:"acct_c1_replacement"});
    const admin=new DatabaseSync(paths.control);try{admin.prepare("UPDATE operators SET account_id=?,merchant_ref=?").run(b,"acct_c1_replacement");admin.exec("UPDATE control SET authority_version=2,restore_epoch=2");}finally{admin.close();}
    store=await OperationsAuthorityStore.open(paths);const replacement=store.current(peer)!;
    expect(replacement.accountId).toBe(b);
    expect(store.reserveCheckoutOrder(replacement,ref,id(),wire)).toBe(false);
    expect(store.hasCheckoutOrder(replacement,"checkout:reconcile",ref,attempt,wire)).toBe(false);
    expect(store.reserveCheckoutOrder(replacement,"different-business",id(),wire)).toBe(true);
    expect((await restored.query(`SELECT count(*)::int n FROM ${schema}.provider_transactions`)).rows[0]?.n).toBe(0);
    expect((await restored.query(`SELECT count(*)::int n FROM ${schema}.purchase_receipts`)).rows[0]?.n).toBe(0);
  }finally{
    try{await source?.end();}finally{try{await restored?.end();}finally{try{store?.close();}finally{clean(root);await h.stop();}}}
  }
},120000);

test("C2 a separately advanced witness during a real PostgreSQL final lock wait admits no send",async()=>{
  const h=await startPostgres(),root=testDirectory(),schema="offline_c2";
  let pool:Pool|undefined,db:DatabaseClient<DatabaseSchema>|undefined,pay:Pay|undefined,service:ReturnType<typeof createCheckoutStart>|undefined;
  let future:Promise<CheckoutStartResult>|undefined,blocker:Client|undefined;
  let reserveCalls=0,approvalCalls=0;
  try{
    await provision(h);await installBindingSchema(h,schema);
    const projectId=(await h.client.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
    const scope={projectId,environment:"test" as const},epoch={installationId:"fixture-c2",readinessNonce:id()};
    const customerId=id(),accountId=id(),registration={provider:"stripe" as const,accountId,merchantRef:"acct_c2_fixture"};
    const s={project_id:projectId,environment:"test"};
    await insert(h.client,schema,"privacy_scopes",{...s,installation_id:epoch.installationId,readiness_nonce:epoch.readinessNonce,ready:true});
    await insert(h.client,schema,"customers",{...s,id:customerId,external_id:"fixture-customer"});
    await insert(h.client,schema,"merchant_provider_accounts",{...s,id:accountId,provider:"stripe",merchant_ref:registration.merchantRef,verified_at:new Date()});
    await insert(h.client,schema,"credential_versions",{...s,id:id(),account_id:accountId,purpose:"api",version:1,source:"environment",activated_at:new Date(Date.now()-1000)});
    await insert(h.client,schema,"customer_provider_links",{...s,id:id(),customer_id:customerId,account_id:accountId,remote_id:"cus_fixture"});
    pool=new Pool({connectionString:h.databaseUrl,options:`-c role=${roles.runtime}`,max:4});
    const origin="https://compatibility.example.invalid",key=(s:string)=>createHash("sha256").update(s).digest(),witness=join(root,"restore-epoch");
    writeFileSync(witness,"1",{mode:0o600});
    const config={environment:"test" as const,deployment:"local" as const,database:pool,schema,appOrigin:origin,allowedDestinations:["/ok","/cancel"],
      security:{checkoutSigningKey:key("C2 checkout"),tempDataEncryptionKey:key("C2 encryption")}};
    const resolved=parseConfig(config),commandKey=id(),orderReference=id();
    db=createDatabaseClientFromConfig<DatabaseSchema>(resolved);
    pay=createPay({...config,...scope,privacy:epoch,providers:[registration],routing:{fallback:"stripe"},authorize:()=>({...scope,actorId:"fixture-merchant",identity:{customerId}})});
    const prepared=await pay.checkout.create({customerId,order:{reference:orderReference,revision:1},mode:"payment",amountMinor:100,currency:"USD",features:["download"],idempotencyKey:commandKey,successUrl:origin+"/ok",cancelUrl:origin+"/cancel",presentation:"hosted_page"});
    const token=prepared.checkoutUrl.split("/").at(-1)!;
    blocker=await h.connect();let locked!:()=>void;const lockReady=new Promise<void>(r=>{locked=r;});
    const synthetic:CheckoutStartBinding={kind:"synthetic-checkout-v1",...scope,...epoch,brand:"C2",
      qualification:{account:registration,credentialVersion:1,credentialSource:"environment",credentialEvidence:{binding:{...scope,...registration},purpose:"api",version:1,source:"environment",status:"verified"},
        method:"card",region:"US",apiVersion:"2025-03-31.basil",currency:"USD",minMinor:"1",maxMinor:"1000",validUntil:new Date(Date.now()+3600000).toISOString(),origins:["https://checkout.stripe.com"],endpoints:[{method:"POST",path:"/v1/checkout/sessions"}]},
      withApproval:async(lookup,use)=>{
        await use({...lookup,actorId:"fixture-merchant",commandKey,mode:"payment",amountMinor:"100",currency:"USD",terms:{quoteVersion:1,features:["download"]},reservationExpiresAt:null,account:registration,successUrl:origin+"/ok",cancelUrl:origin+"/cancel",presentation:"hosted_page"});
        if(++approvalCalls===2){await blocker!.query("BEGIN");await blocker!.query(`SELECT id FROM ${schema}.orders WHERE external_ref=$1 FOR UPDATE`,[orderReference]);locked();}
      },send:async()=>{throw Error("external send forbidden");},isTempKeyActive:()=>true,reserveNonce:async()=>false};
    const binding=checkoutBinding(synthetic,{...config,...scope,privacy:epoch,providers:[registration],authorize:()=>null},resolved)!;
    service=createCheckoutStart(resolved,scope,epoch,binding,async work=>{const r=await runTransaction(db!,{maxRetries:0},work);if(r.status!=="committed")throw r.error;return r.value;},new AbortController().signal,{
      remoteCustomerId:"cus_fixture",productName:"Synthetic order",qualificationRef:"fixture",
      readApiSecret:()=>{throw Error("network forbidden");},readSigningSecret:()=>{throw Error("network forbidden");},
      verifyWitness:async()=>readFileSync(witness,"utf8")==="1",recordResponse:()=>false,
      reserveSend:()=>{reserveCalls++;return false;},hasSend:()=>false
    });
    const view=await service.presentation(token);expect(view.state).toBe("ready");expect(view.form).toBeDefined();
    future=service.start(token,"browser",view.form!.proof);void future.catch(()=>undefined);
    await Promise.race([lockReady,new Promise<never>((_,reject)=>setTimeout(()=>reject(Error("lock fixture did not arm")),5000))]);
    const deadline=Date.now()+5000;let waiting=false;
    while(Date.now()<deadline){const n=(await h.client.query("SELECT count(*)::int n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%orders%'")).rows[0]?.n;if(n>0){waiting=true;break;}await wait(25);}
    expect(waiting).toBe(true);
    writeFileSync(witness,"2");
    await blocker.query("COMMIT");
    expect(await future).toEqual({state:"pending"});expect(reserveCalls).toBe(0);
    expect((await h.client.query(`SELECT count(*)::int n FROM ${schema}.provider_transactions WHERE session_id=$1`,[prepared.sessionId])).rows[0]?.n).toBe(1);
    expect((await h.client.query(`SELECT count(*)::int n FROM ${schema}.purchase_receipts`)).rows[0]?.n).toBe(0);
  }finally{
    try{if(blocker)await blocker.query("ROLLBACK");}finally{
      await future?.catch(()=>undefined);service?.close();
      try{await pay?.close();}finally{try{await db?.close();}finally{try{await pool?.end();}finally{clean(root);await h.stop();}}}
    }
  }
},120000);

test("C3 general and installed claim owners coexist without spending another partition's attempts",async()=>{
  const h=await startPostgres(),schema="offline_c3";
  let pool:Pool|undefined,db:DatabaseClient<DatabaseSchema>|undefined;
  try{
    await provision(h);await installBindingSchema(h,schema);
    const projectId=(await h.client.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id,scope={projectId,environment:"test" as const};
    const s={project_id:projectId,environment:"test"},customer=id(),account=id(),foreign=id();
    await insert(h.client,schema,"customers",{...s,id:customer,external_id:"fixture-customer"});
    for(const a of [account,foreign])await insert(h.client,schema,"merchant_provider_accounts",{...s,id:a,provider:"stripe",merchant_ref:"acct_"+a});
    const create=async(a:string,owned:boolean,n:number)=>{
      const order=id(),revision=id(),session=id(),attempt=id(),payment=id(),hook=id(),event=id(),receiptKey=id(),ref="rqx-pay-"+n.toString(16).padStart(32,"0"),wire="b".repeat(64);
      await insert(h.client,schema,"orders",{...s,id:order,customer_id:customer,external_ref:"order-"+n});
      await insert(h.client,schema,"order_revisions",{...s,id:revision,customer_id:customer,order_id:order,amount_minor:"100",currency:"USD",revision:1,mode:"payment",terms:"{}",terms_hash:wire});
      await insert(h.client,schema,"checkout_sessions",{...s,id:session,customer_id:customer,order_id:order,revision_id:revision,state:"open",expires_at:new Date(Date.now()+3600000)});
      await insert(h.client,schema,"provider_transactions",{...s,id:attempt,customer_id:customer,order_id:order,revision_id:revision,session_id:session,account_id:a,reference:ref,request_hash:wire,state:"uncertain",next_reconcile_at:new Date(Date.now()-10000)});
      await insert(h.client,schema,"payments",{...s,id:payment,customer_id:customer,order_id:order,revision_id:revision,account_id:a,attempt_id:attempt,amount_minor:"100",currency:"USD",status:"pending",refund_status:"none",dispute_status:"none"});
      if(owned)await insert(h.client,schema,"payment_events",{...s,id:id(),customer_id:customer,account_id:a,payment_id:payment,kind:"checkout_dispatch",source:"checkout",fact_key:JSON.stringify(["checkout_dispatch",1,attempt]),correlation_id:id(),observed_at:new Date(),facts:JSON.stringify({version:1,operationId:attempt,digest:wire})});
      await insert(h.client,schema,"hook_deliveries",{...s,id:hook,event_key:"payment-read-review:"+attempt,destination:"sdk",delivery_key:receiptKey,state:"pending",envelope:"{}",next_reconcile_at:new Date(Date.now()-10000)});
      await insert(h.client,schema,"webhook_events",{...s,id:event,account_id:a,resource_ref:ref,kind:"payment",payload_digest:"a".repeat(64),envelope:"{}",state:"pending",next_reconcile_at:new Date(Date.now()-10000)});
      return {attempt,payment,hook,event,key:receiptKey};
    };
    const owned=await create(account,true,1),sameAccount=await create(account,false,2),other=await create(foreign,false,3);
    pool=new Pool({connectionString:h.databaseUrl,options:`-c role=${roles.runtime}`,max:4});db=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:pool,schema}));
    const selected={...scope,checkoutOwner:{accountId:account,installationId:"fixture-c3",attemptIds:[owned.attempt]}};
    const expectNoChange=async(table:string,ids:string[])=> (await h.client.query(`SELECT id,attempts,state,generation,lease_owner,next_reconcile_at FROM ${schema}.${table} WHERE id=ANY($1::uuid[]) ORDER BY id`,[ids])).rows;
    const initialForeignHooks=await expectNoChange("hook_deliveries",[sameAccount.hook,other.hook]);
    const initialForeignInbox=await expectNoChange("webhook_events",[sameAccount.event,other.event]);
    const due=await runTransaction(db,t=>dueCandidates(t,selected,"money",25));expect(due.status).toBe("committed");if(due.status!=="committed")throw due.error;
    expect(due.value.map(x=>x.id)).toEqual([owned.attempt]);
    const general=await runTransaction(db,t=>dueCandidates(t,scope,"money",25));expect(general.status).toBe("committed");if(general.status!=="committed")throw general.error;
    expect(new Set(general.value.map(x=>x.id))).toEqual(new Set([sameAccount.attempt,other.attempt]));
    const claim=await claimInbox(db,selected);expect(claim?.id).toBe(owned.event);expect(await expectNoChange("webhook_events",[sameAccount.event,other.event])).toEqual(initialForeignInbox);
    expect(await completeInbox(db,claim!,async()=>"processed")).toBe("processed");
    const hits:string[]=[];const handler=async(d:{deliveryKey:string})=>{hits.push(d.deliveryKey);};
    const callbacks=new Map([["sdk",handler]]),signal=new AbortController().signal,deadline=Date.now()+15000;
    // General exact-key accelerator must not steal installed work.
    const outcomes=await Promise.all([
      pollHooks(db,{...scope,deliveryKey:owned.key,limit:1,deadline,signal},callbacks),
      pollHooks(db,{...selected,deliveryKey:owned.key,limit:1,deadline,signal},callbacks)
    ]);
    expect(outcomes[0]!.claimed).toBe(0);expect(outcomes[1]!.delivered).toBe(1);expect(hits).toEqual([owned.key]);
    expect(await expectNoChange("hook_deliveries",[sameAccount.hook,other.hook])).toEqual(initialForeignHooks);
    // Installed exact-key claim cannot steal even a same-account general row.
    expect((await pollHooks(db,{...selected,deliveryKey:sameAccount.key,limit:1,deadline:Date.now()+15000,signal},callbacks)).claimed).toBe(0);
    // General worker still performs an unrelated legitimate callback exactly once.
    expect((await pollHooks(db,{...scope,deliveryKey:sameAccount.key,limit:1,deadline:Date.now()+15000,signal},callbacks)).delivered).toBe(1);
    expect(hits).toEqual([owned.key,sameAccount.key]);
    // R2 permanent mixed-lane regression: exercise actual ordinary and
    // installed rotation, not only exact-key acceleration. Missing and dated
    // lanes retain their own turn independently and cannot consume the other.
    const om=await create(account,true,4),od=await create(account,true,5),
      gm=await create(account,false,6),gd=await create(foreign,false,7);
    await h.client.query(`UPDATE ${schema}.hook_deliveries SET next_reconcile_at=NULL WHERE id=ANY($1::uuid[])`,[[om.hook,gm.hook]]);
    await h.client.query(`UPDATE ${schema}.hook_deliveries SET next_reconcile_at='2000-01-01' WHERE id=ANY($1::uuid[])`,[[od.hook,gd.hook]]);
    const partition={...scope,checkoutOwner:{...selected.checkoutOwner,attemptIds:[om.attempt,od.attempt]}};
    const beforeOrdinary=await expectNoChange("hook_deliveries",[gm.hook,gd.hook,other.hook]);
    for(const key of [om.key,od.key]){
      const r=await pollHooks(db,{...partition,limit:1,deadline:Date.now()+15000,signal},callbacks);
      expect(r.delivered).toBe(1);expect(hits.at(-1)).toBe(key);
    }
    expect(await expectNoChange("hook_deliveries",[gm.hook,gd.hook,other.hook])).toEqual(beforeOrdinary);
    const afterOwned=await expectNoChange("hook_deliveries",[om.hook,od.hook]);
    for(const key of [gm.key,gd.key]){
      const r=await pollHooks(db,{...scope,limit:1,deadline:Date.now()+15000,signal},callbacks);
      expect(r.delivered).toBe(1);expect(hits.at(-1)).toBe(key);
    }
    expect(await expectNoChange("hook_deliveries",[om.hook,od.hook])).toEqual(afterOwned);
    expect(new Set(hits).size).toBe(hits.length);
    // D04: an original installed-origin inbox claim expires, another actual
    // worker acquires a higher generation, then the old result arrives.
    const late=await create(account,true,8);
    const lateScope={...scope,checkoutOwner:{...selected.checkoutOwner,attemptIds:[late.attempt]}};
    const old=await claimInbox(db,lateScope);expect(old?.id).toBe(late.event);
    await h.client.query(`UPDATE ${schema}.webhook_events SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1 AND lease_owner=$2`,[old!.id,old!.lease_owner]);
    const newer=await claimInbox(db,lateScope);expect(newer?.id).toBe(old!.id);
    expect(BigInt(newer!.generation)).toBeGreaterThan(BigInt(old!.generation));expect(newer!.lease_owner).not.toBe(old!.lease_owner);
    expect(newer!.attempts).toBe(old!.attempts+1);
    const latest=(await h.client.query(`SELECT * FROM ${schema}.webhook_events WHERE id=$1`,[late.event])).rows[0];
    let staleEffect=0;
    expect(await completeInbox(db,old!,async()=>{staleEffect++;return "processed";})).toBe("stale");
    expect(staleEffect).toBe(0);expect((await h.client.query(`SELECT * FROM ${schema}.webhook_events WHERE id=$1`,[late.event])).rows[0]).toEqual(latest);
    expect(await completeInbox(db,newer!,async()=>"review")).toBe("review");
    const completed=(await h.client.query(`SELECT * FROM ${schema}.webhook_events WHERE id=$1`,[late.event])).rows[0];
    expect(completed).toMatchObject({state:"review",last_error_code:"verification_required",lease_owner:null});
    expect(await completeInbox(db,old!,async()=>{staleEffect++;return "processed";})).toBe("stale");
    expect(staleEffect).toBe(0);expect((await h.client.query(`SELECT * FROM ${schema}.webhook_events WHERE id=$1`,[late.event])).rows[0]).toEqual(completed);
    expect((await h.client.query(`SELECT count(*)::int n FROM ${schema}.purchase_receipts`)).rows[0]?.n).toBe(0);
    expect((await h.client.query(`SELECT count(*)::int n FROM ${schema}.entitlement_grants`)).rows[0]?.n).toBe(0);


  }finally{try{await db?.close();}finally{try{await pool?.end();}finally{await h.stop();}}}
},120000);

test("R1 actual historical dispatch ceiling cannot suppress late and new eligible checkout work",async()=>{
  const h=await startPostgres(),root=testDirectory(),schema="offline_r1";
  let pool:Pool|undefined,db:DatabaseClient<DatabaseSchema>|undefined,store:OperationsAuthorityStore|undefined;
  try{
    await provision(h);await installBindingSchema(h,schema);
    const projectId=(await h.client.query<{id:string}>(`SELECT id FROM ${schema}.projects`)).rows[0]!.id;
    const accountId=id(),customer=id(),s={project_id:projectId,environment:"test"};
    await insert(h.client,schema,"customers",{...s,id:customer,external_id:"historical-fixture"});
    await insert(h.client,schema,"merchant_provider_accounts",{...s,id:accountId,provider:"stripe",merchant_ref:"acct_history"});
    await insert(h.client,schema,"credential_versions",{...s,id:id(),account_id:accountId,purpose:"api",version:1,source:"environment",activated_at:new Date()});
    const paths=fixtureStore(root,peer,["checkout:start","checkout:reconcile"],{projectId,accountId,merchantRef:"acct_history"});
    store=await OperationsAuthorityStore.open(paths);const grant=store.current(peer)!;
    const wire="a".repeat(64),attempts:string[]=[];
    await h.client.query("BEGIN");
    for(let n=0;n<1002;n++){
      const order=id(),revision=id(),session=id(),attempt=id(),payment=id(),reference="rqx-pay-"+n.toString(16).padStart(32,"0"),external="history-"+n;
      attempts.push(attempt);
      const pending=n===1000||n===1001;
      await insert(h.client,schema,"orders",{...s,id:order,customer_id:customer,external_ref:external});
      await insert(h.client,schema,"order_revisions",{...s,id:revision,customer_id:customer,order_id:order,amount_minor:"100",currency:"USD",revision:1,mode:"payment",terms:"{}",terms_hash:wire});
      await insert(h.client,schema,"checkout_sessions",{...s,id:session,customer_id:customer,order_id:order,revision_id:revision,state:"open",expires_at:new Date(Date.now()+3600000)});
      await insert(h.client,schema,"provider_transactions",{...s,id:attempt,customer_id:customer,order_id:order,revision_id:revision,session_id:session,account_id:accountId,reference,request_hash:wire,request_key:reference,credential_version:1,state:pending?"uncertain":"unpayable",next_reconcile_at:pending?new Date(Date.now()-10000):null});
      await insert(h.client,schema,"payments",{...s,id:payment,customer_id:customer,order_id:order,revision_id:revision,account_id:accountId,attempt_id:attempt,amount_minor:"100",currency:"USD",status:pending?"pending":"failed",refund_status:"none",dispute_status:"none"});
      await insert(h.client,schema,"payment_events",{...s,id:id(),customer_id:customer,account_id:accountId,payment_id:payment,kind:"checkout_dispatch",source:"checkout",fact_key:JSON.stringify(["checkout_dispatch",1,attempt]),correlation_id:id(),observed_at:new Date(),facts:JSON.stringify({version:1,operationId:attempt,digest:wire,requestKey:reference,credentialVersion:1})});
      if(n===0)await insert(h.client,schema,"webhook_events",{...s,id:id(),account_id:accountId,resource_ref:reference,kind:"payment",payload_digest:wire,envelope:"{}",state:"pending",next_reconcile_at:new Date(Date.now()-10000)});
      if(n!==1000){
        expect(store.reserveCheckoutOrder(grant,external,attempt,wire)).toBe(true);
        expect(store.append(grant,"checkout:start","checkout.send",createHash("sha256").update(JSON.stringify([projectId,accountId,attempt])).digest("hex"),wire)).toBe(true);
      }
    }
    await h.client.query("COMMIT");
    pool=new Pool({connectionString:h.databaseUrl,options:`-c role=${roles.runtime}`,max:4});
    db=createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({environment:"test",deployment:"local",database:pool,schema}));
    const {installedRecoveryPage}=await import("../../../src/interfaces/operations/installed-checkout");
    const first=await runTransaction(db,t=>installedRecoveryPage(t,store!,grant,"checkout:reconcile",2));
    expect(first.status).toBe("committed");if(first.status!=="committed")throw first.error;
    const second=await runTransaction(db,t=>installedRecoveryPage(t,store!,grant,"checkout:reconcile",2));
    expect(second.status).toBe("committed");if(second.status!=="committed")throw second.error;
    const observed=[...first.value,...second.value];
    expect(new Set(observed)).toEqual(new Set([attempts[0],attempts[1001]]));
    expect(observed).not.toContain(attempts[1000]);
    expect((await h.client.query(`SELECT count(*)::int n FROM ${schema}.payment_events WHERE kind='checkout_dispatch'`)).rows[0]?.n).toBe(1002);
  }finally{try{await h.client.query("ROLLBACK");}finally{try{store?.close();}finally{try{await db?.close();}finally{try{await pool?.end();}finally{clean(root);await h.stop();}}}}}
},180000);
