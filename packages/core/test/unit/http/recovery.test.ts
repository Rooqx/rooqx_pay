import { expect, test, vi } from "vitest";
import { createRecoveryHandlers } from "../../../src/interfaces/http/recovery";

const report={processed:2,healed:1,skipped:0,remaining:3,durationMs:10,partialFailures:1};
const token=Buffer.alloc(32,7).toString("base64url");
function fixture() {
  const reconcile=vi.fn(async()=>({...report,internal:"synthetic-secret"}));
  const status=vi.fn(async()=>({state:"pending" as const,pollAfterMs:3000,internal:"synthetic-secret"}));
  const handlers=createRecoveryHandlers({cronSecret:"synthetic-external",vercelSecret:"synthetic-vercel",reconcile,status,
    clientIp:()=> "192.0.2.1"});
  return {handlers,reconcile,status};
}
function request(method:string,auth?:string) {
  return new Request("https://example.invalid/api/pay",{method,...(auth===undefined?{}:{headers:{authorization:auth}})});
}
test("F18 rejects wrong methods and cross-secret or malformed bearer without invoking recovery",async()=>{
  const {handlers,reconcile}=fixture();
  expect((await handlers.cron(request("GET"))).status).toBe(405);
  expect((await handlers.scheduled(request("POST"))).status).toBe(405);
  for(const auth of [undefined,"Bearer synthetic-vercel","bearer synthetic-external","Bearer synthetic-external, other","Basic synthetic-external"]) {
    expect((await handlers.cron(request("POST",auth))).status).toBe(401);
  }
  expect((await handlers.scheduled(request("GET","Bearer synthetic-external"))).status).toBe(401);
  expect(reconcile).not.toHaveBeenCalled();
});
test("F18 valid schedulers invoke the same service with private uncached safe counts",async()=>{
  const {handlers,reconcile}=fixture();
  for(const response of [await handlers.cron(request("POST","Bearer synthetic-external")),await handlers.scheduled(request("GET","Bearer synthetic-vercel"))]){
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.has("location")).toBe(false);
    expect(await response.json()).toEqual(report);
  }
  expect(reconcile).toHaveBeenCalledTimes(2);
});
test("missing configuration and exceptions fail closed without reflecting sensitive values",async()=>{
  const reconcile=vi.fn(async()=>{throw new Error("synthetic-secret");});
  const handlers=createRecoveryHandlers({reconcile,status:async()=>{throw new Error(token);},clientIp:()=> "192.0.2.1"});
  expect((await handlers.cron(request("POST","Bearer undefined"))).status).toBe(401);
  expect(reconcile).not.toHaveBeenCalled();
  const response=await handlers.status(request("GET"),token);
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain(token);
});
test("status is GET-only, suppresses internal fields and returns no-referrer",async()=>{
  const {handlers,status}=fixture();
  expect((await handlers.status(request("POST"),token)).status).toBe(405);
  const response=await handlers.status(request("GET"),token);
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual({state:"pending",pollAfterMs:3000});
  expect(status).toHaveBeenCalledTimes(1);
});

test("exact mounted paths route directly and never redirect",async()=>{
  const {handlers,reconcile,status}=fixture();
  const url="https://example.invalid/api/pay";
  expect((await handlers.handle(new Request(url+"/cron/reconcile",{method:"POST",headers:{authorization:"Bearer synthetic-external"}}))).status).toBe(200);
  expect((await handlers.handle(new Request(url+"/scheduled/reconcile",{headers:{authorization:"Bearer synthetic-vercel"}}))).status).toBe(200);
  expect((await handlers.handle(new Request(url+"/sessions/"+token+"/status"))).status).toBe(200);
  expect((await handlers.handle(new Request(url+"/cron/reconcile/"))).status).toBe(404);
  expect(reconcile).toHaveBeenCalledTimes(2);
  expect(status).toHaveBeenCalledWith(token,"192.0.2.1",expect.any(AbortSignal));
});
