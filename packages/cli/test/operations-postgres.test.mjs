import assert from "node:assert/strict";
import { test } from "node:test";
import { startPostgres } from "../../core/test/integration/postgres.ts";
import { installedPgFixture } from "./fixtures/installed-pg-host.mjs";
import { pathToFileURL } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, existsSync, rmSync, symlinkSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const repo=resolve(dirname(fileURLToPath(import.meta.url)),"../../..");
const store=process.env.RQXP_TEST_STORE;
assert.ok(store,"Set RQXP_TEST_STORE to the isolated workspace store populated by frozen install.");
const env={...process.env};
for(const k of Object.keys(env)) if(/^(RQXP_|ROOQX_|STRIPE_|PAYSTACK_|FLUTTERWAVE_|ENCRYPTION_|DATABASE_URL$|CRON_SECRET$|NODE_ENV$|VERCEL)/.test(k))delete env[k];
const temp=mkdtempSync(join(tmpdir(),"rqxp-packed-"));
const packs=join(temp,"packs");mkdirSync(packs);
function run(command,args,cwd,extra={}) {
  const r=spawnSync(command,args,{cwd,env:{...env,...extra},encoding:"utf8",timeout:120000,maxBuffer:16*1024*1024});
  if(r.error)throw r.error;
  return r;
}
function ok(r){assert.equal(r.status,0,r.stdout+"\n"+r.stderr);}
const pinned={"kysely":"0.28.20","pg":"8.23.1","zod":"4.6.7","pg-connection-string":"2.14.1","pg-pool":"3.14.0","pg-protocol":"1.16.1","pg-types":"2.2.0","pgpass":"1.0.5","pg-cloudflare":"1.4.1","pg-int8":"1.0.1","postgres-array":"2.0.0","postgres-bytea":"1.0.1","postgres-date":"1.0.7","postgres-interval":"1.2.0","split2":"4.2.0","xtend":"4.0.2",
 "hono":"4.13.27","next":"15.5.31","react":"19.3.1","react-dom":"19.3.1","@next/env":"15.5.31","@swc/helpers":"0.5.15","caniuse-lite":"1.0.30001833","postcss":"8.4.31","styled-jsx":"5.1.6","tslib":"2.9.1","scheduler":"0.28.0","nanoid":"3.3.20","source-map-js":"1.3.0"};
