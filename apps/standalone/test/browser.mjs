// Real browser smoke of the actual production-built local standalone service.
// Start the disabled service on a free assigned loopback port and pass its URL.
import assert from "node:assert/strict";
import {mkdirSync} from "node:fs";
import {join} from "node:path";
const url=new URL(process.argv[2]);
assert(["localhost","127.0.0.1"].includes(url.hostname)&&Number(url.port)>=30400&&Number(url.port)<=30409);
assert.equal((await (await fetch(url+"config.json")).json()).mode,"disabled");
const pw=await import(process.env.RQXP_BROWSER_MODULE);
const browser=await pw.chromium.launch({headless:true,...(process.env.RQXP_CHROMIUM?{executablePath:process.env.RQXP_CHROMIUM}:{}),args:["--disable-dev-shm-usage"]});
try{
  const page=await browser.newPage();
  await page.goto(url.href);
  await page.getByText("Administration is disabled.",{exact:false}).waitFor();
  assert.equal(await page.getByRole("button",{name:"Sign in"}).count(),0);
  assert.equal(await page.evaluate(async()=> (await fetch("/api/pay/admin/session")).status),403);
  mkdirSync(process.argv[3],{recursive:true});
  await page.screenshot({path:join(process.argv[3],"service-disabled.png")});
  console.log("Production asset browser smoke passed");
}finally{await browser.close();}
