import assert from "node:assert/strict";
import { randomUUID,createHmac } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
const origin=process.env.RQXP042_ORIGIN;
if(!/^http:\/\/127\.0\.0\.1:3042[0-9]$/.test(origin??""))throw Error("isolated origin required");
const request=async(path,opts={})=>fetch(origin+path,{redirect:"manual",...opts});
const post=async(cookie,body,expected=200,extra={})=>{
 const r=await request("/api/shop",{method:"POST",headers:{"content-type":"application/json",origin,"sec-fetch-site":"same-origin",...(cookie?{cookie}:{}),...extra},body:JSON.stringify(body)});
 const result=await r.json();assert.equal(r.status,expected,"shop "+body.action+": "+JSON.stringify(result));return {r,result};
};
const guest=async()=>{const {r}=await post("",{action:"guest"},201);const c=r.headers.get("set-cookie");assert(c.includes("HttpOnly"));assert(c.includes("SameSite=Strict"));return c.split(";")[0];};
const state=async cookie=>{const r=await request("/api/shop",{headers:cookie?{cookie}:{}});assert.equal(r.status,200);assert.match(r.headers.get("cache-control"),/no-store/);return r.json();};
const before=await state("");assert(before.catalog.length===3);assert.equal(before.orders.length,0);
const a=await guest(),b=await guest();
const command=randomUUID(),basket=[{sku:"field-notes",quantity:3}];
const approve={action:"approve",basket,command,presentation:"hosted_page"};
const {result:{order}}=await post(a,approve);
assert.equal(order.quote.totalMinor,4838);assert.equal(order.receipt,null);
assert.equal((await post(a,approve)).result.order.id,order.id);
await post(b,{action:"refresh",orderId:order.id},404);
await post(a,{action:"approve",basket:[{sku:"field-notes",quantity:1,price:1}],command,presentation:"hosted_page"},409);
await post(a,{...approve,basket:[{sku:"field-notes",quantity:1}]},409);
await post(a,{action:"refresh",orderId:order.id},403,{origin:"http://wrong.invalid"});
await post(a,{action:"refresh",orderId:order.id,receipt:"fake"},400);
assert.equal((await state(b)).orders.length,0);
assert.equal(order.returnBook.next,null);assert.equal(order.returnBook.rows.length,0);
const deniedReturn={action:"return",orderId:order.id,returnId:"invalid",previousId:null,items:[{lineId:"field-notes",quantity:1}],shippingMinor:0};
await post(b,deniedReturn,404);
await post(a,{...deniedReturn,amountMinor:1},400);
// Unpaid or unconfigured order can never admit a return.
await post(a,deniedReturn,before.enabled?409:400);
assert.equal((await state(a)).orders[0].returnBook.rows.length,0);

