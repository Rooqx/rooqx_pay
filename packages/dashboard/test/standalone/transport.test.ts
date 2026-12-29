import {afterEach,describe,expect,test,vi} from "vitest";
import {bindDashboard,fetch as scopedFetch,sessionRequest,revisionHeader} from "../../src/standalone/transport";
import {standaloneAdminUI} from "../../src/standalone";
const origin="http://127.0.0.1:30400",a="a".repeat(64),b="b".repeat(64);
afterEach(()=>vi.unstubAllGlobals());
describe("standalone scope transport",()=>{
  test("missing and invalid config cannot opt into preview",()=>{
    expect(()=>standaloneAdminUI(undefined as never)).toThrow();
    expect(()=>standaloneAdminUI({mode:"local_preview",environment:"live"} as never)).toThrow();
    expect(()=>standaloneAdminUI({mode:"disabled",environment:null})).not.toThrow();
  });
  test("rejects unbound or foreign calls without dispatch",async()=>{
    vi.stubGlobal("location",{origin});const transport=vi.fn();vi.stubGlobal("fetch",transport);
    await expect(scopedFetch(origin+"/api/pay/admin/session")).rejects.toThrow();
    const unbind=bindDashboard(a,()=>{});
    try{await expect(scopedFetch("https://foreign.example/api/pay/admin/session")).rejects.toThrow();expect(transport).not.toHaveBeenCalled();}
    finally{unbind();}
  });
  test("same-role cookie replacement denies old binding and clears data",async()=>{
    vi.stubGlobal("location",{origin});const invalidate=vi.fn();
    const transport=vi.fn(async()=>new Response("{}",{status:200,headers:{[revisionHeader]:b}}));vi.stubGlobal("fetch",transport);
    const unbind=bindDashboard(a,invalidate);
    try{await expect(scopedFetch(origin+"/api/pay/admin/payments")).rejects.toThrow("Session changed");expect(invalidate).toHaveBeenCalledOnce();}
    finally{unbind();}
  });
  test("late previous response cannot be delivered after revision changes",async()=>{
    vi.stubGlobal("location",{origin});let finish!:(r:Response)=>void;
    vi.stubGlobal("fetch",()=>new Promise<Response>(resolve=>{finish=resolve;}));
    const off=bindDashboard(a,()=>{});const pending=scopedFetch(origin+"/api/pay/admin/customers");
    const next=bindDashboard(b,()=>{});finish(new Response("{}",{headers:{[revisionHeader]:a}}));
    try{await expect(pending).rejects.toThrow("Inactive session");}finally{off();next();}
  });
  test("login uses one exact origin, transient proof, no redirects or browser storage",async()=>{
    vi.stubGlobal("location",{origin});
    const url=origin+"/api/pay/admin/login";
    const response=new Response("{}",{headers:{"Content-Type":"application/json"}});
    Object.defineProperty(response,"url",{value:url});
    const transport=vi.fn(async()=>response);vi.stubGlobal("fetch",transport);
    await sessionRequest("login",new AbortController().signal,{body:{secret:"synthetic"},proof:"synthetic-proof"});
    expect(transport).toHaveBeenCalledWith(url,expect.objectContaining({method:"POST",credentials:"same-origin",mode:"same-origin",cache:"no-store",redirect:"error",referrerPolicy:"strict-origin"}));
  });
});
