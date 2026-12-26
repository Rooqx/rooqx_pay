import { execFileSync } from "node:child_process";
import { mkdtempSync,mkdirSync,readFileSync,writeFileSync,readdirSync,rmSync,symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join,resolve } from "node:path";
import { expect,test } from "vitest";

test("packed ESM and CommonJS consumer use the same public SDK and strict declaration contract",()=>{
  const root=mkdtempSync(join(tmpdir(),"rqxp-sdk-pack-"));
  try {
    const pack=execFileSync("pnpm",["pack","--pack-destination",root],{cwd:process.cwd(),encoding:"utf8"});
    expect(pack).toContain(".tgz");
    const archive=readdirSync(root).find(n=>n.endsWith(".tgz"))!;
    const installed=join(root,"node_modules","@rooqx-pay","core");
    mkdirSync(installed,{recursive:true});
    execFileSync("tar",["xzf",join(root,archive),"-C",installed,"--strip-components=1"]);
    // Resolve the dependencies from the frozen install, not a second unfrozen network install.
    symlinkSync(resolve("node_modules"),join(installed,"node_modules"),"dir");
    const body=`const config={environment:"test",deployment:"local",database:"postgres://localhost:5432/synthetic",projectId:"018f0000-0000-7000-8000-000000000001",privacy:{installationId:"synthetic",readinessNonce:"018f0000-0000-7000-8000-000000000002"},authorize:()=>null};
const pay=createPay(config);if(!pay.checkout||!pay.credits||!pay.subscriptions||!pay.entitlements||!pay.refunds)throw Error("missing namespace");
if((await pay.nextHandler().GET(new Request("https://x/api/pay/admin"))).status!==404)throw Error("admin unexpectedly exposed");
try{await pay.credits.grant({customerId:config.projectId,units:0,reason:"test"});throw Error("accepted");}catch(e){if(e.code!=="VALIDATION_ERROR")throw e;}
await pay.close();
for(const checkout of [false,1,null,[],new Date(0),{extra:true}]){
  try{createPay({...config,checkout});throw Error("accepted malformed checkout");}catch(e){if(e.code!=="VALIDATION_ERROR")throw e;}
}
let invoked=0;
const getter=()=>{invoked++;throw Error("synthetic-canary");};
const bad=Object.defineProperty({},"pullVerifyOnStatus",{enumerable:true,get:getter});
const proxy=new Proxy({},{get:getter,ownKeys:getter});
const array=Object.defineProperty([],"unexpected",{enumerable:true,get:getter});
for(const change of [{checkout:bad},{checkout:proxy},{allowedDestinations:array},{status:null},{hooks:null},{providers:null},{routing:null},{planRevisions:null},{admin:{mode:"embedded",authorize:new Proxy(()=>null,{apply:getter})}}]){
  try{createPay({...config,...change});throw Error("accepted malformed config");}catch(e){if(e.code!=="VALIDATION_ERROR" || e.message.includes("synthetic-canary"))throw e;}
}
if(invoked!==0)throw Error("untrusted getter or proxy executed");
await createPay({...config,checkout:{pullVerifyOnStatus:false},cron:{enabled:false},hooks:{},providers:[],routing:{},planRevisions:{}}).close();
process.env.RQXP_CRON_SECRET="synthetic-sdk-cron-0123456789-abcdefghijklmnop";
process.env.CRON_SECRET="synthetic-sdk-scheduled-9876543210-zyxwvutsrq";
try{createPay({...config,cron:{enabled:true},vercelCron:{enabled:true}});throw Error("unbound recovery accepted");}catch(e){if(e.code!=="UNSUPPORTED_CAPABILITY")throw e;}
const recovery={projectId:config.projectId,environment:config.environment,...config.privacy,reconcile:async()=>{throw Error("must not run");}};
const bound=createPay({...config,cron:{enabled:true},vercelCron:{enabled:true},recovery});
if((await bound.nextHandler().POST(new Request("https://x/api/pay/cron/reconcile",{method:"POST",headers:{Authorization:"Bearer "+process.env.CRON_SECRET}}))).status!==401)throw Error("cross-secret");
if((await bound.scheduledHandler()(new Request("https://x/api/pay/scheduled/reconcile",{headers:{Authorization:"Bearer "+process.env.RQXP_CRON_SECRET}}))).status!==401)throw Error("cross-secret");
await bound.close();`;
    writeFileSync(join(root,"consumer.mjs"),"import {createPay} from '@rooqx-pay/core';\n"+body);
    writeFileSync(join(root,"consumer.cjs"),"const {createPay}=require('@rooqx-pay/core'); (async()=>{"+body+"})().catch(e=>{console.error(e);process.exitCode=1;});");
    execFileSync(process.execPath,[join(root,"consumer.mjs")]);execFileSync(process.execPath,[join(root,"consumer.cjs")]);
    const source=readFileSync(resolve("test/contracts/sdk/types.fixture.ts"),"utf8").replace("../../../src/types","@rooqx-pay/core/types").replace('"../../../src"','"@rooqx-pay/core"');
    for(const ext of ["mts","cts"]) writeFileSync(join(root,"types."+ext),source);
    const tsc=resolve("../../node_modules/typescript/bin/tsc");
    execFileSync(process.execPath,[tsc,"--noEmit","--strict","--exactOptionalPropertyTypes","--skipLibCheck","--target","ES2022","--module","Node16","--moduleResolution","Node16",join(root,"types.mts"),join(root,"types.cts")],{cwd:root});
  } finally {rmSync(root,{recursive:true,force:true});}
},30000);
