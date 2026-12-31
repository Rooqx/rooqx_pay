import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { Client,Pool } from "pg";
import { migrateInstallation,doctorInstallation } from "@rooqx-pay/core/operations";
import { setTimeout as wait } from "node:timers/promises";

export function id(){
  const b=randomBytes(16);b.writeUIntBE(Date.now(),0,6);b[6]=(b[6]&15)|112;b[8]=(b[8]&63)|128;
  const h=b.toString("hex");return h.slice(0,8)+"-"+h.slice(8,12)+"-"+h.slice(12,16)+"-"+h.slice(16,20)+"-"+h.slice(20);
}
const secret=()=>randomBytes(32).toString("hex");
function docker(args,expect=true,extra={}) {
  const r=spawnSync("docker",args,{encoding:"utf8",timeout:60000,maxBuffer:1024*1024,...extra});
  if(expect)assert(!r.error&&r.status===0,"Docker command failed: "+args.slice(0,2).join(" "));
  return {ok:!r.error&&r.status===0,out:(r.stdout??"").trim()};
}
/** Only this freshly allocated fixture receives credentials. No external database URL accepted. */
export async function disposable(work){
  assert.equal(process.env.RQXP043_DOCKER,"1","explicit isolated Docker admission required");
  const name="rqxp043-"+secret().slice(0,16),password=secret(),db="rqxp043";
  let cid,volumes=[],admin,admitted=false;
  try {
    const endpoint=docker(["context","inspect","--format","{{.Endpoints.docker.Host}}"]).out;
    assert(endpoint.startsWith("unix://")&&(!process.env.DOCKER_HOST||process.env.DOCKER_HOST.startsWith("unix://")),"only an admitted local Unix Docker daemon");
    docker(["image","inspect","postgres:16","--format","{{.Id}}"]);admitted=true;
    const run=docker(["run","--pull=never","-d","--name",name,"--label","rqxp.compatibility="+name,
      "-e","POSTGRES_PASSWORD","-e","POSTGRES_DB="+db,"--publish","127.0.0.1::5432","postgres:16","-c","max_connections=32"],true,
      {env:{...process.env,POSTGRES_PASSWORD:password}});
    cid=run.out;assert(/^[a-f0-9]{64}$/.test(cid));
    volumes=docker(["inspect",cid,"--format","{{range .Mounts}}{{if eq .Type \"volume\"}}{{.Name}}{{\"\\n\"}}{{end}}{{end}}"]).out.split("\n").filter(Boolean);
    assert(volumes.length>0&&volumes.every(v=>/^[a-f0-9]{64}$/.test(v)),"owned anonymous volumes required");
    const mapping=docker(["port",cid,"5432/tcp"]).out;assert(/^127\.0\.0\.1:\d+$/.test(mapping),"not a loopback mapping");
    const u=new URL("postgresql://postgres@"+mapping+"/"+db);u.password=password;
    const deadline=Date.now()+60000;
    while(Date.now()<deadline){
      const client=new Client({connectionString:u.href,connectionTimeoutMillis:1000});
      try{await client.connect();admin=client;break;}catch{await client.end().catch(()=>{});await wait(200);}
    }
    assert(admin,"PG16 startup deadline");
    const q=await admin.query("SHOW server_version_num");assert.match(q.rows[0].server_version_num,/^16\d{4}$/);
    console.log(JSON.stringify({fixture:"docker-pg16",container:cid,volumes,server:q.rows[0].server_version_num,maxConnections:Number((await admin.query("SHOW max_connections")).rows[0].max_connections)}));
    await work(admin,u,db);
  } finally {
    let error;
    try{await admin?.end();}catch(e){error=e;}
    if(admitted){
    const owned=docker(["inspect",name,"--format","{{.Id}} {{index .Config.Labels \"rqxp.compatibility\"}}"],false);
    if(owned.ok){
      const [observed,label]=owned.out.split(" ");assert(label===name&&(!cid||observed===cid),"refuse cleanup of nonowned container");
      // If startup failed before inspection, capture the exact assigned anonymous mounts.
      if(!volumes.length)volumes=docker(["inspect",observed,"--format","{{range .Mounts}}{{if eq .Type \"volume\"}}{{.Name}}{{\"\\n\"}}{{end}}{{end}}"]).out.split("\n").filter(Boolean);
      docker(["rm","-fv",observed]);
    }
    const remaining=docker(["ps","-aq","--no-trunc","--filter","label=rqxp.compatibility="+name,"--filter","name=^/"+name+"$"]).out;
    assert.equal(remaining,"","owned container remains");
    const allVolumes=docker(["volume","ls","--format","{{.Name}}"]).out.split("\n");
    for(const volume of volumes)assert(!allVolumes.includes(volume),"owned volume remains");
    console.log(JSON.stringify({cleanup:"docker",container:cid??null,ownedContainerAbsent:true,ownedVolumesAbsent:volumes}));
    }
    if(error)throw error;
  }
}
export async function provision(admin,u,databaseName,{deployedOwner=false}={}){
  const schema="rqxp_compat",roles={owner:"compat_owner",runtime:"compat_runtime",credentialWorker:"compat_worker",reporting:"compat_report",cleanup:"compat_cleanup",reportingEnvironment:"test"};
  const pass=new Map(),url=role=>{const v=new URL(u);v.username=role;v.password=pass.get(role);return v.href;};
  for(const role of [roles.owner,roles.runtime,roles.credentialWorker,roles.reporting,roles.cleanup,"compat_host"]){
    const p=secret();pass.set(role,p);
    await admin.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${p}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
  }
  await admin.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT CREATE ON DATABASE "${databaseName}" TO ${roles.owner}`);
  const migration=await migrateInstallation({target:{databaseName,schema,roles},ownerConnectionUrl:url(roles.owner)});
  assert.deepEqual(migration,{status:"applied",appliedCount:7,alreadyAppliedCount:0,cleanupFailed:false});
  const projectId=(await admin.query(`SELECT id FROM ${schema}.projects`)).rows[0].id;
  const customerId=id(),accountId=id(),merchantRef="acct_rqxp043",installationId=deployedOwner?"fixture":"rqxp043-"+id(),readinessNonce=id(),remoteCustomer="cus_"+secret().slice(0,16);
  // Provision synthetic registration and current installation readiness only, never settlement rows.
  await admin.query(`INSERT INTO ${schema}.privacy_scopes(project_id,environment,installation_id,readiness_nonce,ready) VALUES($1,'test',$2,$3,true)`,[projectId,installationId,readinessNonce]);
  await admin.query(`INSERT INTO ${schema}.merchant_provider_accounts(id,project_id,environment,provider,merchant_ref,verified_at) VALUES($1,$2,'test','stripe',$3,clock_timestamp())`,[accountId,projectId,merchantRef]);
  await admin.query(`INSERT INTO ${schema}.credential_versions(id,project_id,environment,account_id,purpose,version,source,activated_at) VALUES($1,$2,'test',$3,'api',1,'environment',clock_timestamp())`,[id(),projectId,accountId]);
  await admin.query(`INSERT INTO ${schema}.customers(id,project_id,environment,external_id) VALUES($1,$2,'test','compat-customer')`,[customerId,projectId]);
  await admin.query(`INSERT INTO ${schema}.customer_provider_links(id,project_id,environment,customer_id,account_id,remote_id) VALUES($1,$2,'test',$3,$4,$5)`,[id(),projectId,customerId,accountId,remoteCustomer]);
  await admin.query("CREATE SCHEMA compat_merchant AUTHORIZATION compat_host");
  await admin.query("SET ROLE compat_host");
  try{await admin.query("CREATE TABLE compat_merchant.approvals (reference text PRIMARY KEY, approval jsonb NOT NULL); CREATE TABLE compat_merchant.nonces(fingerprint text,nonce text,PRIMARY KEY(fingerprint,nonce)); CREATE TABLE compat_merchant.rollback_probe(id text PRIMARY KEY)");}
  finally{await admin.query("RESET ROLE");}
  const runtimeUrl=url(roles.runtime),merchantUrl=url("compat_host");
  let owner;
  if(deployedOwner){
    // The normal installer deliberately withholds migration-history reads.
    // The narrow installed checkout owner requires exact current history;
    // the independent fixture schema owner explicitly grants only three
    // existing non-financial metadata columns. No migration/grant policy
    // changes, runtime ownership, table write or owner connection in SDK.
    const catalog={target:{databaseName,schema,roles},runtimeConnectionUrl:runtimeUrl};
    const before=(await doctorInstallation(catalog)).checks;
    assert.deepEqual(before.map(x=>x.status),["pass","pass","pass","pass","unavailable"]);
    assert.equal(before[4].reason,"history_unreadable");
    await admin.query(`SET ROLE "${roles.owner}"`);
    try{await admin.query(`GRANT SELECT(version,name,checksum) ON "${schema}".rqxp_schema_migrations TO "${roles.runtime}"`);}
    finally{await admin.query("RESET ROLE");}
    const after=(await doctorInstallation(catalog)).checks;
    assert.deepEqual(after.map(x=>x.status),["pass","pass","pass","pass","pass"]);
    assert.equal(after[4].reason,"history_verified");
    console.log(JSON.stringify({fixture:"migration-history-admission",before:before[4].status,after:after[4].status,ownerGrantedMetadataOnly:true}));
    const operator="compat_operator",journal="compat_journal",journalName="rqxp043_journal",journalSchema="privacy_journal";
    for(const role of [operator,journal]){const p=secret();pass.set(role,p);await admin.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${p}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);}
    await admin.query(`INSERT INTO ${schema}.credential_versions(id,project_id,environment,account_id,purpose,version,source,activated_at) VALUES($1,$2,'test',$3,'signing',1,'environment',clock_timestamp())`,[id(),projectId,accountId]);
    await admin.query(`GRANT USAGE ON SCHEMA ${schema} TO ${operator}; GRANT SELECT,UPDATE(mutex,ready,readiness_nonce) ON ${schema}.privacy_scopes TO ${operator}`);
    await admin.query(`CREATE DATABASE ${journalName}`);
    const journalRoot=new URL(u);journalRoot.pathname="/"+journalName;
    const jc=new Client({connectionString:journalRoot.href});await jc.connect();
    try{
      await jc.query(`REVOKE CONNECT ON DATABASE ${journalName} FROM PUBLIC; GRANT CONNECT ON DATABASE ${journalName} TO ${journal}; CREATE SCHEMA ${journalSchema}; SET search_path TO ${journalSchema}`);
      const {readFileSync}=await import("node:fs");await jc.query(readFileSync("privacy-journal.sql","utf8"));
      await jc.query("INSERT INTO privacy_journal_scopes VALUES($1,$2,'test')",[installationId,projectId]);
      await jc.query(`GRANT USAGE ON SCHEMA ${journalSchema} TO ${journal}; GRANT SELECT ON privacy_journal_scopes TO ${journal}; GRANT SELECT,INSERT ON privacy_suppressions TO ${journal}`);
    }finally{await jc.end();}
    const jurl=new URL(url(journal));jurl.pathname="/"+journalName;
    owner={catalog:{target:{databaseName,schema,roles},runtimeConnectionUrl:runtimeUrl},privacy:{workerConnectionUrl:url(roles.cleanup),operatorConnectionUrl:url(operator),operatorRole:operator,journalConnectionUrl:jurl.href,journalRole:journal,journalSchema}};
  }
  const restricted=new Client({connectionString:runtimeUrl});
  await restricted.connect();
  try{
    const res=(await restricted.query("SELECT current_user AS actor,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole FROM pg_roles WHERE rolname=current_user")).rows[0];
    assert.deepEqual(res,{actor:roles.runtime,rolsuper:false,rolbypassrls:false,rolcreatedb:false,rolcreaterole:false});
    assert.equal((await restricted.query("SELECT has_schema_privilege(current_user,'compat_merchant','USAGE') AS allowed")).rows[0].allowed,false);
  } finally{await restricted.end();}
  return {schema,projectId,customerId,accountId,merchantRef,installationId,readinessNonce,runtimeUrl,merchantUrl,remoteCustomer,signing:secret(),checkoutKey:secret(),tempKey:secret(),statusKey:secret(),...(owner?{owner}:{})};
}
/** Cold-start capacity fixture independent from checkout; hold all instance slots at a barrier. */
export async function capacity(admin,cfg){
  const pools=Array.from({length:2},(_,i)=>new Pool({connectionString:cfg.runtimeUrl,max:2,connectionTimeoutMillis:300,application_name:"rqxp043-instance-"+i}));
  const worker=new Pool({connectionString:cfg.runtimeUrl,max:1,application_name:"rqxp043-worker"});
  const host=new Pool({connectionString:cfg.merchantUrl,max:1,application_name:"rqxp043-host"});
  const all=[...pools,worker,host],clients=[];
  const count=async()=>(await admin.query("SELECT count(*)::int n FROM pg_stat_activity WHERE application_name LIKE 'rqxp043-%'")).rows[0].n;
  try{
    const configured=Number((await admin.query("SHOW max_connections")).rows[0].max_connections);
    const budget=2*2+1+1+1+3; // app, worker, host, migration, reserve
    assert(budget<=configured);
    const outcomes=await Promise.allSettled([pools[0].connect(),pools[0].connect(),pools[1].connect(),pools[1].connect(),worker.connect(),host.connect()]);
    clients.push(...outcomes.filter(x=>x.status==="fulfilled").map(x=>x.value));
    assert.equal(clients.length,6,"cold-start acquisition failed");
    const peak=await count();assert.equal(peak,6);
    const start=performance.now();await assert.rejects(pools[0].connect(),/timeout/i);
    const elapsed=Math.round(performance.now()-start);assert(elapsed>=200&&elapsed<5000,"acquire deadline exceeded");
    const h=clients.at(-1);await h.query("BEGIN");await h.query("INSERT INTO compat_merchant.rollback_probe VALUES('uncommitted')");await h.query("ROLLBACK");
    assert.equal((await h.query("SELECT count(*)::int n FROM compat_merchant.rollback_probe")).rows[0].n,0);
    console.log(JSON.stringify({capacity:{instances:2,poolMax:2,worker:1,merchant:1,migrationReserve:1,operationalReserve:3,budget,configured,peak,acquireDeadlineMs:300,actualWaitMs:elapsed,rollback:true}}));
  }finally{
    for(const c of clients)c.release();
    await Promise.all(all.map(p=>p.end()));
    const deadline=Date.now()+5000;while(await count()&&Date.now()<deadline)await wait(20);
    assert.equal(await count(),0,"cold-start pool clients not released");
    console.log(JSON.stringify({cleanup:"capacity",remainingSessions:0}));
  }
}


// Account for actual installed URL SDK defaults (10 each), distinct owner
// pool, worker/operator/journal, another catalog read, merchant, migration
// and operational headroom. Reject an unsafe topology before launching it.
export function installedCapacityBudget(maxConnections,superuserReserved,instances=2){
  const limits={instances,sdkPerInstance:10,ownerRuntime:4,privacyWorker:1,privacyOperator:1,privacyJournal:1,diagnostics:1,merchantPerInstance:1,migration:1,operationalReserve:3};
  const budget=instances*(limits.sdkPerInstance+limits.merchantPerInstance)+limits.ownerRuntime+limits.privacyWorker+limits.privacyOperator+limits.privacyJournal+limits.diagnostics+limits.migration+limits.operationalReserve;
  assert(Number.isSafeInteger(maxConnections)&&Number.isSafeInteger(superuserReserved)&&budget<=maxConnections-superuserReserved,"installed topology exceeds connection budget");
  return {...limits,budget,configured:maxConnections,superuserReserved,nonReservedHeadroom:maxConnections-superuserReserved-budget};
}
