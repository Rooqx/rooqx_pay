/** Test-only runnable host composition. Uses actual packaged operations and a
 * disposable PostgreSQL database. All keys, certificates, authorities and
 * provider rows are synthetic; never included in a published package. */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync,chmodSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash,createHmac,createCipheriv,hkdfSync,randomBytes,randomUUID } from "node:crypto";
import { certificates,fixtureStore,clean,testDirectory,account as fixtureAccount } from "../../../core/test/unit/operations-support-fixture.mjs";

const checks=["runtime","connectivity","runtime_identity","schema_owner","runtime_permissions","migration_history","account","mode","signing","plan_drift","admin_posture","scheduler_authentication","last_successful_run","keyring","guidance"];
const digest=x=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
const uuid7=()=>{const hex=Date.now().toString(16).padStart(12,"0")+randomBytes(10).toString("hex");return hex.slice(0,8)+"-"+hex.slice(8,12)+"-7"+hex.slice(13,16)+"-8"+hex.slice(17,20)+"-"+hex.slice(20,32);};
const frame=values=>Buffer.concat(values.flatMap(v=>{const b=Buffer.from(v);const len=Buffer.alloc(4);len.writeUInt32BE(b.length);return [len,b];}));
export async function installedPgFixture({cwd,h,target,runtimeUrl,workerUrl}){
  const root=testDirectory();
  let host,worker;
  try{
    const core=await import(pathToFileURL(join(cwd,"node_modules/@rooqx-pay/core/dist/operations.js")).href);
    const stripeModule=await import(pathToFileURL(join(cwd,"node_modules/@rooqx-pay/core/dist/stripe.js")).href);
    const {schema,databaseName,roles}=target;
    const cert=certificates(root),socketDir=join(root,"socket");mkdirSync(socketDir,{mode:0o700});
    const endpoint={socket:join(socketDir,"ops.sock"),version:"0.0.0",...cert.server};
    const projectId=(await h.client.query(`SELECT id FROM "${schema}".projects`)).rows[0].id,accountId=fixtureAccount;
    const binding={projectId,environment:"test",accountId,provider:"stripe",merchantRef:"acct_fixture"};
    await h.client.query(`INSERT INTO "${schema}".merchant_provider_accounts(id,project_id,environment,provider,merchant_ref,verified_at)
      VALUES($1,$2,'test','stripe',$3,clock_timestamp())`,[accountId,projectId,binding.merchantRef]);
    await h.client.query(`INSERT INTO "${schema}".credential_versions(id,project_id,environment,account_id,purpose,version,source,activated_at)
      VALUES($1,$2,'test',$3,'signing',1,'environment',clock_timestamp()),($4,$2,'test',$3,'api',1,'vault',clock_timestamp())`,[uuid7(),projectId,accountId,uuid7()]);
    const salt=Buffer.alloc(32,9),oldKey=Buffer.alloc(32,11),newKey=Buffer.alloc(32,12),secretId=uuid7();
    const context={...binding,app:"fixture-app",secretId,purpose:"api",credentialVersion:1};
    // Seed fixture ciphertext in the existing approved AES-GCM format. This
    // is test-owned data, not a production credential or newly shipped cipher.
    const derived=Buffer.from(hkdfSync("sha256",oldKey,salt,frame(["rqxp-vault-v1","api"]),32));
    const iv=randomBytes(12),cipher=createCipheriv("aes-256-gcm",derived,iv);
    cipher.setAAD(frame(["rqxp-vault-aad-v1",context.app,projectId,"test","stripe",binding.merchantRef,accountId,secretId,"api","1","1"]));
    const ciphertext=Buffer.concat([cipher.update(Buffer.from("synthetic-fixture-only")),cipher.final()]),tag=cipher.getAuthTag();derived.fill(0);
    await h.client.query(`INSERT INTO "${schema}".encrypted_secrets(id,project_id,environment,account_id,purpose,secret_ref,version,key_version,nonce,ciphertext,tag,state)
      VALUES($1,$2,'test',$3,'api',$4,1,1,$5,$6,$7,'current')`,[uuid7(),projectId,accountId,secretId,iv,ciphertext,tag]);
    const inventory=digest([context.app,projectId,"test",accountId,"stripe",binding.merchantRef,secretId,"api",1,2]);
    const multiRows=[];
    for(const purpose of ["cancellation-token","checkout-redirect"]){
      const id=uuid7(),c={...binding,app:context.app,secretId:id,purpose,credentialVersion:1};
      await h.client.query(`INSERT INTO "${schema}".credential_versions(id,project_id,environment,account_id,purpose,version,source,activated_at)
        VALUES($1,$2,'test',$3,$4,1,'vault',clock_timestamp())`,[uuid7(),projectId,accountId,purpose]);
      const k=Buffer.from(hkdfSync("sha256",oldKey,salt,frame(["rqxp-vault-v1",purpose]),32));
      const nonce=randomBytes(12),cipher=createCipheriv("aes-256-gcm",k,nonce);
      cipher.setAAD(frame(["rqxp-vault-aad-v1",c.app,projectId,"test","stripe",binding.merchantRef,accountId,id,purpose,"1","1"]));
      const encrypted=Buffer.concat([cipher.update(Buffer.from("synthetic-multi-fixture")),cipher.final()]),tag=cipher.getAuthTag();k.fill(0);
      await h.client.query(`INSERT INTO "${schema}".encrypted_secrets(id,project_id,environment,account_id,purpose,secret_ref,version,key_version,nonce,ciphertext,tag,state)
        VALUES($1,$2,'test',$3,$4,$5,1,1,$6,$7,$8,'current')`,[uuid7(),projectId,accountId,purpose,id,nonce,encrypted,tag]);
      multiRows.push({context:c,evidence:{binding,purpose,version:1,source:"vault",status:"verified"}});
    }
    const rowIdentity=c=>digest([c.app,projectId,"test",accountId,"stripe",binding.merchantRef,c.secretId,c.purpose,1,2]);
    const rotationBase={inventoryComplete:true,epoch:"fixture-epoch",leaseId:"fixture-lease",approvalVersion:1,app:context.app,
      restoreReady:true,writersFenced:true,restoreEpoch:1,expiresAtMs:Date.now()+3600000,targetVersion:2,databaseName,schema,workerRole:roles.credentialWorker};
    const multiApproval={...rotationBase,inventory:multiRows.map(r=>rowIdentity(r.context)),purposes:multiRows.map(r=>r.context.purpose)};
    const approval={approvalVersion:"v1",expiresAtMs:Date.now()+3600000,predecessor:null,
      terms:{planKey:"pro",revision:1,amountMinor:"100",currency:"USD",interval:"month",productRevision:"v1",features:["reports"]}};
    const d={...binding,binding:"fixture-binding",restoreEpoch:1};
    const approvals=[
      {kind:"diagnostics",ref:"account",payload:d},{kind:"diagnostics",ref:"mode",payload:d},
      {kind:"diagnostics",ref:"signing",payload:{...d,source:"environment",version:1}},
      {kind:"plan.apply",ref:"fixture-plan",payload:approval},
      {kind:"plan.apply",ref:"fixture-conflict",payload:{...approval,terms:{...approval.terms,planKey:"conflict"}}},
      {kind:"vault.rotate",ref:"fixture-rotation",payload:{inventory:[inventory],inventoryComplete:true,epoch:"fixture-epoch",leaseId:"fixture-lease",
        approvalVersion:1,app:context.app,purposes:["api"],restoreReady:true,writersFenced:true,restoreEpoch:1,expiresAtMs:Date.now()+3600000,
        targetVersion:2,databaseName,schema,workerRole:roles.credentialWorker}},
      {kind:"vault.rotate",ref:"fixture-multi",payload:multiApproval},
      {kind:"vault.rotate",ref:"fixture-empty",payload:{...rotationBase,inventory:[],purposes:["signing"]}},
      {kind:"vault.rotate",ref:"fixture-empty-partial",payload:{...rotationBase,inventoryComplete:false,inventory:[],purposes:["signing"]}},
      {kind:"vault.rotate",ref:"fixture-empty-mismatch",payload:{...rotationBase,inventory:[],purposes:["api"]}},
      ...[25,26].map(n=>({kind:"vault.rotate",ref:"fixture-oversize-"+n,payload:{...rotationBase,
        inventory:Array.from({length:n},(_,i)=>digest(["oversize",i])),purposes:["api","signing","cancellation-token","checkout-redirect"]}})),
      {kind:"webhook",ref:"destination",payload:{enabled:true,environment:"test",provider:"stripe",accountId,binding:"fixture-binding",destination:"fixture-inbox"}}
    ];
    const paths=fixtureStore(root,cert.peer,["doctor",...checks.map(x=>"doctor:"+x),"plan:compare","plan:prepare","plan:dispatch","plan:finalize","plan:recover","vault:rotate","webhook:test"],
      {projectId,accountId,merchantRef:binding.merchantRef,approvals});
    let reverseInventory=false,inventoryPause;
    worker=core.createInstalledCredentialWorker({target,workerConnectionUrl:workerUrl,keyring:{ENCRYPTION_KEYS:`2:${newKey.toString("base64")},1:${oldKey.toString("base64")}`},salt,
      authority:{masterStatus:v=>v===2?"active":v===1?"retired":"unknown",allowsSecret:c=>c.accountId===accountId&&(c.secretId===secretId||multiRows.some(r=>r.context.secretId===c.secretId))},
      async resolveInventory(_g,ref){
        if(ref==="fixture-multi"){
          if(inventoryPause){const gate=inventoryPause;inventoryPause=undefined;gate.entered();await gate.wait;}
          return reverseInventory?[...multiRows].reverse():[...multiRows];
        }
        if(ref.startsWith("fixture-empty"))return [];
        return [{context,evidence:{binding,purpose:"api",version:1,source:"vault",status:"verified"}}];
      }});
    oldKey.fill(0);newKey.fill(0);
    const providerPath=join(root,"fixture-provider.sqlite"),providerDb=new DatabaseSync(providerPath);
    providerDb.exec("CREATE TABLE plans(command_id TEXT PRIMARY KEY,payload TEXT NOT NULL)");providerDb.close();chmodSync(providerPath,0o600);
    let readEnabled=false,contradict=true,webhookScenario="valid";
    const scope={provider:"stripe",merchantRef:binding.merchantRef,environment:"test",apiVersion:stripeModule.STRIPE_API_VERSION};
    const secret=randomBytes(32).toString("hex"),stripe=stripeModule.stripe({scope,capabilities:[],credential:{scope,readSecret(){throw Error("fixture no provider credential");}},
      webhookVersion:stripeModule.STRIPE_WEBHOOK_VERSION,readWebhookSecret:()=>secret,authorize:()=>undefined});
    const now=Math.floor(Date.now()/1000);
    const sources={
      catalog:{target,runtimeConnectionUrl:runtimeUrl},
      async attest(g){return {binding:g.binding,restoreEpoch:g.restoreEpoch,databaseName,schema,runtimeRole:roles.runtime};},
      worker,
      // Controlled sweep transport test double at the actual application SQL
      // boundary; separate native fixture evidence is not a real PG run here.
      sweep:{resolve(g){
        const T=9007199254741000n,mono=1000000n,readinessNonce="01912345-6789-7abc-8def-0123456789ad";
        const witness={databaseBinding:g.binding,databaseName,schema,runtimeRole:roles.runtime};
        return {authority:{current:()=>({scope:{installationId:g.installationId,projectId,environment:"test",databaseName,schema,runtimeRole:roles.runtime,databaseBinding:g.binding},
          actor:g.actor,permission:"diagnostics:read-sweep",authorityVersion:g.authorityVersion,policyVersion:g.policyVersion,restoreEpoch:g.restoreEpoch,
          readinessNonce,lineageFloorUs:(T-1000000n).toString(),expiresUs:(T+1000000n).toString(),expectedIntervalMs:1}),
          lineage:()=>({installationId:g.installationId,projectId,environment:"test",restoreEpoch:g.restoreEpoch,readinessNonce,
            lineageFloorUs:(T-1000000n).toString(),databaseBinding:g.binding,writersFenced:true,ready:true}),
          clock:()=>({qualified:true,utcUs:T.toString(),monotonicUs:mono.toString()})},
          transport:{attestTarget:()=>witness,async open(){return {attest:()=>witness,async query(text,values){
            const command=text.startsWith("--")?"SELECT":text.split(" ")[0];
            if(command!=="SELECT")return {command,rowCount:null,rows:[]};
            return {command,rowCount:1,rows:[{database_name:databaseName,session_role:roles.runtime,current_role:roles.runtime,read_only:true,
              isolation:"repeatable read",elevated:false,membership:false,schema_name:schema,schema_usage:true,local_transport:true,version_num:"160016",
              sample_us:T.toString(),request_nonce:values[5],identity_admitted:true,present:true,project_id:projectId,environment:"test",job_key:"repair:sweep",
              started_us:(T-1n).toString(),success_us:(T-2n).toString(),last_error:null}]};
          },async close(){return true;}};}}};
      }},
      planApply:{
        async send(t){
          const db=new DatabaseSync(providerPath);
          try{db.prepare("INSERT INTO plans VALUES(?,?)").run(t.commandId,JSON.stringify({id:"fixture_plan_"+t.commandId,terms:t.terms},(_k,v)=>typeof v==="bigint"?v.toString():v));}
          finally{db.close();}
          throw Error("synthetic lost provider response");
        },
        async read(t,nonce){
          if(!readEnabled)return null;
          const db=new DatabaseSync(providerPath,{readOnly:true});
          try{const row=db.prepare("SELECT payload FROM plans WHERE command_id=?").get(t.commandId);
            if(!row)return null;const p=JSON.parse(row.payload);
            return {status:"found",nonce,commandId:t.commandId,installationId:t.scope.installationId,projectId,environment:"test",accountId,
              provider:"stripe",merchantRef:binding.merchantRef,planKey:p.terms.planKey,revision:p.terms.revision,amountMinor:p.terms.planKey==="conflict"&&contradict?"101":p.terms.amountMinor,
              currency:p.terms.currency,interval:p.terms.interval,intervalCount:1,active:true,productRevision:p.terms.productRevision,
              providerPlanId:p.id,termsDigest:t.termsDigest,observedAtMs:Date.now()};
          }finally{db.close();}
        }
      },
      planReader:{async read(t){
        const db=new DatabaseSync(providerPath,{readOnly:true});
        try{const rows=db.prepare("SELECT payload FROM plans").all(),p=rows.map(r=>JSON.parse(r.payload)).find(x=>x.id===t.providerPlanId);
          if(!p)return {status:"unavailable"};
          return {...t,status:"found",resource:"plan",observedAtMs:Date.now(),amountMinor:BigInt(p.terms.amountMinor),currency:p.terms.currency,
            interval:p.terms.interval,intervalCount:1,active:true};
        }finally{db.close();}
      }},
      webhook:{async resolve(){
        const body=JSON.stringify({id:webhookScenario==="uncertain"?"evt_fixture_uncertain":"evt_fixture_installed",object:"event",created:now,livemode:webhookScenario==="live",
          account:webhookScenario==="foreign"?"acct_foreign":binding.merchantRef,api_version:stripeModule.STRIPE_WEBHOOK_VERSION,
          type:"payment_intent.succeeded",data:{object:{id:"pi_fixture_installed",object:"payment_intent",created:now,
          livemode:webhookScenario==="live",metadata:{reference:"rqx-pay-"+"a".repeat(32)},currency:"usd",amount:100,amount_received:100,status:"succeeded",latest_charge:null}}});
        const mac=createHmac("sha256",secret).update(now+"."+body).digest("hex");
        return {destination:"fixture-inbox",endpoint:{binding,adapter:stripe,async admit(){return true;}},
          request:new Request("https://rqxp-operations.local/test-webhook",{method:"POST",body,headers:{"stripe-signature":`t=${now},v1=${mac}`}})};
      }}
    };
    // Host import comes from actual packed package. Transport is across process
    // boundary when the test spawns both bins; no actual external connection.
    host=await core.startInstalledOperationsHost(endpoint,paths,sources);
    const env={RQXP_OPERATIONS_SOCKET:endpoint.socket,RQXP_OPERATIONS_CA_FILE:join(cert.dir,"ca.pem"),
      RQXP_OPERATIONS_CERT_FILE:join(cert.dir,"client.pem"),RQXP_OPERATIONS_KEY_FILE:join(cert.dir,"client.key"),
      RQXP_OPERATIONS_SERVER_PIN:cert.serverPin,DATABASE_URL:undefined,RQXP_INSTALLATION_TARGET:undefined,RQXP_MIGRATION_DATABASE_URL:undefined};
    return {env,accountId,secretId,multiIds:multiRows.map(r=>r.context.secretId),
      // Test-only fault at the independent journal insert, before its witness
      // can advance. Actual PG CAS already committed. Remove the fault before
      // recovery; never edit or delete an admitted event.
      checkpointFault(kind,enabled){
        if(!["vault.done","webhook.receipt"].includes(kind))throw Error("invalid fixture fault");
        const d=new DatabaseSync(paths.journal);
        try{if(enabled)d.exec(`CREATE TRIGGER fixture_checkpoint_fault BEFORE INSERT ON events WHEN NEW.kind='${kind}' BEGIN SELECT RAISE(ABORT,'fixture lost checkpoint'); END;`);
          else d.exec("DROP TRIGGER fixture_checkpoint_fault");}finally{d.close();}
      },
      pauseNextInventory(){
        let entered,release;
        const ready=new Promise(r=>entered=r),wait=new Promise(r=>release=r);
        inventoryPause={entered,wait};return {ready,release};
      },
      journalCounts(){const d=new DatabaseSync(paths.journal,{readOnly:true});try{return Object.fromEntries(d.prepare("SELECT kind,count(*) AS n FROM events WHERE kind LIKE 'vault.%' GROUP BY kind ORDER BY kind").all().map(r=>[r.kind,r.n]));}finally{d.close();}},
      changeMultiApproval(){const d=new DatabaseSync(paths.control);try{d.exec("BEGIN IMMEDIATE");d.prepare("UPDATE approvals SET payload=? WHERE peer=? AND kind='vault.rotate' AND ref='fixture-multi'").run(JSON.stringify({...multiApproval,approvalVersion:2}),cert.peer);d.exec("UPDATE control SET authority_version=authority_version+1;COMMIT");}finally{d.close();}},
      revoke(permission){const d=new DatabaseSync(paths.control);try{d.exec("BEGIN IMMEDIATE");const p=JSON.parse(d.prepare("SELECT permissions FROM operators WHERE fingerprint=?").get(cert.peer).permissions);d.prepare("UPDATE operators SET permissions=? WHERE fingerprint=?").run(JSON.stringify(p.filter(x=>x!==permission)),cert.peer);d.exec("UPDATE control SET authority_version=authority_version+1;COMMIT");}finally{d.close();}},

      async restart(){await host.close();readEnabled=true;reverseInventory=!reverseInventory;host=await core.startInstalledOperationsHost(endpoint,paths,sources);},
      setWebhookScenario(value){webhookScenario=value;},
      clearContradiction(){contradict=false;},
      countSends(){const d=new DatabaseSync(providerPath,{readOnly:true});try{return d.prepare("SELECT count(*) AS n FROM plans").get().n;}finally{d.close();}},
      approveComparison(revisionId){
        const d=new DatabaseSync(providerPath,{readOnly:true});let p;try{p=JSON.parse(d.prepare("SELECT payload FROM plans").get().payload);}finally{d.close();}
        const admin=new DatabaseSync(paths.control);
        try{admin.exec("BEGIN IMMEDIATE");admin.prepare("INSERT INTO approvals VALUES(?,?,?,?)").run(cert.peer,"plan.compare",revisionId,JSON.stringify({
          approvalId:"fixture-compare",eligibilityVersion:"v2",expiresAtMs:Date.now()+3600000,
          terms:{...p.terms,providerPlanId:p.id}}));
          admin.prepare("INSERT INTO approvals VALUES(?,?,?,?)").run(cert.peer,"diagnostics","plan_drift",JSON.stringify({planKey:"pro",revisionId}));
          admin.exec("UPDATE control SET authority_version=authority_version+1;COMMIT");}
        finally{admin.close();}
      },
      async close(){try{await host?.close();}finally{try{await worker?.close();}finally{clean(root);}}}
    };
  }catch(e){try{await host?.close();}finally{try{await worker?.close();}finally{clean(root);}}throw e;}
}
