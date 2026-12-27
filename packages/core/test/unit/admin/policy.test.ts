import { expect,test } from "vitest";
import { randomBytes } from "node:crypto";
import { actions,embeddedPrincipal,permits,routeFor } from "../../../src/interfaces/admin/policy";
import { csrfProof,validProof,cookie,readCookie } from "../../../src/interfaces/admin/sessions";
import { normalizedIp,recordAdminSocket,socketFor } from "../../../src/interfaces/admin/network";
const now=new Date("2026-12-26T00:00:00.000Z");
test("F21 exact action map and boolean read-only, malformed grants and absent actors deny writes",()=>{
  expect(new Set(Object.values(actions).map(x=>x.path)).size).toBe(Object.keys(actions).length);
  expect(routeFor("/api/pay/admin/users")).toBeUndefined();
  expect(permits(embeddedPrincipal(true)!,"customers",now)).toBe(true);
  expect(permits(embeddedPrincipal(true)!,"refund",now)).toBe(false);
  expect(permits(embeddedPrincipal({authorized:true,actorId:"host"})!,"refund",now)).toBe(false);
  expect(embeddedPrincipal({authorized:true,role:"root"})).toBeNull();
  expect(embeddedPrincipal({authorized:true,get actorId(){throw Error("not called");}})).toBeNull();
  expect(embeddedPrincipal(new Proxy({authorized:true},{}))).toBeNull();
  expect(embeddedPrincipal({authorized:true,unexpected:"x"})).toBeNull();
  expect(permits(embeddedPrincipal({authorized:true,role:"owner"})!,"adjustCredits",now)).toBe(false);
});
test("operator explicit permission and owner freshness are independent requirements",()=>{
  const p=embeddedPrincipal({authorized:true,actorId:"staff",role:"operator",permissions:["refund"],reauthenticatedAt:now.getTime()})!;
  expect(permits(p,"refund",now)).toBe(true);
  expect(permits(p,"cancelSubscription",now)).toBe(false);
  expect(permits(p,"exceptionalRefund",now)).toBe(false);
  expect(permits(p,"refund",new Date(now.getTime()+300000))).toBe(false);
  expect(permits(p,"refund",new Date(now.getTime()-1))).toBe(false);
});
test("CSRF proof binds origin and subject; fails at five-minute equality and malformed encoding",()=>{
  const k=randomBytes(32),proof=csrfProof(k,"actor:one","https://shop.test",now);
  expect(validProof(k,"actor:one","https://shop.test",proof,now)).toBe(true);
  expect(validProof(k,"actor:two","https://shop.test",proof,now)).toBe(false);
  expect(validProof(k,"actor:one","https://evil.test",proof,now)).toBe(false);
  expect(validProof(k,"actor:one","https://shop.test",proof,new Date(now.getTime()+300000))).toBe(false);
  expect(validProof(k,"actor:one","https://shop.test",proof+".x",now)).toBe(false);
});
test("cookie parsing refuses duplicate bearer; network does not trust forwarded headers",()=>{
  expect(cookie("__Host-rqxp_admin_session","synthetic",true,30)).toBe("__Host-rqxp_admin_session=synthetic; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=30");
  const r=new Request("http://localhost",{headers:{cookie:"x=1; a=one; a=two","x-forwarded-for":"127.0.0.1"}});
  expect(readCookie(r,"a")).toBeNull();
  recordAdminSocket(r,"127.0.0.1","localhost",false);expect(socketFor(r)).toBeUndefined();
  expect(normalizedIp("::ffff:127.0.0.1")).toBe("127.0.0.1");
  expect(normalizedIp("bad")).toBeNull();
});

import { createPay } from "../../../src";
import type { PayConfig } from "../../../src/types";
test("public startup denies invalid admin modes, malformed callbacks, missing origin, weak/reused secrets and live preview",()=>{
  const config:PayConfig={projectId:"018f6b23-f124-7abc-8abc-0123456789ab",environment:"test",deployment:"local",
    database:"postgresql://localhost/test",privacy:{installationId:"synthetic",readinessNonce:"018f6b23-f124-7abc-8abc-0123456789ac"},
    appOrigin:"http://localhost",authorize:()=>null};
  const input=(admin:unknown,extra:Partial<PayConfig>={})=>({...config,...extra,admin} as PayConfig);
  for(const a of [null,{mode:"bogus"},{mode:"disabled",authorize:()=>true},{mode:"embedded",authorize:true},
    {mode:"embedded",authorize:new Proxy(()=>true,{})},{mode:"embedded",authorize:()=>true,csrfKey:Buffer.alloc(32)},
    {mode:"standalone",secretVersion:0}])expect(()=>createPay(input(a))).toThrow();
  expect(()=>createPay(input({mode:"local_preview"},{environment:"live"}))).toThrow();
  const previous=process.env.ROOQX_ADMIN_SECRET;
  try{
    process.env.ROOQX_ADMIN_SECRET="weak";
    expect(()=>createPay(input({mode:"standalone"}))).toThrow();
    const key=randomBytes(32);process.env.ROOQX_ADMIN_SECRET=key.toString("base64url");
    expect(()=>createPay(input({mode:"standalone"},{security:{checkoutSigningKey:key}}))).toThrow();
    expect(()=>createPay(input({mode:"embedded",authorize:()=>true,csrfKey:key},{security:{checkoutSigningKey:key}}))).toThrow();
  }finally{if(previous===undefined)delete process.env.ROOQX_ADMIN_SECRET;else process.env.ROOQX_ADMIN_SECRET=previous;}
});
