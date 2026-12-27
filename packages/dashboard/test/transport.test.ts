import {describe,expect,test,vi} from "vitest";
import {createElement} from "react";
import {renderToString} from "react-dom/server";
import {RooqxPayDashboard} from "../src/index";
import {AdminFailure,decodeRead,decodeSession,decodeWrite,makeClient,validateBase,isUuid,failureText} from "../src/components/api";
import {IntentBook,uuidV7} from "../src/components/intents";
import {buildIntent} from "../src/components/actions";
const origin="https://host.synthetic.test",base="/api/pay/admin";
const owner="018f0000-0000-7000-8000-000000000001",payment="018f0000-0000-7000-8000-000000000002",other="018f0000-0000-7000-8000-000000000003";
const marker="SYNTHETIC_PRIVATE_BANK_SECRET";
const proof="2000000000000."+"A".repeat(43)+"."+"B".repeat(43);
const session={role:"owner",environment:"test",csrf:proof,expiresAt:null};
const dto={id:payment,customerId:owner,amountMinor:"9007199254740993",currency:"NGN",status:"succeeded",refundStatus:"none",disputeStatus:"open",
  createdAt:"2026-12-27T00:00:00.000Z",capturedAt:null,rawContact:marker};
function reply(url:string,body:unknown,status=200,redirected=false):Response{
  const r=new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json"}});
  Object.defineProperties(r,{url:{value:url},redirected:{value:redirected}});
  return r;
}
const signal=()=>new AbortController().signal;
describe("embedded dashboard boundary",()=>{
  test("SSR and unverified environment do not disclose role, test/live or confidential records",()=>{
    const html=renderToString(createElement(RooqxPayDashboard,{environment:"live"}));
    expect(html).toContain("Verifying host session");expect(html).not.toContain("LIVE environment");
    expect(html).not.toContain("Credit balances");expect(html).not.toContain("Reserve refund");
  });
  test("only exact same-origin mounted path and HTTPS except loopback",()=>{
    expect(validateBase(base,origin)).toBe(origin+base);expect(validateBase(origin+base+"/",origin)).toBe(origin+base);
    for(const url of ["//evil.test/api/pay/admin","https://evil.test/api/pay/admin","/api/pay/admin?secret=x","/api/pay/admin#foo","/x/../api/pay/admin","/api/pay/admin/%2e%2e","api/pay/admin","https://user@host.synthetic.test/api/pay/admin"])
      expect(()=>validateBase(url,origin)).toThrow(AdminFailure);
    expect(()=>validateBase(base,"http://host.synthetic.test")).toThrow(AdminFailure);
    expect(validateBase(base,"http://127.0.0.1:1234")).toBe("http://127.0.0.1:1234"+base);
  });
  test("session projection derives role/environment and never consumes detailed invented permissions",()=>{
    expect(decodeSession({...session,permissions:["refund"],actorId:marker})).toEqual(session);
    expect(decodeSession({...session,role:"viewer",csrf:null}).role).toBe("viewer");
    for(const v of [{...session,role:"admin"},{...session,environment:"production"},{...session,csrf:marker},{...session,expiresAt:"yesterday"}])
      expect(()=>decodeSession(v)).toThrow(AdminFailure);
  });
  test("masked exact decimals, sibling scope mismatch, cursor and state rejection",()=>{
    const out=decodeRead("payments",{items:[dto],nextCursor:payment},{customerId:owner,limit:1});
    expect(out.items[0]?.amountMinor).toBe("9007199254740993");expect(out.items[0]?.disputeStatus).toBe("open");
    expect(JSON.stringify(out)).not.toContain(marker);
    expect(()=>decodeRead("payments",{items:[dto],nextCursor:null},{id:other})).toThrow();
    expect(()=>decodeRead("payments",{items:[dto],nextCursor:null},{customerId:other})).toThrow();
    expect(()=>decodeRead("payments",{items:[dto],nextCursor:other},{})).toThrow();
    expect(()=>decodeRead("payments",{items:[dto],nextCursor:null},{cursor:payment})).toThrow();
    expect(()=>decodeRead("payments",{items:[{...dto,status:marker}],nextCursor:null},{})).toThrow();
    expect(()=>decodeRead("payments",{items:[{...dto,amountMinor:9007199254740993}],nextCursor:null},{})).toThrow();
  });
  test("safe bounded DTO projections and arbitrary extras never echoed",()=>{
    expect(decodeRead("balances",{available:"9007199254740993",held:"0",expired:"0",contact:marker},{customerId:owner})).toEqual({available:"9007199254740993",held:"0",expired:"0"});
    expect(decodeRead("entitlements",{features:["read"],capped:false,spendableCredits:"17",secret:marker},{customerId:owner})).toEqual({features:["read"],capped:false,spendableCredits:"17"});
    expect(()=>decodeRead("backlog",[{kind:"refunds",count:1000,capped:false}],{})).toThrow();
    expect(()=>decodeRead("timeline",{items:[{id:payment,kind:marker,observedAt:dto.createdAt}],nextCursor:null},{customerId:owner,resourceId:payment,kind:"payment"})).toThrow();
    expect(()=>decodeRead("credentials",{items:[{id:payment,accountId:owner,provider:"stripe",purpose:"api",source:"environment",version:1,activatedAt:null,validUntil:null,revokedAt:null,disabled:false,hint:marker}],nextCursor:null},{})).toThrow();
  });
  test("same-origin credentials, no-store, redirect failure and exact CSRF/admin headers",async()=>{
    const transport=vi.fn(async(url:RequestInfo|URL,init?:RequestInit)=>reply(String(url),init?.method==="POST"?{id:other,paymentId:payment,amountMinor:"35",currency:"NGN",status:"pending"}:session));
    const api=makeClient(base,origin,transport);
    await api.read("session",{},signal());
    const input={commandId:other,reason:"correction" as const,customerId:owner,paymentId:payment,amountMinor:"35"};
    const r=await api.write("refund",input,proof,signal(),"NGN");
    expect(r.state).toBe("reserved");expect(r.detail).toContain("Not proof of provider settlement");
    const [url,opts]=transport.mock.calls[1]!;
    expect(url).toBe(origin+base+"/refunds");
    expect(opts).toMatchObject({credentials:"same-origin",mode:"same-origin",redirect:"error",cache:"no-store",referrerPolicy:"strict-origin",headers:{"X-RQXP-Admin":"1","X-RQXP-CSRF":proof}});
    expect(JSON.parse(String(opts?.body))).toEqual(input);
    expect(opts?.headers).not.toHaveProperty("Authorization");
    const redirected=makeClient(base,origin,async()=>reply("https://evil.test/read",session,200,true));
    await expect(redirected.read("session",{},signal())).rejects.toMatchObject({kind:"malformed"});
  });
  test("400, 403, 409, 429, 503 and ambiguous network handled without backend text or automated retry",async()=>{
    const input={commandId:other,reason:"correction" as const,customerId:owner,paymentId:payment,amountMinor:"35"};
    for(const [status,error,kind] of [[400,marker,"invalid"],[403,marker,"denied"],[409,"IDEMPOTENCY_CONFLICT","conflict"],[409,"OUTCOME_UNKNOWN","unknown"],[429,marker,"limited"],[503,marker,"unavailable"]] as const){
      const f=vi.fn(async(url:RequestInfo|URL)=>reply(String(url),{error,raw:marker},status));
      await expect(makeClient(base,origin,f).write("refund",input,proof,signal(),"NGN")).rejects.toMatchObject({kind});
      expect(f).toHaveBeenCalledTimes(1);expect(failureText[kind]).not.toContain(marker);
    }
    const f=vi.fn(async()=>{throw new Error(marker);});
    await expect(makeClient(base,origin,f).write("refund",input,proof,signal(),"NGN")).rejects.toMatchObject({kind:"unknown"});expect(f).toHaveBeenCalledTimes(1);
  });
  test("write response target, amount, currency and credential result verified",()=>{
    const input={commandId:other,reason:"correction" as const,customerId:owner,paymentId:payment,amountMinor:"35"};
    const v={id:other,paymentId:payment,amountMinor:"35",currency:"NGN",status:"pending"};
    expect(decodeWrite("refund",v,input,"NGN").state).toBe("reserved");
    expect(decodeWrite("refund",{...v,status:"succeeded"},input,"NGN")).toMatchObject({state:"refund_recorded",detail:expect.stringContaining("recorded refund status: succeeded")});
    for(const x of [{...v,paymentId:owner},{...v,amountMinor:"36"},{...v,currency:"USD"},{...v,status:marker}])
      expect(()=>decodeWrite("refund",x,input,"NGN")).toThrow();
    expect(()=>decodeWrite("validateCredential",{accountId:owner,purpose:"api",version:2,source:"vault",hint:marker,status:"eligible"},{commandId:other,reason:"rotation",accountId:owner,purpose:"api",version:2})).toThrow();
  });
  test("wire shape validation preserves exact integers and rejects invented targets, arbitrary reasons and mismatched paired inputs",()=>{
    expect(buildIntent("refund",{customerId:owner,paymentId:payment},{amountMinor:"9007199254740993"},"correction")).toMatchObject({amountMinor:"9007199254740993"});
    for(const amountMinor of ["0","01","1.2","1e9","9223372036854775808","-1"])expect(buildIntent("refund",{customerId:owner,paymentId:payment},{amountMinor},"correction")).toBeNull();
    expect(buildIntent("refund",{customerId:owner,paymentId:payment},{amountMinor:"35"},marker)).toBeNull();
    expect(buildIntent("replayHook",{}, {deliveryKey:marker},"operator_review")).toBeNull();
    expect(buildIntent("resolveCase",{customerId:owner,paymentId:payment},{caseId:other,revision:"1",disposition:"accepted_no_fulfillment",evidenceRef:marker},"operator_review")).toBeNull();
    expect(buildIntent("validateCredential",{accountId:owner,purpose:"api",version:1},{customerId:owner},"rotation")).toBeNull();
    expect(buildIntent("adjustCredits",{customerId:owner},{units:"2",direction:"down",expiresAt:dto.createdAt},"correction")).toBeNull();
  });
  test("RFC9562 UUIDv7 stable for duplicate/safe replay, changed intent new ID and synchronous single-dispatch gate",async()=>{
    const uuid=uuidV7(0x123456789abc);
    expect(uuid.startsWith("12345678-9abc-7")).toBe(true);expect(isUuid(uuid)).toBe(true);
    const book=new IntentBook(),v={customerId:owner,paymentId:payment,amountMinor:"35",reason:"correction"};
    const a=await book.prepare("refund",v),b=await book.prepare("refund",{...v});
    expect(a.entry.commandId).toBe(b.entry.commandId);expect(book.begin(a)).toBe(true);expect(book.begin(b)).toBe(false);
    book.finish(a,"unknown");const replay=await book.prepare("refund",v);expect(replay.entry.commandId).toBe(a.entry.commandId);expect(book.begin(replay)).toBe(true);book.finish(replay,{id:other,state:"reserved"});
    const changed=await book.prepare("refund",{...v,amountMinor:"36"});expect(changed.entry.commandId).not.toBe(a.entry.commandId);
    book.clear();expect(book.begin(a)).toBe(false);
  });
});
