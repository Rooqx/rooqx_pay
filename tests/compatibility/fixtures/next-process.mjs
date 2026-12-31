import { spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";

/** Redact fixture secrets and URLs before any child output enters evidence. */
export function sanitizeNextOutput(text,privateValues=[],cwd=process.cwd()){
  let safe=String(text??"");
  for(const value of [...new Set(privateValues.filter(v=>typeof v==="string"&&v.length>=8))].sort((a,b)=>b.length-a.length))
    safe=safe.replaceAll(value,"[fixture-redacted]");
  return safe.replaceAll(cwd,"<consumer>")
    .replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi,"postgresql://[redacted]")
    .replace(/https?:\/\/[^\s"'<>]+/gi,"[url-redacted]")
    .replace(/(\/api\/pay\/(?:checkout|sessions)\/)[A-Za-z0-9_-]{43}(?=[\/\s"'?\\]|$)/g,"$1[capability-redacted]")
    .replace(/(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g,"[redacted]")
    .replace(/(?:sk|whsec)_test_[A-Za-z0-9_]+/g,"[synthetic-redacted]")
    .replace(/[a-f0-9]{64,}/gi,"[fixture-redacted]");
}
function collect(stream){
  const limit=128*1024,parts=[];
  let bytes=0;
  stream.on("data",part=>{
    bytes+=part.length;
    if(bytes<=limit)parts.push(part);
    else parts.length=0;
  });
  return ()=>({bytes,output:bytes<=limit?Buffer.concat(parts).toString("utf8"):"[bounded diagnostic output omitted; limit exceeded]"});
}
async function bounded(promise,ms){
  const abort=new AbortController();
  try{return await Promise.race([promise,wait(ms,null,{signal:abort.signal})]);}
  finally{abort.abort();}
}

/** Require the actual mounted route AND a matching runtime configuration receipt.
 * An arbitrary HTTP500, wrong posture/runtime, or unrelated error cannot pass denial. */
export function admissionMatches({status,stdout,mode,runtime}){
  const markers=String(stdout).split("\n").filter(l=>l.trim().startsWith("{")).flatMap(l=>{
    try{return [JSON.parse(l.trim())];}catch{return [];}
  });
  const expected={fixture:"next-runtime-admission",nodeRuntime:runtime,
    nodeEnv:mode==="next-local"?"development":"production",
    deployment:mode==="next-deployed"?"deployed":"local",environment:"test",syntheticCheckout:mode!=="next-deployed"};
  const exact=markers.some(m=>Object.keys(expected).every(k=>m[k]===expected[k]));
  if(!exact)return false;
  if(mode==="next-denial")return status===500&&markers.some(m=>m.fixture==="next-runtime-rejection"&&m.validationDenied===true&&m.code==="VALIDATION_ERROR"&&m.outcome==="not_applied");
  const bindingDenied=mode!=="next-deployed"||markers.some(m=>m.fixture==="next-deployed-synthetic-denial"&&m.code==="VALIDATION_ERROR"&&m.outcome==="not_applied");
  return status===405&&bindingDenied&&!markers.some(m=>m.fixture==="next-runtime-rejection");
}

/** Only a pre-admitted, same-port loopback spelling may describe the fixture's
 * origin. This choice occurs before checkout issuance/SDK configuration, not
 * in a payment handler or from arbitrary user input. */
export function trustedNextOrigin(receipt,transportOrigin){
  const port=new URL(transportOrigin).port;
  const permitted=new Set([`http://127.0.0.1:${port}`,`http://localhost:${port}`]);
  if(!receipt||!permitted.has(receipt.origin))throw Error("Next origin is not the pre-admitted same-port loopback");
  return receipt.origin;
}

/** Wait for actual mounted route, not just a listening port or startup banner. */
export async function launchReadyNext({executable,args,env,origin,privateValues=[],timeoutMs=30000,report=console.log,mode,runtime,originProbe=false}){
  const child=spawn(executable,args,{env,detached:true,stdio:["ignore","pipe","pipe"]});
  let ended=false,spawnError=null,exitCode=null,exitSignal=null;
  const stdout=collect(child.stdout),stderr=collect(child.stderr);
  child.on("error",e=>{spawnError={code:e.code??null,message:sanitizeNextOutput(e.message,privateValues)};});
  const closed=new Promise(resolve=>child.once("close",(code,signal)=>{
    ended=true;exitCode=code;exitSignal=signal;resolve({code,signal});
  }));
  const statuses={},errors={};
  const increment=(counts,key)=>{counts[key]=(counts[key]??0)+1;};
  const begin=performance.now();
  let ready=false,stopResult;
  function evidence(label){
    const out=stdout(),err=stderr();
    report(JSON.stringify({label,elapsedMs:Math.round(performance.now()-begin),ready,exitCode,exitSignal,spawnError,
      statuses,errors,stdoutBytes:out.bytes,stderrBytes:err.bytes,
      stdout:sanitizeNextOutput(out.output,privateValues),stderr:sanitizeNextOutput(err.output,privateValues)}));
  }
  async function stop(){
    if(stopResult)return stopResult;
    stopResult=(async()=>{
      try{
        if(!ended&&child.pid){
          // Signal only the detached group owned by this launch. Wait for its
          // real close event so stdout/stderr and actual exit status are retained.
          try{process.kill(-child.pid,"SIGTERM");}
          catch(e){if(e.code!=="ESRCH")throw e;}
          if(await bounded(closed,10000)===null){
            try{process.kill(-child.pid,"SIGKILL");}
            catch(e){if(e.code!=="ESRCH")throw e;}
            if(await bounded(closed,5000)===null)throw Error("Next fixture process did not close after kill");
          }
        }else if(!ended && await bounded(closed,5000)===null)throw Error("Next fixture spawn did not close");
      }finally{evidence("next-process-final");}
      if(!ended)throw Error("Next fixture close unconfirmed");
    })();
    return stopResult;
  }
  try {
    const deadline=begin+timeoutMs;
    while(performance.now()<deadline&&!ended&&!spawnError){
      try{
        const remaining=Math.max(1,Math.ceil(deadline-performance.now()));
        const r=await fetch(origin+(originProbe?"/api/compat-origin":"/api/pay/webhooks/stripe"),{method:"GET",redirect:"manual",signal:AbortSignal.timeout(Math.min(3000,remaining))});
        increment(statuses,String(r.status));
        // The independent fixture origin route has no payment capability,
        // query, config or secret; only its pre-admitted loopback origin is read.
        if(originProbe&&r.status===200&&!ended&&!spawnError){
          const value=await r.json();
          const observed=trustedNextOrigin(value,origin);
          ready=true;
          report(JSON.stringify({label:"next-origin-probed",observedOrigin:observed,transportOrigin:origin}));
          evidence("next-origin-ready");
          return {stop,outcome:"origin-probed",observedOrigin:observed};
        }
        // Never include payment HTTP body, request headers or capability URLs in diagnostics.
        await r.body?.cancel().catch(()=>{});
        const matches=!originProbe&&(mode?admissionMatches({status:r.status,stdout:stdout().output,mode,runtime}):r.status===405);
        if(matches&&!ended&&!spawnError){
          ready=mode!=="next-denial";
          evidence(ready?"next-route-ready":"next-denial-confirmed");
          return {stop,outcome:ready?"ready":"strict-denial"};
        }
      }catch(e){increment(errors,String(e.cause?.code??e.code??e.name??"unknown"));}
      await bounded(closed,Math.min(200,Math.max(1,Math.ceil(deadline-performance.now()))));
    }
    evidence("next-route-unready");
    throw Error("Next Node server did not expose exact route (see sanitized child and status evidence)");
  }catch(e){await stop();throw e;}
}