const names={"@rooqx-pay/core":"rooqx-pay-core-0.0.0.tgz","@rooqx-pay/cli":"rooqx-pay-cli-0.0.0.tgz","rqxp":"rqxp-0.0.0.tgz"};
const tarballs=Object.fromEntries(Object.entries(names).map(([name,file])=>[name,"file:"+join(packs,file)]));
function json(file,value){writeFileSync(file,JSON.stringify(value,null,2)+"\n");}
function install(name,host={},extraPins={}) {
  const cwd=join(temp,name);mkdirSync(cwd);
  json(join(cwd,"package.json"),{name,version:"1.0.0",private:true,type:"module",dependencies:{...tarballs,...host}});
  // Pin the locked third-party runtime graph; these overrides apply only in disposable consumers.
  writeFileSync(join(cwd,"pnpm-workspace.yaml"),"autoInstallPeers: false\noverrides:\n"+Object.entries({...pinned,...tarballs,...extraPins}).map(([n,v])=>`  "${n}": "${v}"\n`).join(""));
  const r=run("pnpm",["install","--offline","--ignore-scripts","--no-optional","--store-dir",store],cwd);
  ok(r);console.log(name+" offline installation: "+r.stdout.split("\n").filter(l=>/Packages:|downloaded|Done in/.test(l)).join(" | "));
  for(const n of Object.keys(names))assert.ok(realpathSync(join(cwd,"node_modules",n)).startsWith(cwd+"/node_modules/.pnpm/"));
  return cwd;
}
function cli(cwd,args,{bin="rqxp",extra={}}={}){
  const r=run(join(cwd,"node_modules/.bin",bin),[...args,"--json"],cwd,extra);
  assert.equal(r.stderr,"");
  const value=JSON.parse(r.stdout);
  assert.equal(value.ok,r.status===0);
  return {code:value.code,data:value.data,status:r.status,raw:r.stdout};
}
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
function patchFile(path,content){const tmp=path+".replacement";writeFileSync(tmp,content);renameSync(tmp,path);}
function check(cwd,args,status,code,options){const value=cli(cwd,args,options);assert.equal(value.status,status);assert.equal(value.code,code);return value;}
/** Run the identical packed-consumer assertions against a disposable PG16 harness. */
export async function exercisePackedDatabase(h){
  let fixture;
  try{
    for(const n of ["core","cli","rqxp"])ok(run("pnpm",["pack","--pack-destination",packs],join(repo,"packages",n)));
    const cwd=install("operations-db-consumer");
    const roles={owner:"packed_owner",runtime:"packed_runtime",credentialWorker:"packed_worker",reporting:"packed_report",cleanup:"packed_cleanup",reportingEnvironment:"test"};
    const marker="SYNTHETIC_PACKED_PRIVATE_9989";
    const databaseName=(await h.client.query("SELECT pg_catalog.current_database() AS db")).rows[0].db;
    assert.equal(Number((await h.client.query("SHOW server_version_num")).rows[0].server_version_num)>=160000,true);
    for(const [key,role] of Object.entries(roles))if(key!=="reportingEnvironment")
      await h.client.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${marker}_${key}'`);
    await h.client.query(`GRANT CREATE ON DATABASE "${databaseName}" TO "${roles.owner}"`);
    const roleUrl=key=>{const u=new URL(h.databaseUrl);u.username=roles[key];u.password=marker+"_"+key;return u.toString();};
    const urls={DATABASE_URL:roleUrl("runtime"),RQXP_MIGRATION_DATABASE_URL:roleUrl("owner")};
    const target=schema=>({databaseName,schema,roles});
    const extra=schema=>({...urls,RQXP_INSTALLATION_TARGET:JSON.stringify(target(schema))});
    async function cmd(args,expected,code,schema,bin="rqxp",overrides={},json=true){
      const output=await new Promise((resolve,reject)=>{
        const child=spawn(join(cwd,"node_modules/.bin",bin),[...args,...(json?["--json"]:[])],{cwd,env:{...env,...extra(schema),...overrides},stdio:["ignore","pipe","pipe"]});
        let stdout="",stderr="";child.stdout.setEncoding("utf8").on("data",s=>stdout+=s);child.stderr.setEncoding("utf8").on("data",s=>stderr+=s);
        child.once("error",reject);const timer=setTimeout(()=>{child.kill("SIGKILL");reject(Error("CLI timeout"));},40000);
        child.once("close",status=>{clearTimeout(timer);resolve({status,stdout,stderr});});
      });
      assert.equal(output.stderr,"");assert.equal(output.status,expected);assert.ok(!output.stdout.includes(marker));
      if(!json)return output.stdout;
      const r=JSON.parse(output.stdout);assert.equal(r.code,code);return r;
    }
    const schema="packed_ops";
    const result=await cmd(["migrate","--apply"],0,"OK",schema,"rooqx-pay");
    assert.deepEqual(result.data,{status:"applied",appliedCount:7,alreadyAppliedCount:0,cleanupFailed:false});
    const snapshot=async()=>({
      history:(await h.client.query(`SELECT version,name,checksum,applied_at FROM "${schema}".rqxp_schema_migrations ORDER BY version`)).rows,
      seed:(await h.client.query(`SELECT id,slug FROM "${schema}".projects`)).rows,
      acl:(await h.client.query("SELECT c.relname,c.relowner,c.relacl::text FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 ORDER BY c.relname",[schema])).rows
    });
    const before=await snapshot();assert.equal(before.history.length,7);assert.equal(before.seed.length,1);
    const replay=await cmd(["migrate","--apply"],0,"OK",schema,"rqxp");
    assert.deepEqual(replay.data,{status:"applied",appliedCount:0,alreadyAppliedCount:7,cleanupFailed:false});
    fixture=await installedPgFixture({cwd,h,target:target(schema),runtimeUrl:urls.DATABASE_URL,workerUrl:roleUrl("credentialWorker")});
    const diag=await cmd(["doctor","--installed"],3,"UNAVAILABLE",schema,"rqxp",fixture.env);
    const status=name=>diag.data.checks.find(c=>c.check===name).status;
    assert.deepEqual(["connectivity","runtime_identity","schema_owner","runtime_permissions","migration_history"].map(status),
      ["pass","pass","pass","pass","unavailable"]);
    assert.equal(status("plan_drift"),"unavailable");assert.equal(status("last_successful_run"),"pass"); // controlled sweep transport, not real socket PG
    assert.deepEqual(await snapshot(),before);
    console.log("packed empty install 7, replay 0+7; restricted diagnostics pass/pass/pass/pass/unavailable; unchanged snapshot");
    // A zero-pending replay is still an installation authority operation. Direct role
    // drift must fail without reporting a commit or repairing the operator's grant.
    await h.client.query(`GRANT CREATE ON SCHEMA "${schema}" TO "${roles.runtime}"`);
    try{
      const unsafe=await snapshot();
      const schemaAcl=(await h.client.query("SELECT nspacl::text FROM pg_namespace WHERE nspname=$1",[schema])).rows;
      const denied=await cmd(["migrate","--apply"],1,"FAILED",schema);
      assert.equal(denied.ok,false);
      assert.deepEqual(denied.data,{status:"failed",reason:"runner_rejected"});
      assert.ok(!denied.message.includes("Migration committed"));
      assert.deepEqual(await snapshot(),unsafe);
      assert.deepEqual((await h.client.query("SELECT nspacl::text FROM pg_namespace WHERE nspname=$1",[schema])).rows,schemaAcl);
    }finally{await h.client.query(`REVOKE CREATE ON SCHEMA "${schema}" FROM "${roles.runtime}"`);}
    const safeReplay=await cmd(["migrate","--apply"],0,"OK",schema,"rooqx-pay");
    assert.deepEqual(safeReplay.data,{status:"applied",appliedCount:0,alreadyAppliedCount:7,cleanupFailed:false});
    assert.deepEqual(await snapshot(),before);
    console.log("packed unsafe runtime CREATE replay denied with exit 1; direct grant/history unchanged; clean replay 0+7");
    await h.client.query(`GRANT SELECT ON "${schema}".rqxp_schema_migrations TO "${roles.runtime}"`);
    const readable=await cmd(["doctor","--installed"],3,"UNAVAILABLE",schema,"rooqx-pay",fixture.env);
    assert.equal(readable.data.checks.find(c=>c.check==="migration_history").status,"pass");
    for(const name of ["mode","account","signing","last_successful_run","keyring"])assert.equal(readable.data.checks.find(c=>c.check===name).status,"pass");
    // Exercise real packed clients through authenticated host, provider double
    // persisted independently, no actual provider call; restart and recover
    // the same command after deliberately losing the synthetic send reply.
    const financial=async()=> (await h.client.query(`SELECT (SELECT count(*) FROM "${schema}".payments)::int AS payments,
      (SELECT count(*) FROM "${schema}".subscriptions)::int AS subscriptions,
      (SELECT count(*) FROM "${schema}".purchase_receipts)::int AS receipts,
      (SELECT count(*) FROM "${schema}".entitlement_grants)::int AS grants`)).rows[0];
    const unchanged=await financial();
    const applied=await cmd(["plans:sync","--apply","--plan-key","pro","--approval","fixture-plan"],1,"FAILED",schema,"rqxp",fixture.env);
    assert.equal(applied.data.status,"review_required");assert.ok(applied.data.commandId);
    assert.equal(fixture.countSends(),1);
    await fixture.restart();
    const recovered=await cmd(["plans:sync","--recover","--command",applied.data.commandId],0,"OK",schema,"rooqx-pay",fixture.env);
    assert.ok(recovered.data.revisionId);assert.equal(fixture.countSends(),1);
    const replayPlan=await cmd(["plans:sync","--apply","--plan-key","pro","--approval","fixture-plan"],0,"OK",schema,"rqxp",fixture.env);
    assert.equal(replayPlan.data.revisionId,recovered.data.revisionId);assert.equal(fixture.countSends(),1);
    fixture.approveComparison(recovered.data.revisionId);
    const difference=await cmd(["plans:sync","--compare","--plan-key","pro","--revision",recovered.data.revisionId],0,"OK",schema,"rooqx-pay",fixture.env);
    assert.deepEqual(difference.data.differences,[]);
    assert.equal((await h.client.query(`SELECT count(*)::int AS n FROM "${schema}".provider_plans`)).rows[0].n,1);
    const conflict=await cmd(["plans:sync","--apply","--plan-key","conflict","--approval","fixture-conflict"],1,"FAILED",schema,"rqxp",fixture.env);
    assert.equal(conflict.data.status,"review_required");assert.ok(conflict.data.commandId);
    assert.equal(fixture.countSends(),2);
    fixture.clearContradiction();
    const conflictedRecovery=await cmd(["plans:sync","--recover","--command",conflict.data.commandId],1,"FAILED",schema,"rooqx-pay",fixture.env);
    assert.equal(conflictedRecovery.data.status,"review_required");assert.equal(fixture.countSends(),2);
    assert.equal((await h.client.query(`SELECT count(*)::int AS n FROM "${schema}".provider_plans`)).rows[0].n,1);

    const rotated=await cmd(["vault:rotate","--apply","--approval","fixture-rotation","--limit","1"],0,"OK",schema,"rqxp",fixture.env);
    assert.equal(rotated.data.rewrapped,1);assert.equal(rotated.data.remaining,0);assert.equal(rotated.data.complete,true);
    assert.deepEqual(rotated.data.versionCounts,[{version:2,count:1}]);assert.equal(rotated.data.verifiedRows,1);assert.equal(rotated.data.coverage,"complete");
    const old=(await h.client.query(`SELECT key_version,nonce,tag,ciphertext FROM "${schema}".encrypted_secrets WHERE secret_ref=$1`,[fixture.secretId])).rows[0];
    assert.equal(old.key_version,2);
    const replayVault=await cmd(["vault:rotate","--apply","--approval","fixture-rotation","--limit","1"],0,"OK",schema,"rooqx-pay",fixture.env);
    assert.equal(replayVault.data.rewrapped,0);assert.deepEqual(replayVault.data.versionCounts,[{version:2,count:1}]);
    assert.deepEqual((await h.client.query(`SELECT key_version,nonce,tag,ciphertext FROM "${schema}".encrypted_secrets WHERE secret_ref=$1`,[fixture.secretId])).rows[0],old);
    const rotateArgs=ref=>["vault:rotate","--apply","--approval",ref,"--limit","1"];
    const multiSnapshot=async()=> (await h.client.query(`SELECT secret_ref,key_version,nonce,tag,ciphertext FROM "${schema}".encrypted_secrets WHERE secret_ref=ANY($1::uuid[]) ORDER BY secret_ref`,[fixture.multiIds])).rows;
    const initialMulti=await multiSnapshot(),initialJournal=fixture.journalCounts();
    for(const n of [25,26]){
      const denied=await cmd(rotateArgs("fixture-oversize-"+n),1,"FAILED",schema,"rqxp",fixture.env);
      assert.deepEqual(denied.data,{status:"denied"});
    }
    assert.deepEqual(await multiSnapshot(),initialMulti);assert.deepEqual(fixture.journalCounts(),initialJournal);
    const empty=await cmd(rotateArgs("fixture-empty"),0,"OK",schema,"rooqx-pay",fixture.env);
    assert.equal(empty.data.complete,true);assert.equal(empty.data.verifiedRows,0);assert.deepEqual(empty.data.versionCounts,[]);
    const emptyPartial=await cmd(rotateArgs("fixture-empty-partial"),3,"UNAVAILABLE",schema,"rqxp",fixture.env);
    assert.equal(emptyPartial.data.complete,false);assert.equal(emptyPartial.data.remaining,null);assert.deepEqual(emptyPartial.data.versionCounts,[]);
    const missing=await cmd(rotateArgs("fixture-empty-mismatch"),1,"FAILED",schema,"rqxp",fixture.env);
    assert.deepEqual(missing.data,{status:"denied"});assert.deepEqual(fixture.journalCounts(),initialJournal);
    fixture.checkpointFault("vault.done",true);
    let uncertain;
    const gate=fixture.pauseNextInventory();
    const firstMulti=cmd(rotateArgs("fixture-multi"),3,"UNAVAILABLE",schema,"rqxp",fixture.env);
    try{
      // Wait for the first command to hold the real server-side authority fence.
      // A concurrent request must not enter the worker or reserve another row.
      await Promise.race([gate.ready,firstMulti.then(()=>{throw Error("first worker did not reach fence");})]);
      const concurrent=await cmd(rotateArgs("fixture-multi"),1,"FAILED",schema,"rooqx-pay",fixture.env);
      assert.deepEqual(concurrent.data,{status:"outcome_unknown"});
      assert.deepEqual(fixture.journalCounts(),initialJournal);
    }finally{
      gate.release();
      try{uncertain=await firstMulti;}finally{fixture.checkpointFault("vault.done",false);}
    }
    assert.equal(uncertain.data.status,"partial");assert.equal(uncertain.data.unknown,1);assert.equal(uncertain.data.complete,false);
    assert.equal(uncertain.data.coverage,"partial");assert.equal(uncertain.data.verifiedRows,2);
    assert.deepEqual(uncertain.data.versionCounts,[{version:1,count:1},{version:2,count:1}]);
    const lost=await multiSnapshot();assert.equal(lost.filter(r=>r.key_version===2).length,1);
    assert.equal(fixture.journalCounts()["vault.claim"],initialJournal["vault.claim"]+1);
    assert.equal(fixture.journalCounts()["vault.done"],initialJournal["vault.done"]);
    await fixture.restart(); // New process-owned host/store, reversed inventory
    const second=await cmd(rotateArgs("fixture-multi"),3,"UNAVAILABLE",schema,"rooqx-pay",fixture.env);
    assert.equal(second.data.rewrapped,1);assert.equal(second.data.complete,false);assert.equal(second.data.coverage,"partial");
    assert.deepEqual(second.data.versionCounts,[{version:2,count:2}]);
    const reconciled=await cmd(rotateArgs("fixture-multi"),0,"OK",schema,"rqxp",fixture.env);
    assert.equal(reconciled.data.rewrapped,0);assert.equal(reconciled.data.alreadyCurrent,1);
    assert.equal(reconciled.data.complete,true);assert.deepEqual(reconciled.data.versionCounts,[{version:2,count:2}]);
    const finalMulti=await multiSnapshot(),journalEnd=fixture.journalCounts();
    assert.deepEqual(finalMulti.find(r=>r.secret_ref===lost.find(r=>r.key_version===2).secret_ref),lost.find(r=>r.key_version===2));
    assert.equal(journalEnd["vault.claim"],initialJournal["vault.claim"]+2);
    assert.equal(journalEnd["vault.nonce"],initialJournal["vault.nonce"]+2);
    assert.equal(journalEnd["vault.done"],initialJournal["vault.done"]+2);
    for(const bin of ["rqxp","rooqx-pay"]){
      const replay=await cmd(rotateArgs("fixture-multi"),0,"OK",schema,bin,fixture.env);
      assert.equal(replay.data.rewrapped,0);assert.deepEqual(replay.data.versionCounts,[{version:2,count:2}]);
      const text=await cmd(rotateArgs("fixture-multi"),0,"OK",schema,bin,fixture.env,false);
      assert.match(text,/Key-version counts cover 2 of 2 approved rows/);assert.match(text,/"versionCounts"/);
      for(const id of fixture.multiIds)assert.ok(!text.includes(id));
    }
    assert.deepEqual(await multiSnapshot(),finalMulti);assert.deepEqual(fixture.journalCounts(),journalEnd);
    fixture.changeMultiApproval();
    const changed=await cmd(rotateArgs("fixture-multi"),3,"UNAVAILABLE",schema,"rooqx-pay",fixture.env);
    assert.equal(changed.data.rewrapped,0);assert.equal(changed.data.complete,false);assert.equal(changed.data.reviewRequired,2);
    assert.deepEqual(await multiSnapshot(),finalMulti);
    assert.equal(fixture.journalCounts()["vault.nonce"],journalEnd["vault.nonce"]);
    console.log("vault current-purpose lane: 0/1/2 rows, 25/26 denied before row admission, lost checkpoint, bounded restart/reorder, exact recovery, both bins version counts, changed approval no re-encryption");
    fixture.setWebhookScenario("live");
    await cmd(["webhook-test","--installed","--mode","test","--provider","stripe"],1,"FAILED",schema,"rqxp",fixture.env);
    fixture.setWebhookScenario("foreign");
    await cmd(["webhook-test","--installed","--mode","test","--provider","stripe"],1,"FAILED",schema,"rqxp",fixture.env);
    fixture.setWebhookScenario("valid");
    await cmd(["webhook-test","--installed","--mode","test","--provider","stripe"],0,"OK",schema,"rqxp",fixture.env);
    await cmd(["webhook-test","--installed","--mode","test","--provider","stripe"],1,"FAILED",schema,"rooqx-pay",fixture.env);
    assert.equal((await h.client.query(`SELECT count(*)::int AS n FROM "${schema}".webhook_events`)).rows[0].n,1);
    fixture.setWebhookScenario("uncertain");fixture.checkpointFault("webhook.receipt",true);
    try{
      const uncertainWebhook=await cmd(["webhook-test","--installed","--mode","test","--provider","stripe"],1,"FAILED",schema,"rooqx-pay",fixture.env);
      assert.deepEqual(uncertainWebhook.data,{status:"outcome_unknown"});
    }finally{fixture.checkpointFault("webhook.receipt",false);}
    assert.equal((await h.client.query(`SELECT count(*)::int AS n FROM "${schema}".webhook_events`)).rows[0].n,2);
    fixture.revoke("webhook:test");
    const revoked=await cmd(["webhook-test","--installed","--mode","test","--provider","stripe"],1,"FAILED",schema,"rqxp",fixture.env);
    assert.deepEqual(revoked.data,{status:"denied"});
    assert.equal((await h.client.query(`SELECT count(*)::int AS n FROM "${schema}".webhook_events`)).rows[0].n,2);
    assert.deepEqual(await financial(),unchanged);
    console.log("installed pack flow: exact local plan provider fixture (lost reply/restart/readback/replay), independently fenced worker and durable test inbox; unchanged financial counts");

    await h.client.query(`UPDATE "${schema}".rqxp_schema_migrations SET checksum=repeat('a',64) WHERE version=3`);
    const damaged=await cmd(["doctor","--installed"],1,"CONFIG_INVALID",schema,"rqxp",fixture.env);
    assert.equal(damaged.data.checks.find(c=>c.check==="migration_history").detail,"history_mismatch");
    const damagedSnapshot=await snapshot();
    const fail=await cmd(["migrate","--apply"],1,"FAILED",schema);
    assert.notEqual(fail.data.status,"applied");assert.deepEqual(await snapshot(),damagedSnapshot);
    // Prove no privileged fallback and no history alteration after mismatched input.
    await cmd(["migrate","--apply"],1,"CONFIG_INVALID","packed_denied","rqxp",{RQXP_MIGRATION_DATABASE_URL:urls.DATABASE_URL});
    assert.equal((await h.client.query("SELECT nspname FROM pg_namespace WHERE nspname='packed_denied'")).rows.length,0);
    console.log("readable checksums pass; damaged history fails doctor and installer without a write; runtime credential denied");
    await fixture.close();fixture=undefined;
    // Pool end callbacks can precede actual backend disappearance. Observe the
    // dedicated sessions, not an arbitrary sleep.
    const drainDeadline=Date.now()+5000;
    while(Date.now()<drainDeadline){
      const row=(await h.client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename=ANY($1::text[])",[[roles.owner,roles.runtime,roles.credentialWorker]])).rows[0];
      if(row.n===0)break;
      await delay(25);
    }
    assert.equal((await h.client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename=ANY($1::text[])",[[roles.owner,roles.runtime,roles.credentialWorker]])).rows[0].n,0);
    const concurrent=await Promise.all([cmd(["migrate","--apply"],0,"OK","packed_race"),cmd(["migrate","--apply"],0,"OK","packed_race")]);
    assert.deepEqual(concurrent.map(r=>r.data.appliedCount).sort(),[0,7]);
    assert.equal((await h.client.query("SELECT count(*)::int AS n FROM packed_race.rqxp_schema_migrations")).rows[0].n,7);
    assert.equal((await h.client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename=ANY($1::text[])",[[roles.owner,roles.runtime]])).rows[0].n,0);
    console.log("concurrent packed installers: exactly seven versions once, zero leaked owner/runtime sessions");
    const signalSchema="packed_signal";
    // Derive the existing F26 lock key independently for the fixture only.
    const frames=["rooqx_pay:migration_lock:v1",databaseName,signalSchema].flatMap(v=>{
      const bytes=Buffer.from(v);const length=Buffer.alloc(4);length.writeUInt32BE(bytes.length);return [length,bytes];
    });
    const lock=createHash("sha256").update(Buffer.concat(frames)).digest().readBigInt64BE();
    await h.client.query("BEGIN");
    let child;
    let resultPromise;
    let signalSent=false;
    try{
      await h.client.query("SELECT pg_advisory_xact_lock($1::bigint)",[String(lock)]);
      child=spawn(join(cwd,"node_modules/.bin/rqxp"),["migrate","--apply","--json"],{cwd,env:{...env,...extra(signalSchema)},stdio:["ignore","pipe","pipe"]});
      resultPromise=new Promise((resolve,reject)=>{
        let stdout="",stderr="";child.stdout.setEncoding("utf8").on("data",s=>stdout+=s);child.stderr.setEncoding("utf8").on("data",s=>stderr+=s);
        child.once("error",reject);child.once("close",status=>resolve({status,stdout,stderr}));
      });
      const deadline=Date.now()+8000;
      let waiting=false;
      while(Date.now()<deadline){
        await h.client.query("SELECT pg_catalog.pg_stat_clear_snapshot()");
        const row=(await h.client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock' AND wait_event='advisory'",[roles.owner])).rows[0];
        if(row.n===1){waiting=true;break;}
        await delay(25);
      }
      assert.equal(waiting,true,"installer must be visibly blocked on the real advisory lock");
      signalSent=child.kill("SIGTERM");assert.equal(signalSent,true);
    }finally{await h.client.query("ROLLBACK");if(!signalSent&&resultPromise)await resultPromise;}
    const signalResult=await resultPromise;
    assert.equal(signalResult.stderr,"");assert.equal(signalResult.status,0);assert.ok(!signalResult.stdout.includes(marker));
    assert.deepEqual(JSON.parse(signalResult.stdout).data,{status:"applied",appliedCount:7,alreadyAppliedCount:0,cleanupFailed:false});
    assert.equal((await h.client.query("SELECT count(*)::int AS n FROM packed_signal.rqxp_schema_migrations")).rows[0].n,7);
    assert.equal((await h.client.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename=ANY($1::text[])",[[roles.owner,roles.runtime]])).rows[0].n,0);
    console.log("SIGTERM while actual installer waits for lock: confirmed commit reported, exact history, no leaked sessions");
  }finally{try{await fixture?.close();}finally{rmSync(temp,{recursive:true,force:true});}}
}
// Direct node --test invocation always uses the existing official Docker helper.
// The exported assertions may also be invoked by a separate disposable PG16 evidence runner;
// that does not replace or change this Docker gate.
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  test("packed CLI actual PostgreSQL 16 migration and installed diagnostics",async()=>{
    let h;
    try{h=await startPostgres();await exercisePackedDatabase(h);}
    finally{try{if(h)await h.stop();}finally{rmSync(temp,{recursive:true,force:true});}}
  });
}