// Fetch sanitizes Host; use a raw Node HTTP request to send the negative
// control on the wire rather than silently testing the real Host.
const wrongHost = await new Promise((resolve,reject)=>{
 const req=httpRequest(origin+"/api/shop",{headers:{Host:"wrong.invalid"}},res=>{res.resume();resolve(res.statusCode);});
 req.on("error",reject);req.end();
});
assert.equal(wrongHost,404);
const page=await request("/");assert.equal(page.status,200);assert.match(await page.text(),/Safe payments/);
assert.equal((await request("/api/download/field-notes",{headers:{cookie:a}})).status,404);
console.log("HTTP ECO-01/ECO-02: private cookie, tamper, replay, duplicate approval, exact total, download denial.");
if(!before.enabled){
 await post(a,{action:"checkout",orderId:order.id},503);
 assert.equal((await post(a,{action:"refresh",orderId:order.id})).result.engineStatus,"unavailable");
 assert.equal((await state(a)).orders[0].receipt,null);
 console.log("No installation: payment disabled and no fabricated receipt."); process.exit(0);
}
const {result:first}=await post(a,{action:"checkout",orderId:order.id});
assert.equal(first.pending,false);
assert(first.url.startsWith(origin+"/api/pay/checkout/"));
const path=new URL(first.url).pathname;
const hosted=await request(path,{headers:{cookie:a}}), html=await hosted.text();
assert.equal(hosted.status,200);assert.match(html,/48\.38/);assert(!/<script\b/i.test(html));
assert.match(hosted.headers.get("content-security-policy"),/frame-ancestors 'none'/);
assert.equal((await request(path,{headers:{cookie:b}})).status,404);
const proof=html.match(/name="proof" value="([^"]+)"/)?.[1];assert(proof);
const start=(cookie,extra="",headers={})=>request(path+"/start",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded",origin,"sec-fetch-site":"same-origin",cookie,...headers},body:"proof="+proof+extra});
assert.equal((await start(b)).status,404);assert.equal((await start(a,"&amount=1")).status,403);
assert.equal((await start(a,"",{origin:"http://bad.invalid"})).status,403);
const started=await start(a);assert.equal(started.status,303);assert(started.headers.get("location").startsWith("https://checkout.synthetic.test/pay/"));
const retry=await start(a);assert.equal(retry.status,303);assert.equal(retry.headers.get("location"),started.headers.get("location"));
const token=path.split("/").at(-1),pollPath="/api/pay/sessions/"+token+"/status";
assert.equal((await request(pollPath,{headers:{cookie:b}})).status,404);
const publicStatus=await request(pollPath,{headers:{cookie:a}});assert.equal(publicStatus.status,200);assert.equal((await publicStatus.json()).state,"pending");
assert.equal((await post(a,{action:"refresh",orderId:order.id})).result.engineStatus,"pending");
assert.equal((await state(a)).orders[0].receipt,null);
console.log("Actual public SDK hosted page: same approved total, no JS, protected POST, duplicate start same redirect, no unverified receipt.");
// Two further independent guests exercise custom and trusted redirect. The
// sentinel destination is never navigated or contacted.
const c=await guest(),d=await guest();
async function open(cookie,presentation,basket=[{sku:"studio-atlas",quantity:1}]){
 const {result:{order}}=await post(cookie,{action:"approve",basket,command:randomUUID(),presentation});
 return {order,checkout:(await post(cookie,{action:"checkout",orderId:order.id})).result};
}
const custom=await open(c,"custom");
const customHTML=await request(custom.checkout.url,{headers:{cookie:c}});assert.equal(customHTML.status,200);const customText=await customHTML.text();
assert.match(customText,/Custom checkout/);assert(!/<script\b/i.test(customText));
assert.equal((await request(custom.checkout.url,{headers:{cookie:d}})).status,404);
const action=customText.match(/method="post" action="([^"]+)"/)?.[1],customProof=customText.match(/name="proof" value="([^"]+)"/)?.[1];assert(action&&customProof);
const customStart=await request(action,{method:"POST",headers:{cookie:c,origin,"sec-fetch-site":"same-origin","content-type":"application/x-www-form-urlencoded"},body:"proof="+customProof});
assert.equal(customStart.status,303);assert(customStart.headers.get("location").startsWith("https://checkout.synthetic.test/pay/"));
const redirect=await open(d,"redirect");assert.equal(redirect.checkout.pending,false);assert(redirect.checkout.url.startsWith("https://checkout.synthetic.test/pay/"));
assert.equal((await post(d,{action:"checkout",orderId:redirect.order.id})).result.url,redirect.checkout.url);
console.log("Actual public SDK custom form and trusted direct redirect: safe synthetic starts, no external navigation.");
if(process.env.RQXP042_TEST_LOST_REPLY==="1"){
 const e=await guest(),lost=await open(e,"custom",[{sku:"weekender",quantity:1}]);
 assert.equal(lost.order.quote.totalMinor,7950);
 const r=await request(lost.checkout.url,{headers:{cookie:e}}),html=await r.text();
 assert.match(html,/name="referrer" content="strict-origin"/);
 const action=html.match(/method="post" action="([^"]+)"/)?.[1],proof=html.match(/name="proof" value="([^"]+)"/)?.[1];assert(action&&proof);
 const attempt=()=>request(action,{method:"POST",headers:{cookie:e,origin,"sec-fetch-site":"same-origin","content-type":"application/x-www-form-urlencoded"},body:"proof="+proof});
 const pending=await attempt();assert.equal(pending.status,200);assert.match(await pending.text(),/pending/);
 const readback=await request(lost.checkout.url,{headers:{cookie:e}});assert.equal(readback.status,200);const current=await readback.text();
 assert.match(current,/Status: pending/);assert(!current.includes("<form"));assert(!current.includes('content="strict-origin"'));
 assert.equal(readback.headers.get("referrer-policy"),"no-referrer");
 const replay=await attempt();assert.equal(replay.status,200);assert.match(await replay.text(),/pending/);
 assert.equal((await post(e,{action:"refresh",orderId:lost.order.id})).result.engineStatus,"pending");
 console.log("Actual synthetic lost acknowledgement: pending, no new form, no strict-origin override, same proof cannot dispatch again.");
}
// Real signed intake is delivered twice. The SDK's public intake does not
// perform independent provider lookup or settlement. It must stay pending.
const f=JSON.parse(readFileSync(process.env.RQXP042_FIXTURE_FILE,"utf8")),reference=started.headers.get("location").split("/").at(-1);
const t=Math.floor(Date.now()/1000),body=JSON.stringify({id:"evt_rqxp042_synthetic",object:"event",created:t,livemode:false,api_version:"2025-03-31.basil",type:"checkout.session.completed",data:{object:{
 id:"cs_test_synthetic",object:"checkout.session",created:t,livemode:false,mode:"payment",currency:"usd",amount_total:4838,client_reference_id:reference,
 metadata:{reference,operation_id:"op_payment"},status:"complete",payment_status:"paid",payment_intent:null,subscription:null,invoice:null,customer:null,url:null}}});
const signature="t="+t+",v1="+createHmac("sha256",f.webhookSecret).update(t+"."+body).digest("hex");
const webhook=raw=>request("/api/pay/webhooks/stripe",{method:"POST",headers:{"Stripe-Signature":signature,"content-type":"application/json"},body:raw});
assert.equal((await webhook(body)).status,200);assert.equal((await webhook(body)).status,200);assert.equal((await webhook(body+" ")).status,401);
assert.equal((await post(a,{action:"refresh",orderId:order.id})).result.engineStatus,"pending");
assert.equal((await state(a)).orders[0].receipt,null);
assert.equal((await request("/api/download/field-notes",{headers:{cookie:a}})).status,404);
console.log("Actual duplicate signed raw intake accepted, tampered bytes rejected; poll creates no receipt or access without verification.");
const secrets=[a.split("=")[1],b.split("=")[1],token,custom.checkout.url.split("/").at(-1),f.database,...f.keys,f.webhookSecret,signature];
// Browser bundle must not contain runtime secrets or server-only identifiers.
function files(dir){return readdirSync(dir).flatMap(name=>{const path=dir+"/"+name;return statSync(path).isDirectory()?files(path):[path];});}
const served=files(".next/static").filter(p=>p.endsWith(".js"));
assert(served.length>0);
for(const file of [...served,process.env.RQXP042_STORE_DIR+"/merchant.sqlite",process.env.RQXP042_TEST_AUTHORITY_DIR+"/authority.sqlite"]){
 const bytes=readFileSync(file);
 for(const secret of secrets)assert(!bytes.includes(secret),"secret present in browser/merchant sink");
}
console.log("Credential/capability scan passed across browser JS and both merchant-owned database files.");
