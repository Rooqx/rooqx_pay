import {createServer} from "node:http";
import {readFileSync,mkdirSync} from "node:fs";
import {join,resolve} from "node:path";
import assert from "node:assert/strict";

const root=resolve(process.argv[2]),out=resolve(process.argv[3]),engine=process.argv[4]??"chromium";
mkdirSync(out,{recursive:true});
const pw=await import(process.env.RQXP_BROWSER_MODULE);
const id=n=>"018f0000-0000-7000-8000-"+String(n).padStart(12,"0");
const account=id(900),other=id(901),target=id(101),cursor=id(100);
const marker="SYNTHETIC_CREDENTIAL_DO_NOT_RENDER";
const initial="2026-01-01T00:00:00.000Z",fresh="2026-02-01T00:00:00.000Z",refreshed="2026-03-01T00:00:00.000Z";
const record=(n,accountId=account)=>({id:id(n),accountId,provider:"stripe",purpose:n===101?"signing":"api",source:"environment",version:n,activatedAt:initial,validUntil:null,revokedAt:null,disabled:false,hint:"••••",secret:marker});
const rows=[...Array.from({length:103},(_,i)=>record(i+1)),record(104,other)];
let role="owner",variant="normal",activated=initial,held=null;
const reads=[],writes=[];
const send=(res,status,data)=>{res.writeHead(status,{"Content-Type":"application/json","Cache-Control":"no-store"});res.end(JSON.stringify(data));};
const server=createServer(async(req,res)=>{
  const u=new URL(req.url,"http://localhost"),p=u.pathname;
  if(["/","/client.js","/client.css","/host.css"].includes(p)){
    res.writeHead(200,{"Content-Type":p==="/"? "text/html":p.endsWith(".js")?"text/javascript":"text/css"});
    return res.end(readFileSync(join(root,p==="/"? "index.html":p.slice(1))));
  }
  const action=p.slice("/api/pay/admin/".length);
  if(action==="session")return send(res,role==="denied"?403:200,role==="denied"?{error:marker}:{role,environment:"test",csrf:role==="viewer"?null:String(Date.now()+300000)+"."+"A".repeat(43)+"."+"B".repeat(43),expiresAt:null});
  if(role==="denied")return send(res,403,{error:marker});
  if(action==="health")return send(res,200,{ready:true,lastSuccessfulJobAt:null});
  if(action==="backlog")return send(res,200,[]);
  if(action==="credentials/validate"&&req.method==="POST"){
    const chunks=[];for await(const x of req)chunks.push(x);const body=JSON.parse(Buffer.concat(chunks).toString());
    writes.push({body,admin:req.headers["x-rqxp-admin"],csrf:!!req.headers["x-rqxp-csrf"],origin:req.headers.origin});
    return send(res,200,{accountId:body.accountId,purpose:body.purpose,version:body.version,source:"environment",hint:"••••",status:"eligible"});
  }
  if(action!=="credentials")return send(res,404,{error:marker});
  const query=Object.fromEntries(u.searchParams);reads.push(query);
  if(variant==="denied")return send(res,403,{error:marker});
  const list=rows.filter(r=>(!query.accountId||r.accountId===query.accountId)&&(!query.cursor||r.id>query.cursor))
    .filter(r=>variant!=="missing"||r.id!==target)
    .map(r=>r.id===target?{...r,activatedAt:activated,...(variant==="wrong-account"?{accountId:other}:{})}:r);
  const limit=Number(query.limit),items=list.slice(0,limit),data={items,nextCursor:list.length>limit?items.at(-1).id:null};
  if(held){const pending=held;held=null;pending.seen();await pending.wait;}
  return send(res,200,data);
});
await new Promise(r=>server.listen(0,"127.0.0.1",r));const url="http://127.0.0.1:"+server.address().port;
let browser;
try{
  browser=await pw[engine].launch({headless:true,...(engine==="chromium"?{executablePath:process.env.RQXP_CHROMIUM,args:["--no-sandbox","--disable-dev-shm-usage","--disable-gpu"]}:{})});
  const page=await browser.newPage({viewport:{width:1280,height:900}});page.setDefaultTimeout(10000);
  const button=name=>page.getByRole("button",{name,exact:true}),heading=name=>page.getByRole("heading",{name,exact:true,level:2}).waitFor();
  const text=async v=>page.getByText(v,{exact:true}).first().waitFor();
  const selected=()=>page.locator(".rqxp-resource").filter({hasText:/version 101 ·/});
  const detail=()=>page.getByRole("heading",{name:"Credential detail",level:2}).waitFor();
  const metadata=()=>page.locator(".rqxp-panel").filter({has:page.getByRole("heading",{name:"Credential metadata",level:3,exact:true})});
  const validation=()=>page.locator("summary").filter({hasText:/^Validate credential metadata$/});
  const expected=filtered=>({...(filtered?{accountId:account}:{}),limit:"25",cursor});
  const readOnce=async (action,query,settled)=>{
    const n=reads.length;await action();await settled();assert.equal(reads.length,n+1,"one bounded page read only");assert.deepEqual(reads[n],query);
  };
  const listPage=async filtered=>{
    await button("Credential metadata").click();await page.locator(".rqxp-resource").first().waitFor();
    if(filtered){await page.getByLabel("Account ID (optional)").fill(account);await button("Search").click();await page.locator(".rqxp-pagination").getByText("Page 1 · more records available").waitFor();}
    for(let i=2;i<=5;i++){await button("Next").click();await page.getByText("Page "+i+" ·",{exact:false}).waitFor();}
    await selected().waitFor();assert.deepEqual(reads.at(-1),expected(filtered));
  };
  const visibleTarget=async value=>{
    // Wait for either actual detail or its failure so the original defect fails promptly.
    await page.locator(".rqxp-panel dl").or(page.getByRole("alert")).first().waitFor();
    assert.equal(await metadata().count(),1,"later-page metadata must be available after a fresh read");
    const fields=await metadata().locator(":scope > dl > div").evaluateAll(nodes=>Object.fromEntries(nodes.map(n=>[n.querySelector("dt").textContent,n.querySelector("dd").textContent])));
    assert.deepEqual([fields["Metadata ID"],fields["Account ID"],fields.Purpose,fields.Version,fields.Activated],[target,account,"signing","101",value]);
    assert(!JSON.stringify(fields).includes(marker));await validation().waitFor();
  };
  await page.goto(url);await heading("Overview");await listPage(true);
  activated=fresh;
  await readOnce(async()=>{await selected().click();await detail();},expected(true),()=>visibleTarget(fresh));
  activated=refreshed;await readOnce(()=>button("Refresh records").click(),expected(true),()=>visibleTarget(refreshed));
  await validation().click();const form=page.locator("details.rqxp-action");
  await form.getByLabel("Reason code").selectOption("operator_review");await form.getByRole("button",{name:"Review request"}).click();
  await form.getByRole("button",{name:"Confirm request"}).click();await text("Server verified eligible metadata");
  assert.equal(writes.length,1);const w=writes[0];assert.deepEqual({accountId:w.body.accountId,purpose:w.body.purpose,version:w.body.version,reason:w.body.reason},{accountId:account,purpose:"signing",version:101,reason:"operator_review"});
  assert.equal(w.admin,"1");assert.equal(w.csrf,true);assert.equal(w.origin,url);
  await page.screenshot({path:join(out,engine+"-credential-101.png"),fullPage:true});
  await readOnce(()=>button("← Back to credential metadata").click(),expected(true),()=>selected().waitFor());
  assert.equal(await page.getByLabel("Account ID (optional)").inputValue(),account);await text("Page 5 · end of results");
  await button("Previous").click();await text("Page 4 · more records available");await button("Next").click();await selected().waitFor();
  variant="missing";await readOnce(()=>selected().click(),expected(true),()=>page.getByRole("alert").waitFor());assert.equal(await validation().count(),0);assert.equal(await metadata().count(),0);assert.equal(writes.length,1);
  variant="normal";await readOnce(()=>button("Refresh records").click(),expected(true),()=>visibleTarget(refreshed));

  // A global list must retain its global query, but the selected account must
  // also match the fresh result. A matching record ID from another account is not enough.
  await listPage(false);variant="wrong-account";
  await readOnce(()=>selected().click(),expected(false),()=>page.getByRole("alert").waitFor());assert.equal(await validation().count(),0);assert.equal(await metadata().count(),0);
  variant="normal";await readOnce(()=>button("Refresh records").click(),expected(false),()=>visibleTarget(refreshed));
  variant="denied";await button("Refresh records").click();await heading("Administration unavailable");
  assert.equal(await validation().count(),0);assert(!(await page.locator("body").innerText()).includes(target));
  variant="normal";await button("Verify access").click();await heading("Overview");await listPage(true);
  let release,seen;const wait=new Promise(r=>release=r),arrived=new Promise(r=>seen=r);held={wait,seen};
  await selected().click();await arrived;role="viewer";await page.evaluate(()=>window.__rqxpSwitch(2));await heading("Overview");release();
  await listPage(true);await selected().click();await detail();await text(target);assert.equal(await validation().count(),0);
  assert.equal(writes.length,1);assert(!((await page.content()).includes(marker)));assert(!((await page.content()).includes("A".repeat(43))));assert.deepEqual(await page.evaluate(()=>[localStorage.length,sessionStorage.length]),[0,0]);
  assert(reads.every(q=>q.limit==="25"),"no increased page limit or history scan");
  console.log(engine+": 103 same-account records; filtered and global page 5; fresh exact selected account/purpose/version; refresh/back/previous/next; missing row, changed account, denied read, delayed actor switch, viewer, no marker/proof/storage; one bounded read per detail and exact validation body");
  await page.close();
}finally{await browser?.close();await new Promise(r=>server.close(r));}
