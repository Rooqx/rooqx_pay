import {createServer} from "node:http";
import {readFileSync,mkdirSync} from "node:fs";
import {join,resolve} from "node:path";
import assert from "node:assert/strict";
const root=resolve(process.argv[2]),out=resolve(process.argv[3]),engine=process.argv[4]??"chromium";
mkdirSync(out,{recursive:true});
const pw=await import(process.env.RQXP_BROWSER_MODULE);
const marker="SYNTHETIC_PRIVATE_MARKER_DO_NOT_RENDER";
const customer="018f0000-0000-7000-8000-000000000001",payment="018f0000-0000-7000-8000-000000000002",refund="018f0000-0000-7000-8000-000000000003",customer2="018f0000-0000-7000-8000-000000000004",sub="018f0000-0000-7000-8000-000000000005",acct="018f0000-0000-7000-8000-000000000006",cred="018f0000-0000-7000-8000-000000000007";
const now=new Date().toISOString(),makeProof=(offset=300000)=>String(Date.now()+offset)+"."+"A".repeat(43)+"."+"B".repeat(43);
let role="denied",env="test",mode=200,oldProof=false,posted=[],hold=null,externalHits=0;
const listen=async s=>{await new Promise(r=>s.listen(0,"127.0.0.1",r));return "http://127.0.0.1:"+s.address().port;};
const external=createServer((_req,res)=>{externalHits++;res.end(marker);});
const foreign=await listen(external);
const send=(res,status,data)=>{res.writeHead(status,{"Content-Type":"application/json","Cache-Control":"no-store"});res.end(JSON.stringify(data));};
const pay={id:payment,customerId:customer,amountMinor:"9007199254740993",currency:"NGN",status:"succeeded",refundStatus:"none",disputeStatus:"open",createdAt:now,capturedAt:now,secret:marker};
const c1={id:customer,createdAt:now,scrubbed:false,contact:marker},c2={id:customer2,createdAt:now,scrubbed:true};
const subscription={id:sub,customerId:customer,state:"trialing",trialEnd:now,paidThrough:null,cancelAt:null,autoRenew:false,revokedAt:null};
const credential={id:cred,accountId:acct,provider:"stripe",purpose:"api",source:"environment",version:1,activatedAt:now,validUntil:null,revokedAt:null,disabled:false,hint:"••••",secret:marker};
const server=createServer(async(req,res)=>{
 try{
  const u=new URL(req.url,"http://localhost"),p=u.pathname;
  if(["/","/client.js","/client.css","/host.css"].includes(p)){
   const file=p==="/"?"index.html":p.slice(1);res.writeHead(200,{"Content-Type":p==="/"?"text/html":p.endsWith(".js")?"text/javascript":"text/css"});res.end(readFileSync(join(root,file)));return;
  }
  if(!p.startsWith("/api/pay/admin/")){send(res,404,{});return;}
  const action=p.slice("/api/pay/admin/".length);
  if(action==="session"){send(res,role==="denied"?403:200,role==="denied"?{error:marker}:{role,environment:env,csrf:role==="viewer"?null:makeProof(oldProof?-1000:300000),expiresAt:null,extra:marker});return;}
  if(role==="denied"){send(res,403,{error:marker});return;}
  if(req.method==="POST"){
   const chunks=[];for await(const x of req)chunks.push(x);const body=JSON.parse(Buffer.concat(chunks).toString());
   posted.push({action,body,admin:req.headers["x-rqxp-admin"],csrf:!!req.headers["x-rqxp-csrf"],origin:req.headers.origin,site:req.headers["sec-fetch-site"]});
   if(mode==="redirect"){res.writeHead(302,{Location:foreign+"/steal"});res.end();return;}
   if(mode==="lost"){res.destroy();return;}
   if(mode==="conflict"){send(res,409,{error:"IDEMPOTENCY_CONFLICT",raw:marker});return;}
   if(mode!==200){send(res,mode,{error:mode===409?"OUTCOME_UNKNOWN":marker,raw:marker});return;}
   if(action==="refunds"||action==="refunds/exceptional")send(res,200,{id:refund,paymentId:body.paymentId,amountMinor:body.amountMinor,currency:"NGN",status:"pending",raw:marker});
   else if(action==="credits/adjust")send(res,200,{groupId:refund,status:"completed"});
   else if(action==="subscriptions/cancel"||action==="subscriptions/extend-trial")send(res,200,{id:body.subscriptionId,status:"completed"});
   else if(action==="hooks/replay")send(res,200,{id:body.deliveryKey,status:"completed"});
   else if(action==="cases/resolve")send(res,200,{id:body.caseId,status:"completed"});
   else if(action==="credentials/validate")send(res,200,{accountId:body.accountId,purpose:body.purpose,version:body.version,source:"environment",hint:"••••",status:"eligible"});
   else send(res,503,{error:marker});return;
  }
  if(hold?.action===action){const pending=hold;pending.seen();await pending.wait;}
  if(action==="health")send(res,200,{ready:true,lastSuccessfulJobAt:null,raw:marker});
  else if(action==="backlog")send(res,200,[{kind:"hooks",count:1000,capped:true}]);
  else if(action==="customers"){const list=u.searchParams.has("id")?[c1,c2].filter(x=>x.id===u.searchParams.get("id")):u.searchParams.has("cursor")?[c2]:[c1];send(res,200,{items:list,nextCursor:!u.searchParams.has("id")&&!u.searchParams.has("cursor")?customer:null});}
  else if(action==="payments")send(res,200,{items:[pay],nextCursor:null});
  else if(action==="subscriptions")send(res,200,{items:[subscription],nextCursor:null});
  else if(action==="credentials")send(res,200,{items:[credential],nextCursor:null});
  else if(action==="balances")send(res,200,{available:"9007199254740993",held:"0",expired:"1",raw:marker});
  else if(action==="entitlements")send(res,200,{features:["read"],capped:false,spendableCredits:"17"});
  else if(action==="timeline")send(res,200,{items:[{id:refund,kind:"capture",observedAt:now,facts:marker}],nextCursor:null});
  else send(res,404,{error:marker});
 }catch{if(!res.headersSent)send(res,500,{error:"test_fixture_error"});else res.end();}
});
const url=await listen(server);
let browser;
const note=x=>console.log(engine+": "+x);
try{
 browser=await pw[engine].launch({headless:true,...(engine==="chromium"?{executablePath:process.env.RQXP_CHROMIUM,args:["--no-sandbox","--disable-dev-shm-usage","--disable-gpu"]}:{})});
 note("browser "+browser.version());
 const page=await browser.newPage({viewport:{width:1280,height:900}});
 let browserPostRequests=0;page.on("request",r=>{if(r.method()==="POST"&&r.url().includes("/api/pay/admin/"))browserPostRequests++;});
 const button=(name)=>page.getByRole("button",{name,exact:true});
 const text=async v=>{await page.getByText(v,{exact:false}).first().waitFor({state:"visible"});};
 const heading=async v=>await page.getByRole("heading",{name:v,exact:true,level:2}).waitFor();
 const verify=async()=>{await button("Verify access").click();await heading("Overview");};
 const paymentDetail=async()=>{await button("Payments").click();await page.locator(".rqxp-resource").first().click();await heading("Payment detail");await text("9007199254740993");};
 const form=()=>page.locator("details.rqxp-action").filter({has:page.locator("summary",{hasText:/^Reserve refund$/})});
 const review=async amount=>{
   const f=form();if(!await f.locator("input").first().isVisible())await f.locator("summary").click();
   await f.getByLabel("Amount in minor units").fill(amount);await f.getByLabel("Reason code").selectOption("correction");
   await f.getByRole("button",{name:"Review request"}).click();await f.getByLabel("Confirm request").waitFor();
   return f;
 };
 await page.goto(url);await heading("Administration unavailable");assert.equal(await page.locator(".rqxp-environment").count(),0);
 role="viewer";await verify();await text("TEST environment");assert.equal(await page.getByText("Replay existing hook delivery",{exact:true}).count(),0);
 await button("Customers").click();await text(customer);await button("Next").click();await text(customer2);await button("Previous").click();await text(customer);
 await page.getByLabel("Record ID (optional)").fill("not-an-id");await button("Search").click();await text("Use a canonical lowercase UUIDv7");
 await button("Clear search").click();await page.locator(".rqxp-resource").first().click();await heading("Customer detail");await text("9007199254740993");await text("Spendable credits");
 await paymentDetail();assert.equal(await page.locator("summary",{hasText:"Reserve refund"}).count(),0);
 assert(await page.getByText("Payment state",{exact:true}).isVisible());assert(await page.getByText("Refund state",{exact:true}).isVisible());assert(await page.getByText("Dispute state",{exact:true}).isVisible());
 await button("Subscriptions").click();await page.locator(".rqxp-resource").first().click();await heading("Subscription detail");await text("Paid through");await button("Credential metadata").click();await page.locator(".rqxp-resource").first().click();await heading("Credential detail");await text("••••");
 note("viewer, masked customer/payment/subscription detail and cursor flow");
 role="owner";await page.evaluate(()=>window.__rqxpSwitch(2));await heading("Overview");await paymentDetail();
 await page.screenshot({path:join(out,engine+"-desktop.png"),fullPage:true});
 let f=await review("35");
 await f.getByRole("button",{name:"Confirm request"}).evaluate(b=>{b.click();b.click();});
 await text("Refund reservation recorded — not paid");assert.equal(posted.length,1);const first=posted[0].body.commandId;
 assert.match(first,/^[a-f0-9-]+-7[0-9a-f]{3}-[89ab]/);assert.equal(posted[0].admin,"1");assert.equal(posted[0].csrf,true);assert.equal(posted[0].origin,url);assert.equal(posted[0].site,"same-origin");
 await f.getByRole("button",{name:"Explicitly replay same command"}).click();await text("Refund reservation recorded — not paid");assert.equal(posted.length,2);assert.equal(posted[1].body.commandId,first);
 await f.getByRole("button",{name:"Edit request"}).click();f=await review("36");await f.getByRole("button",{name:"Confirm request"}).click();await text("Refund reservation recorded — not paid");assert.notEqual(posted[2].body.commandId,first);
 note("duplicate-click one dispatch; explicit replay same UUIDv7; changed intent new UUIDv7; origin/CSRF/admin headers");
 for(const [i,status,expectText] of [[1,400,"server rejected the request"],[2,409,"Outcome unknown"],[3,429,"Rate limit reached"],[4,503,"capability or dependency is unavailable"],[5,500,"Outcome unknown"],[6,"redirect","Outcome unknown"],[7,"lost","Outcome unknown"],[8,"conflict","intent differs"]]){
   await f.getByRole("button",{name:"Edit request"}).click();mode=status;f=await review(String(40+i));const n=posted.length,requests=browserPostRequests;
   await f.getByRole("button",{name:"Confirm request"}).click();await text(expectText);
   assert.equal(browserPostRequests,requests+1,"Exactly one application fetch");
   if(status==="lost"){
     // Chromium may retry the transport connection before a response exists.
     // All observed wire attempts must have the original immutable body, and
     // the application must issue exactly one fetch, then stop at unknown.
     assert(posted.length>=n+1);assert(posted.slice(n).every(v=>JSON.stringify(v.body)===JSON.stringify(posted[n].body)));
     note("lost connection: one fetch, "+(posted.length-n)+" identical wire request(s), no application retry");
   }else assert.equal(posted.length,n+1);
   assert.equal(externalHits,0);
 }
 mode=403;await f.getByRole("button",{name:"Edit request"}).click();f=await review("49");await f.getByRole("button",{name:"Confirm request"}).click();await heading("Administration unavailable");assert.equal(await page.locator(".rqxp-environment").count(),0);assert(!((await page.locator("body").innerText()).includes(payment)));
 mode=200;oldProof=true;await verify();await paymentDetail();f=await review("50");const n=posted.length;await f.getByRole("button",{name:"Confirm request"}).click();await heading("Administration unavailable");assert.equal(posted.length,n);
 note("400/403/409/429/503, network and redirect ambiguity; expired proof does not dispatch; denied view cleared");
 oldProof=false;await verify();let release,seen;
 const wait=new Promise(r=>release=r),arrived=new Promise(r=>seen=r);hold={action:"payments",wait,seen};
 await button("Payments").click();await arrived;await button("Customers").click();await text(customer);hold=null;release();assert(!(await page.locator("body").innerText()).includes(payment));
 let release2,seen2;const wait2=new Promise(r=>release2=r),arrived2=new Promise(r=>seen2=r);hold={action:"payments",wait:wait2,seen:seen2};
 await button("Payments").click();await arrived2;role="owner";await page.evaluate(()=>window.__rqxpSwitch(3));await heading("Overview");hold=null;release2();assert(!(await page.locator("body").innerText()).includes(payment));
 await page.evaluate(()=>window.__rqxpSwitch(4,"live"));await heading("Administration unavailable");await text("Environment mismatch");
 await page.evaluate(()=>window.__rqxpSwitch(5,undefined,"https://example.test/api/pay/admin"));await heading("Administration unavailable");await text("not the exact same-origin mount");
 env="live";role="owner";await page.evaluate(()=>window.__rqxpSwitch(6));await heading("Overview");await text("LIVE environment");
 env="test";await page.evaluate(()=>window.__rqxpSwitch(7));await heading("Overview");await text("TEST environment");
 note("navigation, actor revision and origin/environment mismatch stale-response protections");
 const hostStyle=await page.locator(".host-button").evaluate(e=>({width:getComputedStyle(e).width,border:getComputedStyle(e).borderTopWidth,color:getComputedStyle(e).color}));
 assert.equal(hostStyle.width,"143px");assert.equal(hostStyle.border,"3px");
 await button("Payments").focus();await page.keyboard.press("Enter");await heading("Payments");
 assert.equal(await page.evaluate(()=>document.activeElement?.textContent),"Payments");
 await page.setViewportSize({width:390,height:844});await page.locator(".rqxp-resource").first().click();await heading("Payment detail");await text("9007199254740993");
 assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));assert(await page.locator(".rqxp-dashboard").evaluate(e=>e.scrollWidth<=e.clientWidth+1));
 await page.screenshot({path:join(out,engine+"-narrow.png"),fullPage:true});
 assert.deepEqual(await page.locator(".host-button").evaluate(e=>({width:getComputedStyle(e).width,border:getComputedStyle(e).borderTopWidth,color:getComputedStyle(e).color})),hostStyle);
 assert(!((await page.content()).includes(marker)));assert(!((await page.content()).includes("A".repeat(43))));
 assert.deepEqual(await page.evaluate(()=>[localStorage.length,sessionStorage.length]),[0,0]);
 await page.setViewportSize({width:1280,height:900});await page.locator("#root").evaluate(e=>e.style.width="340px");assert(await page.locator(".rqxp-dashboard").evaluate(e=>e.scrollWidth<=e.clientWidth+1));
 note("desktop/narrow viewport+narrow host container, keyboard navigation, no style leak, no marker/proof storage");
 await page.locator("#root").evaluate(e=>e.style.removeProperty("width"));
 await page.setViewportSize({width:1280,height:900});
 // All remaining supported action rows exercised against deterministic mock
 // responses; actual server financial effect coverage is separate.
 const request=async(summary,fields,path,assertBody,result)=>{
   const f=page.locator("details.rqxp-action").filter({has:page.locator("summary").filter({hasText:new RegExp("^"+summary+"$")})});
   await f.locator("summary").click();
   for(const [label,value] of Object.entries(fields)){
     const field=f.getByLabel(label),tag=await field.evaluate(e=>e.tagName);
     if(tag==="SELECT")await field.selectOption(value);else await field.fill(value);
   }
   await f.getByLabel("Reason code").selectOption("operator_review");
   await f.getByRole("button",{name:"Review request"}).click();await f.getByLabel("Confirm request").waitFor();
   const n=posted.length;await f.getByRole("button",{name:"Confirm request"}).click();await f.getByText(result,{exact:false}).first().waitFor();
   assert.equal(posted.length,n+1);assert.equal(posted[n].action,path);assertBody(posted[n].body);
 };
 await button("Overview").click();
 await request("Replay existing hook delivery",{"Existing delivery UUIDv7":refund},"hooks/replay",b=>assert.equal(b.deliveryKey,refund),"Server recorded completed");
 await button("Customers").click();await page.locator(".rqxp-resource").first().click();
 await request("Adjust credits",{"Direction":"up","Exact units":"17"},"credits/adjust",b=>{assert.equal(b.customerId,customer);assert.equal(b.units,"17");},"Server recorded completed");
 await paymentDetail();
 await request("Reserve exceptional refund",{"Amount in minor units":"11","Reverse units (optional)":"true"},"refunds/exceptional",b=>{assert.equal(b.paymentId,payment);assert.equal(b.reverseUnits,true);},"Refund reservation recorded");
 await request("Resolve reviewed local case",{"Reviewed case UUIDv7":refund,"Reviewed revision":"2","Reviewed disposition":"reviewed_no_change","Independent evidence UUIDv7":cred},"cases/resolve",b=>{assert.equal(b.caseId,refund);assert.equal(b.evidenceRef,cred);},"Server recorded completed");
 await button("Subscriptions").click();await page.locator(".rqxp-resource").first().click();
 await request("Schedule local cancellation",{},"subscriptions/cancel",b=>assert.equal(b.subscriptionId,sub),"Server recorded completed");
 await request("Request trial extension",{"Requested trial end (ISO UTC)":"2027-01-01T00:00:00.000Z"},"subscriptions/extend-trial",b=>assert.equal(b.end,"2027-01-01T00:00:00.000Z"),"Server recorded completed");
 await button("Credential metadata").click();await page.locator(".rqxp-resource").first().click();
 await request("Validate credential metadata",{},"credentials/validate",b=>{assert.equal(b.accountId,acct);assert.equal(b.version,1);},"Server verified eligible metadata");
 note("all eight supported mutation request paths confirmed with exact payloads (mock responses only)");
 await page.close();
}finally{await browser?.close();await new Promise(r=>server.close(r));await new Promise(r=>external.close(r));}
