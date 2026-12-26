import { describe,expect,test,vi } from "vitest";
import { createPay } from "../../../src";
import type { PayConfig } from "../../../src/types";
import { generateUuidV7 as id } from "../../../src/infra/database/uuid";
import { adapters } from "../../../src/interfaces/http";
import { createRecoveryHandlers } from "../../../src/interfaces/http/recovery";
const config=():PayConfig=>({environment:"test",deployment:"local",database:"postgres://localhost:5432/synthetic",projectId:id(),privacy:{installationId:"synthetic",readinessNonce:id()},authorize:()=>null});
describe("SDK boundaries",()=>{
  test("startup rejects unknown config, missing scope, malformed URL and routing without registered account",()=>{
    for(const bad of [{...config(),unexpected:true},{...config(),projectId:"not-uuid"},{...config(),database:"https://wrong"},{...config(),routing:{fallback:"stripe"}}])
      expect(()=>createPay(bad as PayConfig)).toThrow();
  });
  test("mixed encryption formats rejected without echoing material",()=>{
    const secret=Buffer.alloc(32,1).toString("base64");
    vi.stubEnv("ENCRYPTION_KEYS","2:"+secret);vi.stubEnv("ENCRYPTION_KEY",secret);
    try {expect(()=>createPay(config())).toThrow(/invalid/i);}finally{vi.unstubAllEnvs();}
  });
  test("strict runtime negatives fail before authorization and pool connection",async()=>{
    const spy=vi.fn(()=>null),pay=createPay({...config(),authorize:spy});
    const base={mode:"payment",customerId:id(),order:{reference:id(),revision:1},amountMinor:100,currency:"USD",successUrl:"/ok",cancelUrl:"/cancel"};
    try {
      for(const change of [{amountMinor:1.1},{amountMinor:Number.MAX_SAFE_INTEGER+1},{currency:"usd"},{creditAmount:2},
        {customer:{externalId:"a",email:"a@example.com"}},{metadata:{secret:"no"}},{order:{reference:id(),revision:1,lineItems:Array(201).fill({})}},{amountMinor:0}])
        await expect(pay.checkout.create({...base,...change} as never)).rejects.toMatchObject({code:"VALIDATION_ERROR"});
      await expect(pay.credits.grant({customerId:id(),units:1,reason:"test",idempotencyKey:"a",idempotencyHeader:"b"})).rejects.toMatchObject({code:"IDEMPOTENCY_CONFLICT"});
      await expect(pay.subscriptions.startTrial({customerId:id(),planId:"a",days:1,end:new Date(),idempotencyKey:"a"} as never)).rejects.toMatchObject({code:"VALIDATION_ERROR"});
      const get=vi.fn(()=>{throw Error("secret");});const bad=Object.defineProperty({...base},"amountMinor",{get,enumerable:true});
      await expect(pay.checkout.create(bad as never)).rejects.toMatchObject({code:"VALIDATION_ERROR"});expect(get).not.toHaveBeenCalled();
      expect(spy).not.toHaveBeenCalled();
    } finally {await pay.close();}
  });
  test("unknown routes, admin, checkout start and method mismatch are denied",async()=>{
    const pay=createPay(config());
    try {
      const h=pay.nextHandler();
      expect((await h.GET(new Request("https://x/api/pay/admin/users"))).status).toBe(404);
      expect((await h.POST(new Request("https://x/api/pay/checkout/a/start",{method:"POST"}))).status).toBe(404);
      expect((await h.GET(new Request("https://x/api/pay/webhooks/stripe"))).status).toBe(405);
      expect((await h.POST(new Request("https://x/api/pay/cron/reconcile",{method:"POST"}))).status).toBe(401);
      expect((await h.GET(new Request("https://x/api/pay/scheduled/reconcile"))).status).toBe(404);
    }finally {await pay.close();}
  });
  test("shared router preserves exact raw webhook bytes; separate cron and scheduled authentication",async()=>{
    const read=vi.fn(async(req:Request)=>new Response(await req.arrayBuffer()));
    const recovery=createRecoveryHandlers({cronSecret:"first",vercelSecret:"second",reconcile:async()=>({processed:1,healed:1,skipped:0,remaining:0,durationMs:1,partialFailures:0}),
      status:async()=>({state:"pending",pollAfterMs:3000}),clientIp:()=>"127.0.0.1"});
    const h=adapters({...recovery,webhooks:new Map([["stripe",read]])},"https://x");
    const body=' { "synthetic" : 1 }\n';
    expect(await (await h.nextHandler().POST(new Request("https://x/api/pay/webhooks/stripe",{method:"POST",body}))).text()).toBe(body);
    expect((await h.nextHandler().POST(new Request("https://x/api/pay/cron/reconcile",{method:"POST",headers:{Authorization:"Bearer first"}}))).status).toBe(200);
    expect((await h.scheduledHandler()(new Request("https://x/api/pay/scheduled/reconcile",{headers:{Authorization:"Bearer first"}}))).status).toBe(401);
    expect((await h.scheduledHandler()(new Request("https://x/api/pay/scheduled/reconcile",{headers:{Authorization:"Bearer second"}}))).status).toBe(200);
  });
});

