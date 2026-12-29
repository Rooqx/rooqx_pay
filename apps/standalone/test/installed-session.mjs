// Run only against a separately provisioned disposable PG16 installation.
// This test never provisions a runtime role or uses live provider credentials.
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {randomBytes} from "node:crypto";
import {createServer} from "node:net";
const env=process.env;
assert.equal(env.RQXP_040_FIXTURE,"synthetic");
assert.equal(env.RQXP_ENVIRONMENT,"test");
const db=new URL(env.DATABASE_URL);
assert(["127.0.0.1","localhost","[::1]"].includes(db.hostname));
assert(db.pathname.startsWith("/rqxp040_"));
assert(!Object.entries(env).some(([k,v])=>/^(STRIPE|PAYSTACK|FLUTTERWAVE)_/.test(k)&&v));
assert(env.ROOQX_ADMIN_SECRET);
const version=Number(env.RQXP_ADMIN_SECRET_VERSION??"1");
const initialSecret=env.ROOQX_ADMIN_SECRET,rotatedSecret=randomBytes(32).toString("base64url");
const children=[];
async function start(port,mode,secret,secretVersion=version){
  const probe=createServer();
  await new Promise((resolve,reject)=>{probe.once("error",reject);probe.listen(port,"127.0.0.1",resolve);});
  await new Promise(resolve=>probe.close(resolve));
  const origin="http://127.0.0.1:"+port;
  const child=spawn(process.execPath,[new URL("../dist/index.js",import.meta.url).pathname],{
    env:{...env,NODE_ENV:"development",RQXP_DEPLOYMENT:"local",RQXP_BIND:"127.0.0.1",PORT:String(port),RQXP_APP_ORIGIN:origin,RQXP_ADMIN_MODE:mode,
      ROOQX_ADMIN_SECRET:secret,RQXP_ADMIN_SECRET_VERSION:String(secretVersion)},stdio:["ignore","pipe","pipe"]});
  let ready=false;child.stdout.on("data",x=>{if(String(x).includes("Standalone listener ready"))ready=true;});
  const exited=once(child,"exit");children.push({child,exited});
  for(let i=0;i<100;i++){
    if(child.exitCode!==null)throw Error("Fixture refused startup");
    try{if(ready&&(await fetch(origin+"/healthz")).ok)return origin;}catch{/* wait */}
    await new Promise(r=>setTimeout(r,50));
  }
  throw Error("Fixture timeout");
}
async function call(origin,path,{cookie="",proof="",body,revision="",headers={}}={}){
  const r=await fetch(origin+"/api/pay/admin/"+path,{method:body===undefined?"GET":"POST",headers:{
    "X-RQXP-Admin":"1",...(cookie?{Cookie:cookie}:{}),...(revision?{"X-RQXP-Session-Revision":revision}:{}),
    ...(body===undefined?{}:{Origin:origin,"Sec-Fetch-Site":"same-origin","Content-Type":"application/json","X-RQXP-CSRF":proof}),...headers
  },...(body===undefined?{}:{body:JSON.stringify(body)})});
  return {status:r.status,value:await r.json(),cookie:r.headers.getSetCookie()[0]?.split(";")[0],revision:r.headers.get("X-RQXP-Session-Revision")};
}
async function login(origin,secret){
  const challenge=await call(origin,"login");assert.equal(challenge.status,200);
  const result=await call(origin,"login",{proof:challenge.value.csrf,body:{secret}});
  assert.equal(result.status,200);assert.equal(result.value.role,"owner");assert(result.cookie);assert(result.revision);
  return result;
}
try{
  const origin=await start(30400,"standalone",initialSecret);
  assert.equal((await call(origin,"session")).status,403);
  assert.equal((await call(origin,"login",{headers:{"X-Forwarded-For":"127.0.0.1"}})).status,403);
  const a=await login(origin,initialSecret);
  const cookie=a.cookie,revision=a.revision,proof=a.value.csrf;
  assert.equal((await call(origin,"customers",{cookie,revision})).status,200);
  assert.equal((await call(origin,"logout",{cookie,revision,body:{}})).status,403);
  assert.equal((await call(origin,"logout",{cookie,revision,proof,body:{},headers:{Origin:"https://foreign.example"}})).status,403);
  const replacement=await call(origin,"reauthenticate",{cookie,revision,proof,body:{secret:initialSecret}});
  assert.equal(replacement.status,200);assert.notEqual(replacement.cookie,cookie);assert.notEqual(replacement.revision,revision);
  assert.equal(replacement.value.expiresAt,a.value.expiresAt);
  assert.equal((await call(origin,"session",{cookie})).status,403);
  assert.equal((await call(origin,"session",{cookie:replacement.cookie,revision})).status,403);
  assert.equal((await call(origin,"logout",{cookie:replacement.cookie,proof,body:{}})).status,403);
  const expiredProof=replacement.value.csrf.replace(/^\d+/,String(Date.now()-1));
  assert.equal((await call(origin,"logout",{cookie:replacement.cookie,proof:expiredProof,body:{}})).status,403);
  assert.equal((await call(origin,"logout",{cookie:replacement.cookie,proof:replacement.value.csrf,body:{}})).status,200);
  assert.equal((await call(origin,"session",{cookie:replacement.cookie})).status,403);
  const preview=await start(30401,"local_preview","");
  const view=await call(preview,"session");assert.equal(view.status,200);assert.equal(view.value.role,"viewer");assert.equal(view.value.csrf,null);
  assert.equal((await call(preview,"customers")).status,200);
  assert.equal((await call(preview,"refunds",{body:{}})).status,403);
  const old=await login(origin,initialSecret);
  const rotated=await start(30402,"standalone",rotatedSecret,version+1);
  const next=await login(rotated,rotatedSecret);
  assert.equal((await call(origin,"session",{cookie:old.cookie})).status,403);
  assert.equal((await call(rotated,"session",{cookie:old.cookie})).status,403);
  const bytes=randomBytes(16);bytes.writeUIntBE(Date.now(),0,6);bytes[6]=(bytes[6]&15)|112;bytes[8]=(bytes[8]&63)|128;
  const hex=bytes.toString("hex"),commandId=[hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
  assert.equal((await call(rotated,"sessions/revoke",{cookie:next.cookie,proof:next.value.csrf,body:{commandId,reason:"compromise"}})).status,200);
  assert.equal((await call(rotated,"session",{cookie:next.cookie})).status,403);
  console.log("Installed synthetic session / rotation / preview / denial checks passed");
}finally{
  for(const {child,exited} of children){if(child.exitCode===null)child.kill("SIGTERM");await exited;}
}
