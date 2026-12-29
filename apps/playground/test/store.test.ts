import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, catalog, quote } from "../app/store/store.ts";

test("ECO-02: total is computed in minor units from catalog, never browser amount", () => {
  const q = quote([{ sku: "field-notes", quantity: 3 }]);
  assert.equal(q.lines[0]?.unitAmountMinor, 1500);
  assert.equal(q.lines[0]?.discountMinor, 101);
  assert.equal(q.totalMinor, 4838);
  assert.throws(() => quote([{ sku: "field-notes", quantity: 1, amountMinor: 1 }]));
});

test("ECO-01: wrong guest and expired guest have no order access", () => {
  const dir = mkdtempSync(join(tmpdir(), "rqxp042_test_"));
  try {
    const store = new Store(join(dir, "store.sqlite"));
    const a = store.createGuest(1000), b = store.createGuest(1000);
    const o = store.approve(a.token, [{ sku: catalog[0]!.sku, quantity: 1 }], "hosted_page", 1001);
    assert.equal(store.owned(b.token, o.id, 1002), null);
    assert.equal(store.owned(a.token, o.id, 1000 + 31 * 60_000), null);
    assert.throws(() => store.approve(a.token, [{ sku: catalog[0]!.sku, quantity: 1 }], "hosted_page", 1000 + 31 * 60_000));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { SyntheticCarrier, deliver } from "../app/store/carrier.ts";
import type { Receipt, RefundResult } from "@rooqx-pay/core/types";

const scope={projectId:"test-project",account:{provider:"stripe" as const,accountId:"test-account",merchantRef:"synthetic"},origin:"http://127.0.0.1:30420"};
const fixture=(now=Date.now())=>{
  const dir=mkdtempSync(join(tmpdir(),"rqxp042_merchant_")),file=join(dir,"store.sqlite"),store=new Store(file,scope);
  const a=store.createGuest(now,"018f1111-1111-7111-8111-111111111111"),b=store.createGuest(now,"018f2222-2222-7222-8222-222222222222");
  return {dir,file,store,a,b,now,close:()=>rmSync(dir,{recursive:true,force:true})};
};
const receipt=(o:ReturnType<Store["approve"]>, id:string, now:number):Receipt=>({
  id:"receipt-"+id,projectId:scope.projectId,environment:"test",customerId:o.customer!,orderReference:o.id,
  orderRevision:o.revision,paymentId:"payment-"+id,amountMinor:o.quote.totalMinor,currency:o.quote.currency,issuedAt:new Date(now)
});
// Receipt/refund DTOs below are explicitly merchant-boundary test doubles.
// No synthetic capture is asserted to have occurred in the payment engine.
async function child(file:string,method:string,...args:string[]){
  const p=spawn(process.execPath,["--experimental-strip-types",new URL("merchant-child.ts",import.meta.url).pathname,file,method,...args],{stdio:["pipe","pipe","pipe"]});
  let output="",err="";
  p.stdout.on("data",x=>output+=x.toString());p.stderr.on("data",x=>err+=x.toString());
  const closed=once(p,"close") as Promise<[number|null,string|null]>;
  await new Promise<void>((resolve,reject)=>{
    const ready=()=>{if(output.includes("ready\n")){p.stdout.off("data",ready);resolve();}};
    p.stdout.on("data",ready);p.once("exit",code=>reject(Error("worker exited before barrier "+code+" "+err)));ready();
  });
  return {go:()=>p.stdin.end("go\n"),done:async()=>{const [code]=await closed;return {code,output,err};}};
}

test("ECO-01 link digest is owner- and expiry-scoped, raw capability is never persisted",()=>{
  const f=fixture();try{
    const o=f.store.approve(f.a.token,[{sku:"field-notes",quantity:1}],"hosted_page",f.now);
    const capability="a".repeat(43);
    f.store.saveSession(o,"session",capability);
    assert(f.store.ownsLink(f.a.token,capability,f.now));
    assert(!f.store.ownsLink(f.b.token,capability,f.now));
    assert(!f.store.ownsLink(f.a.token,capability,o.expires));
    const db=new DatabaseSync(f.file);try{assert.equal(db.prepare("SELECT length(digest) n FROM links").get()?.n,64);}finally{db.close();}
    assert(!readFileSync(f.file).includes(capability));assert(!readFileSync(f.file).includes(f.a.token));
  }finally{f.close();}
});

test("ECO-02 every altered component rejects, exact approved root is replayed even after payment",()=>{
  const f=fixture();try{
    const basket=[{sku:"field-notes",quantity:3}],o=f.store.approve(f.a.token,basket,"hosted_page",f.now,"cart-one");
    for(const [key,value] of [["unitAmountMinor",1],["price",1],["currency","EUR"],["discountMinor",9999],["taxMinor",0],["shippingMinor",1]] as const)assert.throws(()=>f.store.approve(f.a.token,[{...basket[0],[key]:value}],"hosted_page",f.now,"cart-one"),/invalid_cart/);
    assert.throws(()=>f.store.approve(f.a.token,[{sku:"field-notes",quantity:2}],"hosted_page",f.now,"cart-one"),/revision_locked/);
    assert.throws(()=>f.store.approve(f.a.token,basket,"redirect",f.now,"cart-one"),/revision_locked/);
    assert.throws(()=>f.store.approve(f.a.token,basket,"hosted_page",f.now,"cart-two"),/revision_locked/);
    assert.equal(f.store.recordReceipt(receipt(o,"one",f.now),f.now),"paid");
    assert.equal(f.store.approve(f.a.token,basket,"hosted_page",f.now,"cart-one").id,o.id);
    assert.equal(f.store.counts().orders,1);
  }finally{f.close();}
});

test("ECO-03 independent process race last unit, release and late capture preserve both facts and one shipment",async()=>{
  const f=fixture();try{
    const a=await child(f.file,"approve",f.a.token,String(f.now),"race-a"),b=await child(f.file,"approve",f.b.token,String(f.now),"race-b");
    a.go();b.go(); const results=await Promise.all([a.done(),b.done()]);
    assert.equal(results.filter(r=>r.output.includes('"order"')).length,1);
    const winner=f.store.orders(f.a.token,f.now)[0]??f.store.orders(f.b.token,f.now)[0]!;
    const loser=winner.guest===f.a.id?f.b:f.a;
    assert.throws(()=>f.store.approve(loser.token,[{sku:"weekender",quantity:1}],"hosted_page",f.now,"retry"),/stock_unavailable/);
    f.store.inventory(winner.expires);
    const o=f.store.approve(loser.token,[{sku:"weekender",quantity:1}],"hosted_page",winner.expires,"retry");
    assert.equal(f.store.recordReceipt(receipt(o,"winner",winner.expires+1),winner.expires+1),"paid");
    assert.equal(f.store.recordReceipt(receipt(winner,"late",winner.expires+1),winner.expires+1),"review");
    assert.equal(f.store.recordReceipt(receipt(winner,"late",winner.expires+1),winner.expires+1),"replay");
    assert.deepEqual(f.store.counts(),{orders:2,receipts:2,delivery:1,resolution:1,returns:0});
    assert.equal(f.store.delivery(winner.id),null);
    console.log("ECO-03 persisted",f.store.counts());
  }finally{f.close();}
});

test("ECO-04 actual process exits before and after merchant commit; independent carrier acknowledgement lost",async()=>{
  const f=fixture();try{
    const o=f.store.approve(f.a.token,[{sku:"weekender",quantity:1}],"hosted_page",f.now),r=receipt(o,"crash",f.now);
    const pre=await child(f.file,"receipt",JSON.stringify(r),String(f.now),"before");pre.go();assert.equal((await pre.done()).code,91);
    assert.equal(f.store.counts().receipts,0);assert.equal(f.store.counts().delivery,0);
    const post=await child(f.file,"receipt",JSON.stringify(r),String(f.now),"after");post.go();assert.equal((await post.done()).code,92);
    assert.equal(new Store(f.file,scope).recordReceipt(r,f.now),"replay");
    assert.equal(f.store.counts().receipts,1);assert.equal(f.store.counts().delivery,1);
    const carrierFile=join(f.dir,"carrier.sqlite"),carrier=new SyntheticCarrier(carrierFile);
    const lost=await child(f.file,"carrier",carrierFile,o.id);lost.go();assert.equal((await lost.done()).code,93);
    assert.equal(f.store.delivery(o.id)?.state,"unknown");
    assert.equal(deliver(new Store(f.file,scope),new SyntheticCarrier(carrierFile),o.id),"recovered");
    assert.equal(deliver(f.store,carrier,o.id),"unchanged");
    const db=new DatabaseSync(carrierFile);try{assert.equal(db.prepare("SELECT count(*) n FROM shipments").get()?.n,1);}finally{db.close();}
    assert.equal(f.store.delivery(o.id)?.state,"delivered");
    console.log("ECO-04 persisted",f.store.counts(),"one carrier row");
  }finally{f.close();}
});

test("T27 merchant receipt hook/repeated polling converge; contradictory receipt goes to review",()=>{
  const f=fixture();try{
    const o=f.store.approve(f.a.token,[{sku:"weekender",quantity:1}],"hosted_page",f.now),r=receipt(o,"t27",f.now);
    assert.equal(f.store.recordReceipt(r,f.now),"paid");
    for(let n=0;n<10;n++)assert.equal(f.store.recordReceipt(r,f.now),"replay");
    assert.equal(f.store.recordReceipt({...r,amountMinor:r.amountMinor+1},f.now),"review");
    assert.equal(f.store.recordReceipt(receipt(o,"excess",f.now),f.now),"review");
    assert.equal(f.store.recordReceipt({...r,customerId:f.b.id},f.now),"review");
    assert.deepEqual(f.store.counts(),{orders:1,receipts:2,delivery:1,resolution:3,returns:0});
  }finally{f.close();}
});

test("ECO-05 overlapping returns reserve capacity; rejection frees only its allocation, cumulative residual exact",async()=>{
  const f=fixture();try{
    const root=f.store.approve(f.a.token,[{sku:"field-notes",quantity:3},{sku:"weekender",quantity:1}],"hosted_page",f.now);
    f.store.recordReceipt(receipt(root,"returns",f.now),f.now);
    const o=f.store.owned(f.a.token,root.id,f.now)!;
    const a=await child(f.file,"return",f.a.token,o.id,String(f.now),"r-a"),b=await child(f.file,"return",f.a.token,o.id,String(f.now),"r-b");a.go();b.go();
    const runs=await Promise.all([a.done(),b.done()]);
    assert.equal(runs.filter(r=>r.output.includes('"amount"')).length,1);
    const r=f.store.returns(o.id)[0]!,id=r.id as string;
    const dto=(key:string,amount:number,status:RefundResult["status"]):RefundResult=>({id:"refund-"+key,paymentId:o.payment!,amountMinor:amount,currency:"USD",status});
    f.store.observeRefund(id,dto(id,r.amount as number,"failed"));
    const second=f.store.prepareReturn(o,"second",[{lineId:"field-notes",quantity:1}]);
    assert.equal(second.amountMinor,r.amount);
    f.store.observeRefund("second",dto("second",second.amountMinor!,"succeeded"));
    // Different line may complete while another line's allocation is reserved.
    const tail=f.store.prepareReturn(o,"tail",[{lineId:"field-notes",quantity:2}]);
    const physical=f.store.prepareReturn(o,"physical",[{lineId:"weekender",quantity:1}],800);
    f.store.observeRefund("physical",dto("physical",physical.amountMinor!,"succeeded"));
    assert.throws(()=>f.store.prepareReturn(o,"overlap",[{lineId:"field-notes",quantity:1}]),/return_unresolved/);
    f.store.observeRefund("tail",dto("tail",tail.amountMinor!,"succeeded"));
    assert.equal(second.amountMinor!+tail.amountMinor!+physical.amountMinor!,o.quote.totalMinor);
    assert.throws(()=>f.store.prepareReturn(o,"more",[{lineId:"weekender",quantity:1}],1),/refund_cap/);
    assert.equal(f.store.prepareReturn(o,"tail",[{lineId:"field-notes",quantity:2}]).amountMinor,tail.amountMinor);
    console.log("ECO-05 final confirmed",f.store.returns(o.id).filter(r=>r.state==="succeeded").reduce((sum,r)=>sum+Number(r.amount),0),"original",o.quote.totalMinor);
  }finally{f.close();}
});

test("ECO-06 two digital orders share feature but unique product terms; merchant never creates entitlement grants",()=>{
  const f=fixture();try{
    const a=f.store.approve(f.a.token,[{sku:"field-notes",quantity:1}],"hosted_page",f.now,"digital-a");
    f.store.recordReceipt(receipt(a,"a",f.now),f.now);
    const b=f.store.approve(f.a.token,[{sku:"studio-atlas",quantity:1}],"hosted_page",f.now,"digital-b");
    f.store.recordReceipt(receipt(b,"b",f.now),f.now);
    assert.deepEqual(a.quote.features,["field-notes","studio-library"]);assert.deepEqual(b.quote.features,["studio-atlas","studio-library"]);
    const paid=f.store.owned(f.a.token,a.id,f.now)!,ret=f.store.prepareReturn(paid,"return-a",[{lineId:"field-notes",quantity:1}]);
    f.store.observeRefund("return-a",{id:"refund-a",paymentId:paid.payment!,amountMinor:ret.amountMinor!,currency:"USD",status:"succeeded"});
    assert.equal(f.store.owned(f.a.token,b.id,f.now)?.state,"paid");
    assert.equal(f.store.returns(b.id).length,0);assert.equal(f.store.counts().delivery,0);
    // Actual core grant revocation/check requires installed verification and
    // recovery service; no local entitlement boolean substitutes for it.
    const db=new DatabaseSync(f.file);try{assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name LIKE '%grant%'").get()?.n,0);}finally{db.close();}
  }finally{f.close();}
});

test("Merchant store refuses cross-installation reuse and immutable order updates",()=>{
  const f=fixture();try{
    const o=f.store.approve(f.a.token,[{sku:"studio-atlas",quantity:1}],"hosted_page",f.now);
    assert.throws(()=>new Store(f.file,{...scope,projectId:"wrong"}),/installation_scope_mismatch/);
    const db=new DatabaseSync(f.file);try{
      assert.throws(()=>db.prepare("UPDATE orders SET quote='{}' WHERE id=?").run(o.id),/immutable approval/);
    }finally{db.close();}
  }finally{f.close();}
});
test("Conflicting terminal refund evidence holds further merchant allocation for review",()=>{
  const f=fixture();try{
    const o=f.store.approve(f.a.token,[{sku:"field-notes",quantity:2}],"hosted_page",f.now);
    f.store.recordReceipt(receipt(o,"conflict",f.now),f.now);
    const paid=f.store.owned(f.a.token,o.id,f.now)!,input=f.store.prepareReturn(paid,"conflict",[{lineId:"field-notes",quantity:1}]);
    const r:RefundResult={id:"refund-conflict",paymentId:paid.payment!,amountMinor:input.amountMinor!,currency:"USD",status:"failed"};
    assert.equal(f.store.observeRefund("conflict",r),"recorded");
    assert.equal(f.store.observeRefund("conflict",{...r,status:"succeeded"}),"review");
    assert.equal(f.store.counts().resolution,1);
    assert.throws(()=>f.store.prepareReturn(paid,"another",[{lineId:"field-notes",quantity:1}]),/return_review/);
  }finally{f.close();}
});