test("Node middleware exact raw stream and Hono host mount use one route table",async()=>{
  const {createServer}=await import("node:http");
  const recovery=createRecoveryHandlers({reconcile:async()=>{throw Error("not configured");},
    status:async()=>({state:"pending",pollAfterMs:3000}),clientIp:()=>"127.0.0.1"});
  const h=adapters({...recovery,webhooks:new Map([["stripe",async request=>new Response(await request.arrayBuffer())]])},"http://127.0.0.1");
  let mounted:((ctx:{req:{raw:Request}})=>Promise<Response>)|undefined;
  const app={on(_methods:string[],_path:string,fn:(ctx:{req:{raw:Request}})=>Promise<Response>){mounted=fn;return app;}};
  expect(h.honoHandler(app)).toBe(app);
  expect((await mounted!({req:{raw:new Request("https://x/api/pay/webhooks/stripe")}})).status).toBe(405);
  const server=createServer(h.nodeHandler());await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
  try {
    const address=server.address() as {port:number};
    const raw=Buffer.from([1,2,3,0,255]);
    const result=await fetch("http://127.0.0.1:"+address.port+"/webhooks/stripe",{method:"POST",body:raw});
    expect(Buffer.from(await result.arrayBuffer())).toEqual(raw);
  }finally{await new Promise<void>((r,j)=>server.close(e=>e?j(e):r()));}
});

test("versioned keyring, shorthand and rotation collision rules at public startup",async()=>{
  const {createHash}=await import("node:crypto");
  const one=createHash("sha256").update("synthetic-one").digest("base64"),two=createHash("sha256").update("synthetic-two").digest("base64");
  try {
    vi.stubEnv("ENCRYPTION_KEYS","2:"+two+",1:"+one);
    await createPay(config()).close();
    vi.stubEnv("ENCRYPTION_KEYS","2:"+two+",2:"+one);
    expect(()=>createPay(config())).toThrow();
    vi.stubEnv("ENCRYPTION_KEYS",undefined);
    vi.stubEnv("ENCRYPTION_KEY",one);
    await createPay(config()).close();
    vi.stubEnv("ENCRYPTION_KEY_PREVIOUS",two);
    expect(()=>createPay(config())).toThrow();
  }finally{vi.unstubAllEnvs();}
});

test("startup preflights nested data and never calls getters or proxy traps",async()=>{
  const getter=vi.fn(()=>{throw Error("synthetic-canary");});
  const accessor=Object.defineProperty({},"pullVerifyOnStatus",{get:getter,enumerable:true});
  const proxied=new Proxy({},{get:getter,ownKeys:getter});
  const sparse=Object.defineProperty(Array(1),"0",{get:getter,enumerable:true});
  for(const malformed of [false,1,null,[],new Date(0),accessor,proxied,{extra:true}])
    expect(()=>createPay({...config(),checkout:malformed} as PayConfig)).toThrow(expect.objectContaining({code:"VALIDATION_ERROR"}));
  for(const malformed of [{allowedDestinations:sparse},{providers:null},{routing:null},{planRevisions:null},{status:null},{hooks:null},
    {privacy:proxied},{recovery:proxied},{cron:{enabled:1}},{plans:{pro:proxied}},{packs:{bundle:proxied}},
    {security:Object.defineProperty({},"checkoutSigningKey",{get:getter,enumerable:true})}])
    expect(()=>createPay({...config(),...malformed} as PayConfig)).toThrow(expect.objectContaining({code:"VALIDATION_ERROR"}));
  expect(getter).not.toHaveBeenCalled();
  await createPay({...config(),checkout:{pullVerifyOnStatus:false},cron:{enabled:false},vercelCron:{enabled:false}}).close();
});
test("scheduler configuration rejects same secret, unbound service and mismatched installation before connection",async()=>{
  const c=config(),first="synthetic-sdk-cron-0123456789-abcdefghijklmnop",second="synthetic-sdk-scheduled-9876543210-zyxwvutsrq";
  const reconcile=vi.fn(async()=>{throw Error("must not run");});
  const enabled={...c,cron:{enabled:true},vercelCron:{enabled:true}};
  const recovery={projectId:c.projectId,environment:c.environment,...c.privacy,reconcile};
  try {
    vi.stubEnv("RQXP_CRON_SECRET",first);vi.stubEnv("CRON_SECRET",first);
    expect(()=>createPay({...enabled,recovery})).toThrow(expect.objectContaining({code:"VALIDATION_ERROR"}));
    vi.stubEnv("CRON_SECRET",second);
    expect(()=>createPay(enabled)).toThrow(expect.objectContaining({code:"UNSUPPORTED_CAPABILITY"}));
    expect(()=>createPay({...enabled,recovery:{...recovery,installationId:"other"}})).toThrow(expect.objectContaining({code:"VALIDATION_ERROR"}));
    const pay=createPay({...enabled,recovery});await pay.close();expect(reconcile).not.toHaveBeenCalled();
  } finally {vi.unstubAllEnvs();}
});
