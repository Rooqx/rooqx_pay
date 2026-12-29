// Installed merchant entry points: use the real app handlers and public SDK,
// not private core imports or test-created receipts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync,chmodSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PayConfig, RefundInput } from "@rooqx-pay/core/types";
import { GET as shopGet,POST as shopPost } from "../../app/api/shop/route";
import { GET as payGet,POST as payPost } from "../../app/api/pay/[...path]/route";
import { GET as download } from "../../app/api/download/[sku]/route";
import { runtime,withGuest } from "../../app/store/runtime";
import type { Basket,Order } from "../../app/store/store";
import type { ReturnBook } from "../../app/store/return-intent";

type Install={provisionGuest(id:string):Promise<string>;approveReturn(input:RefundInput,order:Order):Promise<boolean>;config:Omit<PayConfig,"authorize"|"hooks"|"environment"|"deployment"|"allowedDestinations"|"appOrigin">};
type PublicOrder={id:string;state:string;receipt:string|null;quote:{totalMinor:number};returnBook:ReturnBook;delivery:{state:string}|null};
type Delivery={deliveryKey:string;eventKey:string;receiptId:string|null;destination:string;projectId:string;environment:string;envelope:unknown};
export type Notice={delivery:string;event:string;kind:string;envelope_kind:string;payment:string|null;attempt:string|null;refund:string|null;review_case:string|null;receipt:string|null;invocations:number};
const g=globalThis as typeof globalThis&{rqxp042RecoveryInstallation?:Install;rqxp042Runtime?:ReturnType<typeof runtime>};
export class MerchantApproval {
  constructor(readonly file:string){
    this.tx(db=>db.exec("CREATE TABLE IF NOT EXISTS approvals(command TEXT PRIMARY KEY,order_id TEXT,terms TEXT); CREATE TABLE IF NOT EXISTS notices(delivery TEXT PRIMARY KEY,event TEXT UNIQUE,kind TEXT,envelope_kind TEXT,payment TEXT,attempt TEXT,refund TEXT,review_case TEXT,receipt TEXT,invocations INTEGER NOT NULL);"));chmodSync(file,0o600);
  }
  private tx<T>(fn:(db:DatabaseSync)=>T):T{
    const db=new DatabaseSync(this.file);try{db.exec("BEGIN IMMEDIATE");const x=fn(db);db.exec("COMMIT");return x;}catch(e){if(db.isTransaction)db.exec("ROLLBACK");throw e;}finally{db.close();}
  }
  private command(i:RefundInput){assert(typeof i.idempotencyKey==="string");return i.idempotencyKey;}
  /** Called by the independently admitted merchant operator, not a guest action. */
  authorize(i:RefundInput,orderId:string){this.tx(db=>db.prepare("INSERT INTO approvals VALUES(?,?,?)").run(this.command(i),orderId,JSON.stringify(i)));}
  matches(i:RefundInput,order:Order){return this.tx(db=>db.prepare("SELECT 1 FROM approvals WHERE command=? AND order_id=? AND terms=?").get(this.command(i),order.id,JSON.stringify(i))!==undefined);}
  get(command:string):RefundInput|undefined{return this.tx(db=>{const r=db.prepare("SELECT terms FROM approvals WHERE command=?").get(command);return r?JSON.parse(String(r.terms)) as RefundInput:undefined;});}
  notice(d:Delivery,kind:string){this.tx(db=>{
    // Exact durable recipient identity and cardinality are independent of the
    // engine ACK. Retrying increments only the invocation counter, not effects.
    const e=d.envelope as Record<string,unknown>;
    assert(typeof e.kind==="string"&&(typeof e.paymentId==="string"||e.kind==="onPaymentQuarantined"&&typeof e.attemptId==="string"));
    const optional=(value:unknown)=>{assert(value==null||typeof value==="string");return value??null;};
    const terms=[d.deliveryKey,d.eventKey,kind,e.kind,optional(e.paymentId),optional(e.attemptId),optional(e.refundId),optional(e.caseId),d.receiptId] as const;
    db.prepare("INSERT OR IGNORE INTO notices VALUES(?,?,?,?,?,?,?,?,?,0)").run(...terms);
    const updated=db.prepare("UPDATE notices SET invocations=invocations+1 WHERE delivery=? AND event=? AND kind=? AND envelope_kind=? AND payment IS ? AND attempt IS ? AND refund IS ? AND review_case IS ? AND receipt IS ?").run(...terms);
    assert.equal(updated.changes,1);

  });}
  notices(){return this.tx(db=>db.prepare("SELECT * FROM notices ORDER BY delivery").all() as unknown as Notice[]);}
  count(kind:string){return this.tx(db=>Number(db.prepare("SELECT count(*) n FROM notices WHERE kind=?").get(kind)?.n));}
}
export async function openShop(dir:string,install:Install,approvals:MerchantApproval,localFetch:typeof fetch){
  assert(process.env.NODE_ENV==="test"&&!g.rqxp042Runtime&&!g.rqxp042RecoveryInstallation);
  let origin="";
  // The application restricts test origins to this small port range. Claim a
  // free listener atomically and never change the application's host policy.
  const server=createServer(async(req,res)=>{
    try{
      const chunks:Buffer[]=[];let size=0;
      for await(const c of req){size+=Buffer.byteLength(c);if(size>128*1024)throw Error("fixture request too large");chunks.push(Buffer.from(c));}
      const headers=new Headers();for(let i=0;i<req.rawHeaders.length;i+=2)headers.append(req.rawHeaders[i]!,req.rawHeaders[i+1]!);
      const method=req.method??"GET",u=new URL(req.url??"/",origin);
      if(u.origin!==origin)throw Error("foreign origin");
      const request=new Request(u,{method,headers,...(method==="GET"||method==="HEAD"?{}:{body:Buffer.concat(chunks)})});
      let response:Response;
      if(u.pathname==="/api/shop")response=await (method==="GET"?shopGet:shopPost)(request);
      else if(u.pathname.startsWith("/api/pay/"))response=await (method==="GET"?payGet:payPost)(request);
      else if(/^\/api\/download\/[a-z-]+$/.test(u.pathname))response=await download(request,{params:Promise.resolve({sku:u.pathname.split("/").at(-1)!})});
      else response=new Response(null,{status:404});
      res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));
    }catch{res.writeHead(503);res.end();}
  });
  for(let p=30420;p<=30429;p++){
    const accepted=await new Promise<boolean>(resolve=>{
      const onError=()=>{server.removeListener("listening",onListen);resolve(false);};
      const onListen=()=>{server.removeListener("error",onError);resolve(true);};
      server.once("error",onError);server.once("listening",onListen);server.listen(p,"127.0.0.1");
    });
    if(accepted){origin="http://127.0.0.1:"+p;break;}
  }
  assert(origin,"no isolated allowed port");
  const storeDir=join(dir,"rqxp042_merchant");
  const path=join(dir,"installation.mjs");
  copyFileSync(new URL("./installation.mjs",import.meta.url),path);
  const old={origin:process.env.RQXP042_ORIGIN,dir:process.env.RQXP042_STORE_DIR,module:process.env.RQXP042_INSTALLATION_MODULE};
  process.env.RQXP042_ORIGIN=origin;process.env.RQXP042_STORE_DIR=storeDir;process.env.RQXP042_INSTALLATION_MODULE=path;
  g.rqxp042RecoveryInstallation=install;
  const cookies=new Set<string>();
  const call=(path:string,opts:RequestInit={})=>{const url=new URL(path,origin);assert.equal(url.origin,origin);return localFetch(url,{...opts,redirect:"manual"});};
  async function post(cookie:string,body:object,code=200){
    const r=await call("/api/shop",{method:"POST",headers:{"content-type":"application/json",origin,"sec-fetch-site":"same-origin",...(cookie?{cookie}:{})},body:JSON.stringify(body)});
    assert.equal(r.status,code,"shop "+JSON.stringify(body).slice(0,30));
    return await r.json() as {order:PublicOrder;url:string;pending:boolean;engineStatus:string;awaitingApproval?:boolean};
  }
  async function guest(){
    const r=await call("/api/shop",{method:"POST",headers:{"content-type":"application/json",origin,"sec-fetch-site":"same-origin"},body:'{"action":"guest"}'});
    assert.equal(r.status,201);const c=r.headers.get("set-cookie")!;assert(c.includes("HttpOnly")&&c.includes("SameSite=Strict"));const cookie=c.split(";")[0]!;cookies.add(cookie);return cookie;
  }
  async function state(cookie:string){const r=await call("/api/shop",{headers:{cookie}});assert.equal(r.status,200);return await r.json() as {orders:PublicOrder[];features:string[];access:string;enabled:boolean};}
  async function begin(cookie:string,basket:Basket,lost=false){
    const body={action:"approve",basket,command:randomUUID(),presentation:"hosted_page"};
    const {order}=await post(cookie,body);assert.equal((await post(cookie,body)).order.id,order.id);
    return startApproved(cookie,order,lost);
  }
  async function shortLived(cookie:string,lost=false){
    // Real merchant approval using its explicit test clock input. No row
    // seeding or engine clock changes: the persisted expiry is 30s ahead
    // and we wait for the actual clocks before independently capturing.
    const rt=await runtime(),token=cookie.split("=")[1]!;
    const order=rt.store.approve(token,[{sku:"weekender",quantity:1}],"hosted_page",Date.now()-10*60000+30000,randomUUID());
    const publicOrder=(await state(cookie)).orders.find(o=>o.id===order.id)!;
    assert(publicOrder);
    await startApproved(cookie,publicOrder,lost,false);
    return {order:publicOrder,expires:order.expires};
  }
  async function startApproved(cookie:string,order:PublicOrder,lost:boolean,concurrent=true){
    const checkout=await post(cookie,{action:"checkout",orderId:order.id});
    const r=await call(checkout.url,{headers:{cookie}});assert.equal(r.status,200);
    const html=await r.text(),proof=html.match(/name="proof" value="([^"]+)"/)?.[1];assert(proof&&!/<script\b/i.test(html));
    const start=()=>call(checkout.url+"/start",{method:"POST",headers:{cookie,origin,"sec-fetch-site":"same-origin","content-type":"application/x-www-form-urlencoded"},body:"proof="+proof});
    const replies=concurrent?await Promise.all([start(),start()]):[await start()];
    console.log("protected start HTTP statuses",replies.map(r=>r.status).join(","));
    // The SQLite merchant fence may fail closed on lock contention. At least
    // one request must complete the actual expected outcome, and after
    // contention the exact proof must replay that outcome. Any concurrent
    // denial (403/503) cannot represent another provider dispatch.
    for(const reply of replies)assert([200,303,403,503].includes(reply.status));
    const first=replies.find(r=>r.status===(lost?200:303));
    assert(first,"expected real protected start");const replay=await start();assert.equal(replay.status,first.status);
    if(lost){assert.match(await first.text(),/pending/);assert.match(await replay.text(),/pending/);}
    else {assert(first.headers.get("location")?.startsWith("https://checkout.synthetic.test/pay/"));assert.equal(first.headers.get("location"),replay.headers.get("location"));}
    assert.equal((await post(cookie,{action:"refresh",orderId:order.id})).engineStatus,"pending");
    return order;
  }
  async function currentOrder(id:string){
    const rt=await runtime();
    for(const cookie of cookies){const token=cookie.split("=")[1]!,guest=rt.store.principal(token),order=rt.store.owned(token,id);if(guest&&order)return {rt,guest,order};}
    throw Error("merchant order authority missing");
  }
  let loseHook=false;
  async function hook(d:Delivery,signal:AbortSignal){
    signal.throwIfAborted();assert(d.destination==="sdk"&&d.projectId===install.config.projectId&&d.environment==="test");
    const e=d.envelope as Record<string,unknown>;assert(e&&typeof e.kind==="string");
    if(e.kind==="onPaymentSucceeded"){
      // One host poller owns every destination. Never call deliverHooks while
      // this delivery is already claimed. Authenticated public SDK readback,
      // then the SAME merchant handler used by the app's SDK hook.
      assert(typeof e.orderReference==="string"&&d.receiptId);
      const {rt,guest,order}=await currentOrder(e.orderReference);
      assert(order.customer&&order.session&&rt.pay);
      const actual=await withGuest(guest,()=>rt.pay!.checkout.getSession({customerId:order.customer!,sessionId:order.session!,orderReference:order.id,orderRevision:order.revision}),order);
      assert(actual.receipt&&actual.receipt.id===d.receiptId&&actual.receipt.paymentId===e.paymentId);
      signal.throwIfAborted();const effect=rt.store.recordReceipt(actual.receipt);
      assert(["paid","replay","review"].includes(effect));
      // A retained late receipt is not merchant fulfillment.
      approvals.notice(d,effect==="review"||(effect==="replay"&&order.state==="review")?"merchant_receipt_review":e.kind);
      if(loseHook){loseHook=false;throw Error("synthetic callback committed; acknowledgement lost");}
    }else{
      // The independent test owner's durable review/refund notification
      // journal is the actual recipient; unknown kinds are never ACKed.
      assert(["onPaymentQuarantined","onRefundSucceeded","onRefundNeedsAttention"].includes(e.kind));
      approvals.notice(d,e.kind);
    }
  }
  async function authorizeReturn(orderId:string,id:string,previousId:string|null,items:{lineId:string;quantity:number}[],shippingMinor:number){
    const {rt,order}=await currentOrder(orderId);
    const saved=rt.store.prepareCustomerReturn(order,id,items,shippingMinor,previousId);
    assert(saved.replayed&&saved.state==="reserved"&&!saved.canCheck);approvals.authorize(saved.input,order.id);return saved.input;
  }
  async function restart(){
    const rt=await runtime();await rt.pay?.close();delete g.rqxp042Runtime;
    assert((await runtime()).pay);
  }
  async function close(){
    try{if(g.rqxp042Runtime)await (await g.rqxp042Runtime).pay?.close();}
    finally{
      delete g.rqxp042Runtime;delete g.rqxp042RecoveryInstallation;
      for(const [k,v] of Object.entries({RQXP042_ORIGIN:old.origin,RQXP042_STORE_DIR:old.dir,RQXP042_INSTALLATION_MODULE:old.module})){
        if(v===undefined)delete process.env[k];else process.env[k]=v;
      }
      server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));
    }
  }
  return {origin,call,post,guest,state,begin,shortLived,currentOrder,authorizeReturn,hook,restart,close,storeDir,loseNextHook:()=>{loseHook=true;},runtime};
}
