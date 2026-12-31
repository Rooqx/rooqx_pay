import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readlinkSync,realpathSync,statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
const [kind,runtimePath,ownerPath,focus]=process.argv.slice(2);
assert(["node","hono","next"].includes(kind));
const parent=readlinkSync("/proc/self/ns/net"),source=realpathSync(process.cwd()),runtime=realpathSync(runtimePath),owner=realpathSync(ownerPath);
const dc=(args,{allowFailure=false,env=process.env,timeout=60000}={})=>{
  const r=spawnSync("docker",args,{env,encoding:"utf8",timeout,maxBuffer:16*1024*1024});
  if(!allowFailure)assert(!r.error&&r.status===0,"Docker isolated fixture command failed: "+args.slice(0,2).join(" "));
  return r;
};
const hostBinary=path=>{
  const r=spawnSync("sha256sum",[path],{encoding:"utf8",timeout:60000});
  assert(!r.error&&r.status===0,"actual runtime binary hash failed");
  const sha256=r.stdout.trim().split(/\s/)[0];assert.match(sha256,/^[a-f0-9]{64}$/);
  assert(statSync(path).isFile());return sha256;
};
const runtimeHash=hostBinary(runtime),ownerHash=hostBinary(owner);
assert(dc(["context","inspect","--format","{{.Endpoints.docker.Host}}"]).stdout.trim().startsWith("unix://"));
dc(["image","inspect","postgres:16"]);
assert(focus===undefined||focus==="hosted_page"||focus==="mixed-ownership"||focus==="expiry-controls"||focus==="witness-after-response"||focus==="historical-volume"||focus==="rate-limit"||focus==="browser-ack-loss"||focus==="claim-boundaries"||focus==="cancel-after-dispatch"||focus==="identity-conflict"||focus==="stale-lease","focused scenario only");
for(const scenario of focus==="claim-boundaries"?["before-claim-crash","journal-partial-crash","before-send-crash"]:focus==="expiry-controls"?["missing-expiry","expired-expiry"]:focus?[focus]:["hosted_page","custom","redirect","lost","cancelled","known-only","response-loss"]){
  const suffix=randomBytes(8).toString("hex"),name="rqxp043-deploy-"+suffix,password=randomBytes(32).toString("hex");
  let cid,volumes=[];
  try{
    cid=dc(["run","--pull","never","-d","--network","none","--name",name,"--label","rqxp.compatibility="+name,
      "-e","POSTGRES_PASSWORD","-e","POSTGRES_DB=rqxp043","--mount","type=bind,src="+source+",dst=/source,readonly",
      "--mount","type=bind,src="+runtime+",dst=/rqxp-runtime-source,readonly","--mount","type=bind,src="+owner+",dst=/rqxp-node24-source,readonly",
      "postgres:16","-c","listen_addresses=127.0.0.1","-c","max_connections=48"],{env:{...process.env,POSTGRES_PASSWORD:password}}).stdout.trim();
    assert.match(cid,/^[a-f0-9]{64}$/);
    const inspect=JSON.parse(dc(["inspect",cid]).stdout)[0];
    assert.equal(inspect.HostConfig.NetworkMode,"none");assert(Object.values(inspect.NetworkSettings.Ports??{}).every(x=>x===null),"published port forbidden");
    volumes=inspect.Mounts.filter(m=>m.Type==="volume").map(m=>m.Name);
    const deadline=Date.now()+60000;let ready=false;
    while(Date.now()<deadline){if(dc(["exec",cid,"pg_isready","-h","127.0.0.1","-d","rqxp043"],{allowFailure:true}).status===0){ready=true;break;}await wait(250);}
    assert(ready,"isolated PG16 not ready");
    // The package-manager cache may protect the pinned Node binary with a
    // mode that prevents another UID from executing the bind mount. Copy
    // exactly its bytes into this disposable container, root-owned 0755;
    // never chmod the original or elevate the fixture runtime/owner account.
    dc(["exec",cid,"sh","-c","install -m 0755 -o 0 -g 0 /rqxp-runtime-source /rqxp-runtime && install -m 0755 -o 0 -g 0 /rqxp-node24-source /rqxp-node24"]);
    const binaryEvidence=(name,path,expected,uid)=>{
      const observed=dc(["exec",cid,"sha256sum",path]).stdout.trim().split(/\s/)[0];assert.equal(observed,expected);
      const mode=dc(["exec",cid,"stat","-c","%a:%u:%g",path]).stdout.trim();assert.equal(mode,"755:0:0");
      const version=dc(["exec","--user",uid+":21002",cid,path,"--version"]).stdout.trim();
      assert(name==="runtime"?/^v(?:22\.14\.0|24\.\d+\.\d+)$/.test(version):/^v24\.\d+\.\d+$/.test(version));
      console.log(JSON.stringify({fixture:"isolated-node-binary",scenario,name,version,sha256:observed,mode:"0755",ownerUid:0,executionUid:uid,exactSourceBytes:true}));
    };
    binaryEvidence("runtime","/rqxp-runtime",runtimeHash,21002);binaryEvidence("owner","/rqxp-node24",ownerHash,21001);
    dc(["exec",cid,"sh","-c","mkdir /work /owner-work && cp -a /source/. /work && cp -a /source/. /owner-work && chmod 755 /work /owner-work && chmod -R a+rX,go-w /owner-work"]);
    const run=dc(["exec","-w","/work",cid,"/rqxp-node24","stripe-deployed-rehearsal.mjs",kind,"/rqxp-runtime",scenario,parent],{allowFailure:true,timeout:540000});
    // Emit only structured sanitized receipt from successful child. Never
    // print arbitrary private config, tokens, secrets or framework logs.
    const structured=(run.stdout??"").split("\n").flatMap(l=>{try{return [JSON.parse(l)];}catch{return [];}});
    const phases=structured.filter(x=>x.fixture==="http-phase"||x.fixture==="next-origin");
    for(const phase of phases)console.log(JSON.stringify(phase));
    const rows=structured.filter(x=>x.fixture===(["journal-partial-crash","before-send-crash"].includes(scenario)?"actual-deployed-claim-boundary-oracle":scenario==="cancel-after-dispatch"?"actual-deployed-late-capture-oracle":scenario==="mixed-ownership"?"actual-deployed-mixed-ownership-oracle":scenario==="cancelled"?"actual-deployed-cancellation-oracle":"actual-deployed-financial-oracle"));
    if(run.status!==0||run.error){
      for(const x of structured.filter(x=>x.fixture==="historical-threshold"))console.log(JSON.stringify(x));
      const lines=(run.stderr??"").split("\n").filter(l=>/Error:|AssertionError:|installed checkout (?:client|transport|owner|unavailable|failed|denied)/.test(l)).map(l=>l.replace(/(sk_test_|whsec_)[A-Za-z0-9_]+/g,"[redacted]").replace(/postgres(?:ql)?:\/\/\S+/g,"postgresql://[redacted]").replace(/\/api\/pay\/checkout\/[A-Za-z0-9_-]{43}/g,"/api/pay/checkout/[redacted]")).slice(0,20);
      console.log(JSON.stringify({scenario,exit:run.status??run.signal,error:run.error?.code??null,diagnostic:lines,completedHttpPhases:phases.length}));
      throw Error("actual isolated deployed scenario failed: "+scenario);
    }
    if(scenario==="historical-volume"){const thresholds=structured.filter(x=>x.fixture==="historical-threshold");assert.deepEqual(thresholds.map(x=>[x.history,x.status]),[[999,200],[1000,200],[1001,200]]);for(const row of thresholds)console.log(JSON.stringify(row));const proof=structured.filter(x=>x.fixture==="historical-volume");assert.equal(proof.length,1);assert.equal(proof[0].history,1001);assert.equal(proof[0].unchanged,true);assert.equal(proof[0].providerMutations,1);console.log(JSON.stringify(proof[0]));}
    if(scenario==="rate-limit"){const row=structured.filter(x=>x.fixture==="installed-rate-limit");assert.equal(row.length,1);assert.equal(row[0].noEarlyReads,true);assert.equal(row[0].noDuplicateMutation,true);console.log(JSON.stringify(row[0]));}
    if(scenario==="browser-ack-loss"){const row=structured.filter(x=>x.fixture==="browser-ack-loss");assert.equal(row.length,1);assert.equal(row[0].actualHttpResponseDropped,true);assert.equal(row[0].oneMutation,true);console.log(JSON.stringify(row[0]));}
    if(scenario==="before-claim-crash"){const proof=structured.filter(x=>x.fixture==="claim-boundary");assert.equal(proof.length,1);assert.equal(proof[0].rolledBackClaim,true);assert.equal(proof[0].providerMutations,1);console.log(JSON.stringify(proof[0]));}
    if(scenario==="identity-conflict"){const bad=structured.filter(x=>x.fixture==="wrong-remote-identity"),conflict=structured.filter(x=>x.fixture==="conflicting-genuine-capture");assert.equal(bad.length,1);assert.equal(conflict.length,1);assert.equal(bad[0].noFalseCapture,true);assert.equal(conflict[0].evidenceRetained,true);console.log(JSON.stringify(bad[0]));console.log(JSON.stringify(conflict[0]));}
    if(scenario==="stale-lease"){const proof=structured.filter(x=>x.fixture==="installed-stale-lease");assert.equal(proof.length,1);assert.equal(proof[0].newerFinancialEvidenceUnchanged,true);assert.equal(proof[0].staleReplyReturned,true);console.log(JSON.stringify(proof[0]));}
    if(scenario==="known-only"){const known=structured.filter(x=>x.fixture==="known-id-cron-only");assert.equal(known.length,1);console.log(JSON.stringify(known[0]));}
    if(scenario==="response-loss"){const crash=structured.filter(x=>x.fixture==="post-response-crash");assert.equal(crash.length,1);console.log(JSON.stringify(crash[0]));}
    if(scenario==="missing-expiry"||scenario==="expired-expiry"){const expiry=structured.filter(x=>x.fixture==="invalid-provider-expiry");assert.equal(expiry.length,1);console.log(JSON.stringify(expiry[0]));}
    if(scenario==="witness-after-response"){const w=structured.filter(x=>x.fixture==="witness-after-response");assert.equal(w.length,1);console.log(JSON.stringify(w[0]));}
    assert.equal(rows.length,1);assert.equal(rows[0].scenario,scenario);assert.equal(rows[0].captures,["cancelled","journal-partial-crash","before-send-crash"].includes(scenario)?0:1);
    const history=structured.filter(x=>x.fixture==="migration-history-admission");assert.equal(history.length,1);assert.equal(history[0].before,"unavailable");assert.equal(history[0].after,"pass");console.log(JSON.stringify(history[0]));
    const negatives=structured.filter(x=>x.fixture==="installed-negative");if(scenario==="hosted_page")assert.deepEqual(negatives.map(x=>x.control),["missing-recovery-grant","alternate-presentation","wrong-customer","wrong-provider","different-currency","wrong-mode","revoked-api-version","revoked-signing-version","stale-restore-epoch","expired-independent-qualification"]);for(const n of negatives)console.log(JSON.stringify(n));
    const cleanup=structured.filter(x=>x.cleanup==="installed-owner-runtime-postgres");assert.equal(cleanup.length,1);assert.equal(cleanup[0].remainingSessions,0);
    const capacity=structured.filter(x=>x.capacity);assert.equal(capacity.length,1);
    const installedCapacity=structured.filter(x=>x.fixture==="installed-capacity");assert.equal(installedCapacity.length,1);assert(installedCapacity[0].actualPeak>0);console.log(JSON.stringify(installedCapacity[0]));
    console.log(JSON.stringify(rows[0]));console.log(JSON.stringify(cleanup[0]));console.log(JSON.stringify(capacity[0]));
  }finally{
    if(!cid){const r=dc(["inspect",name,"--format","{{.Id}} {{index .Config.Labels \"rqxp.compatibility\"}}"],{allowFailure:true});if(r.status===0){const [owned,label]=r.stdout.trim().split(" ");assert.equal(label,name);cid=owned;}}
    if(cid){
      const owned=JSON.parse(dc(["inspect",cid]).stdout)[0];assert.equal(owned.Config.Labels["rqxp.compatibility"],name);
      if(!volumes.length)volumes=owned.Mounts.filter(m=>m.Type==="volume").map(m=>m.Name);
      dc(["rm","-fv",cid]);assert.equal(dc(["ps","-aq","--filter","label=rqxp.compatibility="+name]).stdout.trim(),"");
      const all=dc(["volume","ls","--format","{{.Name}}"]).stdout.split("\n");for(const v of volumes)assert(!all.includes(v));
      console.log(JSON.stringify({cleanup:"isolated-deployed-container",scenario,containerAbsent:true,volumesAbsent:volumes.length}));
    }
  }
}
