import {test} from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {randomBytes} from "node:crypto";
import {readFileSync} from "node:fs";
import {createServer} from "node:net";
const app=new URL("../dist/index.js",import.meta.url);
const baseEnv={PATH:process.env.PATH,HOME:process.env.HOME,NODE_ENV:"production"};
async function port(){
  // Stay inside the task's isolated allocation; don't kill anyone else's listener.
  for(let n=30400;n<=30409;n++){
    const probe=createServer();
    const ok=await new Promise(resolve=>{probe.once("error",()=>resolve(false));probe.listen(n,"127.0.0.1",()=>resolve(true));});
    if(ok){await new Promise(resolve=>probe.close(resolve));return n;}
  }
  throw Error("No assigned loopback port available");
}
async function launch(env={}){
  const selected=await port(),origin="http://127.0.0.1:"+selected;
  const child=spawn(process.execPath,[app.pathname],{env:{...baseEnv,PORT:String(selected),RQXP_APP_ORIGIN:origin,...env},stdio:["ignore","pipe","pipe"]});
  let log="";child.stdout.on("data",x=>{log+=x;});child.stderr.on("data",x=>{log+=x;});
  const exited=once(child,"exit");
  return {origin,child,exited,log:()=>log,async stop(){if(child.exitCode===null)child.kill("SIGTERM");await exited;}};
}
const synthetic={RQXP_ADMIN_MODE:"standalone",RQXP_ENVIRONMENT:"test",RQXP_DEPLOYMENT:"local",NODE_ENV:"development",
  DATABASE_URL:"postgresql://rqxp040_runtime:synthetic@127.0.0.1:30409/rqxp040_unavailable",RQXP_PROJECT_ID:"018f0000-0000-7000-8000-000000000001",
  RQXP_INSTALLATION_ID:"rqxp040_synthetic",RQXP_READINESS_NONCE:"018f0000-0000-7000-8000-000000000002",
  ROOQX_ADMIN_SECRET:randomBytes(32).toString("base64url")};
async function ready(s){
  for(let i=0;i<80;i++){
    if(s.child.exitCode!==null)throw Error("Startup refused");
    try{if((await fetch(s.origin+"/healthz")).ok)return;}catch{/* wait for listener */}
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  throw Error("Startup timeout");
}
test("production without access configuration serves built assets but denies direct API",async()=>{
  const sentinel="SYNTHETIC_SENTINEL_"+randomBytes(16).toString("hex");
  const s=await launch({UNRELATED_PRIVATE:sentinel});
  try{
    await ready(s);
    const health=await fetch(s.origin+"/healthz");assert.deepEqual(await health.json(),{status:"ok"});
    const page=await fetch(s.origin);assert.match(await page.text(),/\/assets\/client\.js/);assert.match(page.headers.get("content-security-policy"),/frame-ancestors 'none'/);
    assert.match(page.headers.get("cache-control"),/no-store/);
    for(const path of ["/assets/client.js","/assets/client.css","/config.json","/healthz"]){
      const r=await fetch(s.origin+path);assert.equal(r.status,200);assert(!((await r.text()).includes(sentinel)));
    }
    const js=readFileSync(new URL("../dist/assets/client.js",import.meta.url),"utf8");
    for(const marker of ["ROOQX_ADMIN_SECRET","postgresql://","node:crypto","createDatabaseClientFromConfig"])assert(!js.includes(marker),marker);
    for(const action of ["session","login","refunds","credits/adjust","sessions/revoke","credentials/rotate"]){
      assert.equal((await fetch(s.origin+"/api/pay/admin/"+action)).status,403);
      assert.equal((await fetch(s.origin+"/api/pay/admin/"+action,{method:"POST",headers:{Origin:s.origin,"Sec-Fetch-Site":"same-origin","X-RQXP-Admin":"1","Content-Type":"application/json"},body:"{}"})).status,403);
    }
    for(const path of ["/.env","/src/index.ts","/api/pay/cron/reconcile","/assets/unknown.js"])assert.equal((await fetch(s.origin+path)).status,404);
    assert(!s.log().includes(sentinel));
  }finally{await s.stop();}
  assert.equal(s.child.exitCode,0);
});
test("invalid production/local preview/live-key configurations refuse startup without secret leakage",async()=>{
  for(const env of [
    {...synthetic,NODE_ENV:"production"}, {...synthetic,RQXP_ADMIN_MODE:"local_preview"},
    {...synthetic,RQXP_ADMIN_MODE:"local_preview",ROOQX_ADMIN_SECRET:"",STRIPE_SECRET_KEY:"sk_live_SYNTHETIC_NEVER_USE"},
    {...synthetic,RQXP_ENVIRONMENT:"live"}, {...synthetic,ROOQX_ADMIN_SECRET:"weak"},
    {...synthetic,RQXP_ADMIN_SECRET_VERSION:"0"}]){
    const s=await launch(env);
    try{const [code]=await s.exited;assert.equal(code,1);assert.equal(s.log().trim(),"Standalone startup refused");}
    finally{await s.stop();}
  }
});
test("native shared handler rejects spoofed forwarding, foreign Origin and absent CSRF before storage access",async()=>{
  const s=await launch(synthetic);
  try{
    await ready(s);
    for(const headers of [{"X-Forwarded-For":"127.0.0.1"},{Forwarded:"for=127.0.0.1"},{Origin:"https://foreign.example"},{"Sec-Fetch-Site":"cross-site"}]){
      assert.equal((await fetch(s.origin+"/api/pay/admin/login",{headers})).status,403);
    }
    assert.equal((await fetch(s.origin+"/api/pay/admin/refunds",{method:"POST",body:"{}",headers:{"Content-Type":"application/json"}})).status,403);
    assert.equal((await fetch(s.origin+"/api/pay/admin/session",{headers:{"X-RQXP-Session-Revision":"a".repeat(64)}})).status,403);
    assert.equal((await fetch(s.origin+"/api/pay/admin/users")).status,404);
  }finally{await s.stop();}
});
