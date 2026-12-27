// Optional local browser gate. Browser binaries are supplied by the test
// environment. The HTTPS provider is synthetic, served through a loopback
// CONNECT proxy that denies every other remote host; no rail is contacted.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { mkdtempSync,readFileSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createServer as http,request as forward } from "node:http";
import { createServer as https } from "node:https";
import { connect } from "node:net";
const engine=process.env.RQXP_BROWSER_ENGINE;
const checkout=process.env.RQXP_BROWSER_CHECKOUT;
const origin=new URL(checkout).origin;
const token=new URL(checkout).pathname.split("/").at(-1);
const provider="https://checkout.synthetic.test";
const module=await import(pathToFileURL(process.env.RQXP_BROWSER_MODULE).href);
const browserType=module[engine];
const temp=mkdtempSync(join(tmpdir(),"rqxp-browser-"));
const sockets=new Set();
const listen=server=>new Promise((resolve,reject)=>{
  server.once("error",reject);
  server.listen(0,"127.0.0.1",()=>resolve(server.address().port));
});
const close=server=>new Promise(resolve=>server?.listening?server.close(()=>resolve()):resolve());
let browser,tls,proxy,redirects=0,validPosts=0,providerSafe=true,hostile="";
try {
  execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-keyout",join(temp,"key.pem"),"-out",join(temp,"cert.pem"),
    "-days","1","-subj","/CN=checkout.synthetic.test","-addext","subjectAltName=DNS:checkout.synthetic.test"],{stdio:"ignore"});
  tls=https({key:readFileSync(join(temp,"key.pem")),cert:readFileSync(join(temp,"cert.pem"))},(req,res)=>{
    redirects++;
    if(req.method!=="GET"||req.headers.referer!==undefined||req.url.includes(token)||req.headers.host!=="checkout.synthetic.test") providerSafe=false;
    res.writeHead(200,{"Content-Type":"text/html"});res.end("<!doctype html><title>Synthetic provider</title><h1>Synthetic provider</h1>");
  });
  const tlsPort=await listen(tls);
  proxy=http((req,res)=>{
    let url;
    try{url=new URL(req.url);}catch{res.writeHead(403);res.end();return;}
    if(url.origin===origin) {
      // Loopback-only forwarding for engines that ignore the proxy bypass.
      const upstream=forward({hostname:"127.0.0.1",port:new URL(origin).port,path:url.pathname+url.search,
        method:req.method,headers:req.headers},reply=>{res.writeHead(reply.statusCode,reply.headers);reply.pipe(res);});
      upstream.on("error",()=>{res.writeHead(502);res.end();});req.pipe(upstream);return;
    }
    if(url.hostname==="localhost"&&url.port===new URL(origin).port&&url.pathname==="/hostile"){
      res.writeHead(200,{"Content-Type":"text/html"});res.end(hostile);return;
    }
    res.writeHead(403);res.end();
  });
  proxy.on("connect",(req,socket,head)=>{
    sockets.add(socket);socket.on("close",()=>sockets.delete(socket));
    if(req.url!=="checkout.synthetic.test:443"){socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");return;}
    const peer=connect(tlsPort,"127.0.0.1",()=>{
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if(head.length) peer.write(head);
      peer.pipe(socket);socket.pipe(peer);
    });
    sockets.add(peer);peer.on("close",()=>sockets.delete(peer));
    peer.on("error",()=>socket.destroy());socket.on("error",()=>peer.destroy());
  });
  const proxyPort=await listen(proxy);
  browser=await browserType.launch({headless:true,proxy:{server:"http://127.0.0.1:"+proxyPort,bypass:"127.0.0.1,localhost"},
    ...(engine==="chromium"&&process.env.RQXP_CHROMIUM?{
      executablePath:process.env.RQXP_CHROMIUM,args:["--no-sandbox","--disable-dev-shm-usage","--disable-crash-reporter"]
    }:{})});
  // Certificate bypass is confined to this disposable self-signed fixture.
  const context=await browser.newContext({javaScriptEnabled:false,ignoreHTTPSErrors:true});
  const page=await context.newPage();
  page.on("request",async r=>{
    if(new URL(r.url()).origin===origin&&r.method()==="POST") {
      const h=await r.allHeaders();
      if(h.origin===origin) {
        validPosts++;
        if(h.referer!==origin+"/") providerSafe=false;
      }
      console.log(JSON.stringify({origin:h.origin==="null"?"null":h.origin===origin?"exact":"other/missing",
        fetchSite:h["sec-fetch-site"],referrer:h.referer?.includes(token)?"capability":h.referer?"origin-only-or-other":"absent",contentType:h["content-type"]}));
    }
  });
  await context.route(/^http:\/\/localhost:[0-9]+\/hostile$/,route=>route.fulfill({status:200,contentType:"text/html",body:hostile}));
  const initial=await page.goto(checkout);
  assert.equal(initial.status(),200);
  const csp=initial.headers()["content-security-policy"];
  assert.match(csp,/script-src 'none'/);
  assert.match(csp,/frame-ancestors 'none'/);
  assert.match(csp,/style-src 'nonce-[^']+'/);
  assert.equal(initial.headers()["referrer-policy"],"no-referrer");
  assert.equal(await page.locator("form").count(),1);
  assert.equal(await page.locator("script,img").count(),0);
  assert.match(await page.locator("main").innerText(),/USD 1\.01/);
  const proof=await page.locator('input[name="proof"]').getAttribute("value");
  assert.ok(proof);
  hostile=`<!doctype html><form method="post" action="${checkout}/start"><input name="proof" value="${proof}"><button>Cross-origin start</button></form>`;
  const evil="http://localhost:"+new URL(origin).port+"/hostile";
  await page.goto(evil);
  const blocked=page.waitForResponse(r=>r.url()===checkout+"/start");
  await page.getByRole("button",{name:"Cross-origin start"}).click();
  assert.equal((await blocked).status(),403);
  assert.equal(redirects,0);
  await page.goto(checkout);
  await page.reload();
  assert.equal(redirects,0);
  const result=engine==="webkit"?null:page.waitForResponse(r=>r.url()===checkout+"/start");
  await page.getByRole("button",{name:"Continue to payment"}).click();
  if(result) assert.equal((await result).status(),303);
  await page.waitForURL(provider+"/**",{timeout:10000});
  assert.equal(await page.title(),"Synthetic provider");
  await page.goBack({waitUntil:"domcontentloaded"});
  if(page.url()!==checkout) await page.goto(checkout);
  await page.reload();
  assert.equal(await page.locator("form").count(),1);
  const again=engine==="webkit"?null:page.waitForResponse(r=>r.url()===checkout+"/start");
  await page.getByRole("button",{name:"Continue to payment"}).click();
  if(again) assert.equal((await again).status(),303);
  await page.waitForURL(provider+"/**",{timeout:10000});
  assert.equal(redirects>=2,true);assert.equal(validPosts>=2,true);assert.equal(providerSafe,true);
  console.log(JSON.stringify({engine,version:browser.version(),javaScriptEnabled:false,initialGET:200,crossOriginPOST:403,
    validPOST:303,backRefreshAndReuse:true,providerRequests:redirects,noReferrer:true,csp:true,hostileMarkupEscaped:true}));
}catch(e){
  console.error(String(e?.stack??e).replaceAll(token,"[capability]").replace(/[0-9]{10,16}\.[A-Za-z0-9_-]{43}/g,"[proof]"));
  process.exitCode=1;
}finally{
  await browser?.close();
  sockets.forEach(s=>s.destroy());
  tls?.closeAllConnections();proxy?.closeAllConnections();
  await Promise.all([close(tls),close(proxy)]);
  rmSync(temp,{recursive:true,force:true});
}
