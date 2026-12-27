import { expect,test } from "vitest";
import { createPay } from "@rooqx-pay/core";
import type { AdminAction,AdminAuthorizationContext,AdminConfig,AdminSessionView,PayConfig,Pay } from "@rooqx-pay/core/types";
test("packed public factory includes the same typed direct admin handler and preserves default denial",async()=>{
  const mode:AdminConfig={mode:"embedded",authorize(_r:Request,c:AdminAuthorizationContext){
    const action:AdminAction=c.action;return action==="customers"?true:false;
  }};
  const config:PayConfig={projectId:"018f6b23-f124-7abc-8abc-0123456789ab",environment:"test",deployment:"local",
    database:"postgresql://localhost/test",privacy:{installationId:"synthetic",readinessNonce:"018f6b23-f124-7abc-8abc-0123456789ac"},
    appOrigin:"http://localhost",authorize:()=>null,admin:{mode:"disabled"}};
  const pay:Pay=createPay(config);
  try{
    expect(typeof mode.authorize).toBe("function");
    const read:Promise<Response>=pay.adminHandler()(new Request("http://localhost/api/pay/admin/customers"));
    expect((await read).status).toBe(403);
    expect((await pay.nextHandler().GET(new Request("http://localhost/api/pay/admin/users"))).status).toBe(404);
    const view:AdminSessionView={role:"viewer",environment:"test",csrf:null,expiresAt:null};
    expect(view.role).toBe("viewer");
  }finally{await pay.close();}
});

import { execFileSync } from "node:child_process";
import { mkdtempSync,mkdirSync,readdirSync,rmSync,symlinkSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join,resolve } from "node:path";
test("actual packed ESM/CJS server consumer compiles the admin request and response types",()=>{
  const root=mkdtempSync(join(tmpdir(),"rqxp-admin-pack-"));
  try{
    execFileSync("pnpm",["pack","--pack-destination",root],{cwd:process.cwd(),encoding:"utf8"});
    const archive=readdirSync(root).find(n=>n.endsWith(".tgz"))!;
    const installed=join(root,"node_modules","@rooqx-pay","core");
    mkdirSync(installed,{recursive:true});execFileSync("tar",["xzf",join(root,archive),"-C",installed,"--strip-components=1"]);
    symlinkSync(resolve("node_modules"),join(installed,"node_modules"),"dir");
    const config=`const config={environment:"test",deployment:"local",database:"postgres://localhost:5432/synthetic",appOrigin:"http://localhost",projectId:"018f0000-0000-7000-8000-000000000001",privacy:{installationId:"synthetic",readinessNonce:"018f0000-0000-7000-8000-000000000002"},authorize:()=>null};
const p=createPay(config);const r=await p.adminHandler()(new Request("http://localhost/api/pay/admin/customers"));
if(r.status!==403)throw Error("admin default");if((await p.nextHandler().GET(new Request("http://localhost/api/pay/admin/users"))).status!==404)throw Error("unknown admin");
await p.close();`;
    writeFileSync(join(root,"run.mjs"),"import {createPay} from '@rooqx-pay/core';\n"+config);
    writeFileSync(join(root,"run.cjs"),"const {createPay}=require('@rooqx-pay/core');(async()=>{"+config+"})().catch(e=>{console.error(e);process.exitCode=1});");
    execFileSync(process.execPath,[join(root,"run.mjs")]);execFileSync(process.execPath,[join(root,"run.cjs")]);
    const types=`import {createPay} from '@rooqx-pay/core';
import type {AdminConfig,AdminInputMap,AdminResultMap,PayConfig} from '@rooqx-pay/core/types';
const admin:AdminConfig={mode:"embedded",authorize(req,ctx){return {authorized:true,actorId:"staff",role:"operator",permissions:[ctx.action],limits:{refundMinor:{USD:"100"}}};}};
const cfg:PayConfig={environment:"test",deployment:"local",database:"postgres://localhost:5432/synthetic",appOrigin:"http://localhost",projectId:"018f0000-0000-7000-8000-000000000001",privacy:{installationId:"synthetic",readinessNonce:"018f0000-0000-7000-8000-000000000002"},authorize:()=>null,admin};
const p=createPay(cfg);
const v:AdminInputMap["refund"]={commandId:cfg.projectId,customerId:cfg.projectId,paymentId:cfg.projectId,reason:"customer_request",amountMinor:"10"};
const r:Promise<Response>=p.adminHandler()(new Request("http://localhost/api/pay/admin/refunds",{method:"POST",body:JSON.stringify(v)}));
const dto:AdminResultMap["refund"]={id:v.commandId,paymentId:v.paymentId,amountMinor:"10",currency:"USD",status:"pending"};
// @ts-expect-error no numeric floating amount
const invalid:AdminInputMap["refund"]={...v,amountMinor:1.2};
void r;void dto;void invalid;`;
    for(const ext of ["mts","cts"])writeFileSync(join(root,"types."+ext),types);
    execFileSync(process.execPath,[resolve("../../node_modules/typescript/bin/tsc"),"--noEmit","--strict","--exactOptionalPropertyTypes","--skipLibCheck","--target","ES2022","--module","Node16","--moduleResolution","Node16",join(root,"types.mts"),join(root,"types.cts")],{cwd:root});
  }finally{rmSync(root,{recursive:true,force:true});}
},30000);
