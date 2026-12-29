// Real browser, deterministic synthetic API fixture. Not transaction evidence.
// Usage: RQXP_BROWSER_MODULE=... node browser.mjs <packed-consumer-dir> <screenshots-dir>
import {createServer} from "node:http";
import {readFileSync,mkdirSync} from "node:fs";
import {join,resolve} from "node:path";
import assert from "node:assert/strict";
const root=resolve(process.argv[2]),out=resolve(process.argv[3]);
mkdirSync(out,{recursive:true});
const pw=await import(process.env.RQXP_BROWSER_MODULE);
const proof=()=>String(Date.now()+300000)+"."+"A".repeat(43)+"."+"B".repeat(43);
const a="a".repeat(64),b="b".repeat(64),marker="PRIVATE_SYNTHETIC_NOT_RENDERED";
let revision=a,authenticated=false,role="owner",posted=0;
const send=(res,status,data,header=revision)=>{
  res.writeHead(status,{"Content-Type":"application/json","Cache-Control":"no-store","X-RQXP-Session-Revision":header});res.end(JSON.stringify(data));
};
let format="esm";
const server=createServer(async(req,res)=>{
  try{
  const path=new URL(req.url,"http://localhost").pathname;
  if(["/","/client.js","/client.css"].includes(path)){
    const filename=path==="/"?"index.html":path.slice(1);
    res.writeHead(200,{"Content-Type":path==="/"?"text/html":path.endsWith(".js")?"text/javascript":"text/css"});res.end(readFileSync(join(root,"standalone-"+format,filename)));return;
  }
  if(!path.startsWith("/api/pay/admin/")){send(res,404,{});return;}
  const action=path.slice("/api/pay/admin/".length),expected=req.headers["x-rqxp-session-revision"];
  if(expected&&expected!==revision){send(res,403,{});return;}
  if(action==="login"&&req.method==="GET"){send(res,200,{csrf:proof()});return;}
  if(req.method==="POST"){
    let body="";for await(const chunk of req)body+=chunk;
    const input=JSON.parse(body);posted++;
    assert.equal(req.headers["x-rqxp-admin"],"1");
    assert.equal(req.headers["sec-fetch-site"],"same-origin");assert(req.headers["x-rqxp-csrf"]);
    if(action==="login"||action==="reauthenticate"){
      assert.equal(input.secret,"synthetic-login");authenticated=true;revision=revision===a?b:a;
      send(res,200,{role,environment:"test",csrf:proof(),expiresAt:new Date(Date.now()+3600000).toISOString()});return;
    }
    if(action==="logout"||action==="sessions/revoke"){authenticated=false;send(res,200,{status:"revoked"});return;}
    send(res,403,{});return;
  }
  if(!authenticated){send(res,403,{});return;}
  if(action==="session"){send(res,200,{role,environment:"test",csrf:proof(),expiresAt:new Date(Date.now()+3600000).toISOString()});return;}
  if(action==="health")send(res,200,{ready:true,lastSuccessfulJobAt:null});
  else if(action==="backlog")send(res,200,[]);
  else if(action==="customers")send(res,200,{items:[{id:"018f0000-0000-7000-8000-000000000001",createdAt:new Date().toISOString(),scrubbed:false,secret:marker}],nextCursor:null});
  else send(res,200,{items:[],nextCursor:null});
  }catch{send(res,500,{error:"FIXTURE_ERROR"});}
});
await new Promise(r=>server.listen(30406,"127.0.0.1",r));
let browser;
try{
  browser=await pw.chromium.launch({headless:true,...(process.env.RQXP_CHROMIUM?{executablePath:process.env.RQXP_CHROMIUM}:{}),args:["--disable-dev-shm-usage"]});
  for(format of ["esm","cjs"]){
    authenticated=false;role="owner";revision=a;
    const page=await browser.newPage();
    await page.goto("http://127.0.0.1:30406");
    await page.getByRole("button",{name:"Sign in",exact:true}).click();
    await page.getByLabel("Installation admin secret").fill("synthetic-login");
    await page.getByRole("button",{name:"Confirm sign in"}).click();
    await page.getByRole("heading",{name:"Overview",exact:true}).waitFor();
    await page.getByRole("button",{name:"Customers",exact:true}).click();
    await page.getByText("018f0000-0000-7000-8000-000000000001",{exact:true}).waitFor();
    assert(!(await page.locator("body").innerText()).includes(marker));
    await page.screenshot({path:join(out,format+"-masked.png")});
    await page.getByRole("button",{name:"Reauthenticate",exact:true}).click();
    await page.getByLabel("Installation admin secret").fill("synthetic-login");
    await page.getByRole("button",{name:"Confirm reauthentication"}).click();
    await page.getByRole("heading",{name:"Overview",exact:true}).waitFor();
    // Same role, replaced cookie revision: old mounted view must clear.
    revision=revision===a?b:a;
    await page.getByRole("button",{name:"Customers",exact:true}).click();
    await page.getByText("Session changed or access denied.",{exact:false}).waitFor();
    assert.equal(await page.getByRole("heading",{name:"Overview",exact:true}).count(),0);
    role="viewer";
    await page.getByRole("button",{name:"Verify session",exact:true}).click();
    await page.getByText("No verified session.",{exact:false}).waitFor();
    role="owner";
    await page.getByRole("button",{name:"Verify session",exact:true}).click();
    await page.getByRole("button",{name:"Sign out",exact:true}).click();
    await page.getByRole("button",{name:"Confirm sign out"}).click();
    await page.getByText("Signed out.",{exact:true}).waitFor();
    assert.equal(await page.getByRole("heading",{name:"Overview",exact:true}).count(),0);
    await page.close();
  }
  assert.equal(posted,6);
  console.log("Packed ESM/CJS standalone login/re-auth/revision/role/logout browser scenarios passed");
}finally{await browser?.close();await new Promise(r=>server.close(r));}
