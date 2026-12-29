import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Receipt, RefundInput, RefundResult } from "@rooqx-pay/core/types";
import { Store } from "../app/store/store.ts";
import { acknowledgeIntent, createIntent, intentForRow, persistIntent, readIntent, reconcileIntent, storageKey } from "../app/store/return-intent.ts";
import type { ReturnIntent, ReturnTerms } from "../app/store/return-intent.ts";
import { requestReturn } from "../app/store/return-request.ts";

const scope={projectId:"test-project",account:{provider:"stripe" as const,accountId:"test-account",merchantRef:"synthetic"},origin:"http://127.0.0.1:30420"};
const one:ReturnTerms={items:[{lineId:"field-notes",quantity:1}],shippingMinor:0};
const memory=()=>{
  const m=new Map<string,string>();
  return {getItem:(k:string)=>m.get(k)??null,setItem:(k:string,v:string)=>{m.set(k,v);},removeItem:(k:string)=>{m.delete(k);}};
};
function fixture(physical=false) {
  const dir=mkdtempSync(join(tmpdir(),"rqxp042_return_")),file=join(dir,"merchant.sqlite"),now=Date.now();
  const store=new Store(file,scope),guest=store.createGuest(now,"018f1111-1111-7111-8111-111111111111");
  const other=store.createGuest(now,"018f2222-2222-7222-8222-222222222222");
  const root=store.approve(guest.token,[{sku:"field-notes",quantity:3},...(physical?[{sku:"weekender",quantity:1}]:[])],"hosted_page",now);
  const receipt:Receipt={id:"receipt-1",projectId:scope.projectId,environment:"test",customerId:root.customer!,orderReference:root.id,orderRevision:root.revision,paymentId:"payment-1",amountMinor:root.quote.totalMinor,currency:"USD",issuedAt:new Date(now)};
  assert.equal(store.recordReceipt(receipt,now),"paid");
  const order=store.owned(guest.token,root.id,now)!;
  const book=()=>store.returnBook(order);
  const begin=(terms=one)=>{const b=book();assert(b.next);return createIntent(order.id,b.next,b,terms);};
  const reserve=(i:ReturnIntent)=>store.prepareCustomerReturn(order,i.id,i.items,i.shippingMinor,i.previousId);
  const observe=(i:ReturnIntent,status:RefundResult["status"],amount:number)=>store.observeRefund(i.id,{id:"refund-"+i.id,paymentId:order.payment!,amountMinor:amount,currency:"USD",status});
  const rows=()=>{const db=new DatabaseSync(file);try{return Number(db.prepare("SELECT count(*) n FROM returns").get()?.n);}finally{db.close();}};
  return {file,store,guest,other,root,order,book,begin,reserve,observe,rows,cleanup:()=>rmSync(dir,{recursive:true,force:true})};
}

// These use actual merchant SQLite state and the exact controller functions
// imported by ReturnPanel. Receipt/refund values are typed boundary doubles,
// not actual engine captures, refund sends or entitlement observations.
test("UI controller: three explicit identical returns are distinct; duplicate click/replay is not a new intent",()=>{
  const f=fixture(),storage=memory();
  try{
    const amounts:number[]=[],ids:string[]=[];
    for(let n=0;n<3;n++){
      const book=f.book(); if(n)acknowledgeIntent(storage,f.order.id,book);
      const i=f.begin();persistIntent(storage,i);ids.push(i.id);
      assert.equal(reconcileIntent(f.order.id,book,readIntent(storage,f.order.id)).kind,"retry");
      const a=f.reserve(i);assert.equal(a.replayed,false);assert.equal(f.reserve(i).replayed,true);
      assert.equal(f.rows(),n+1);
      amounts.push(a.input.amountMinor!);f.observe(i,"succeeded",a.input.amountMinor!);
      const record=reconcileIntent(f.order.id,f.book(),readIntent(storage,f.order.id));assert.equal(record.kind,"recorded");
      assert.equal(f.book().remaining[0]?.quantity,2-n);
      console.log("explicit generation",n+1,"amount",a.input.amountMinor,"persisted rows",f.rows());
    }
    assert.equal(new Set(ids).size,3);assert.deepEqual(amounts,[1613,1612,1613]);assert.equal(amounts.reduce((a,b)=>a+b),4838);
    assert.equal(f.book().next,null);assert.throws(()=>f.begin());assert.equal(f.rows(),3);
  }finally{f.cleanup();}
});

test("UI controller: lost response before reservation and after commit, reload/new tab and process restore use exact intent",()=>{
  const f=fixture(),storage=memory();try{
    const i=f.begin();persistIntent(storage,i);
    assert.throws(()=>acknowledgeIntent(storage,f.order.id,f.book()),/unresolved/);
    assert.deepEqual(readIntent(storage,f.order.id),i);
    assert.equal(f.rows(),0);
    const restarted=new Store(f.file,scope),order=restarted.owned(f.guest.token,f.order.id)!;
    const before=reconcileIntent(order.id,restarted.returnBook(order),readIntent(storage,order.id));
    assert.equal(before.kind,"retry");assert(before.kind==="retry");
    const a=restarted.prepareCustomerReturn(order,before.intent.id,before.intent.items,before.intent.shippingMinor,before.intent.previousId);
    // Drop the response; open another Store and read the shared durable row.
    const reloaded=new Store(f.file,scope).returnBook(order);
    const known=reconcileIntent(order.id,reloaded,readIntent(storage,order.id));assert.equal(known.kind,"recorded");assert(known.kind==="recorded");
    assert.equal(known.row.state,"reserved");assert.equal(reloaded.next,null);
    assert.deepEqual(intentForRow(order.id,known.row),i);
    assert.equal(f.reserve(i).input.amountMinor,a.input.amountMinor);assert.equal(f.rows(),1);
    assert.equal(f.store.owned(f.other.token,order.id),null);
    assert.equal(f.store.owned(f.guest.token,order.id,Date.now()+31*60_000),null);
    assert.equal(readIntent(storage,"different-order"),null);
    assert.equal(reconcileIntent("different-order",reloaded,i).kind,"blocked");
  }finally{f.cleanup();}
});

test("two tabs share deterministic generation: same terms replay, different terms conflict and never replace held allocation",()=>{
  const f=fixture(),storage=memory();try{
    const a=f.begin(),b=f.begin({items:[{lineId:"field-notes",quantity:2}],shippingMinor:0});
    assert.equal(a.id,b.id);persistIntent(storage,a);
    assert.throws(()=>persistIntent(storage,b),/Another return/);
    const first=f.reserve(a);assert.equal(f.rows(),1);
    assert.throws(()=>f.reserve(b),/return_conflict/);
    assert.equal(f.reserve(a).replayed,true);
    assert.equal(reconcileIntent(f.order.id,f.book(),b).kind,"conflict");
    // A different tab may have saved competing terms during a cross-process
    // storage race. It must explicitly acknowledge the winning server record.
    storage.setItem(storageKey(f.order.id),JSON.stringify(b));
    assert.throws(()=>acknowledgeIntent(storage,f.order.id,f.book()),/unresolved/);
    acknowledgeIntent(storage,f.order.id,f.book(),true);assert.equal(readIntent(storage,f.order.id),null);
    f.observe(a,"succeeded",first.input.amountMinor!);
    assert.throws(()=>f.reserve({...a,id:"alternate-key"}),/return_stale/);
    assert.throws(()=>f.reserve({...a,previousId:"wrong"}),/return_conflict/);
    assert.equal(f.rows(),1);assert.equal(f.book().remaining[0]?.quantity,2);
  }finally{f.cleanup();}
});

test("definitive failure permits explicit same-selection new ID, but missing approval and pending/reversed do not",async()=>{
  const f=fixture(),storage=memory();try{
    const a=f.begin();persistIntent(storage,a);let calls=0;
    const noSend=async():Promise<RefundResult>=>{calls++;throw Error("unexpected dispatch");};
    const held=await requestReturn(f.store,f.order,a,async()=>false,noSend);
    assert.deepEqual(held,{replayed:false,awaitingApproval:true});assert.equal(calls,0);
    assert.equal(f.book().rows[0]?.state,"reserved");assert.equal(f.book().next,null);
    assert.equal((await requestReturn(f.store,f.order,a,async()=>false,noSend)).replayed,true);
    const amount=f.reserve(a).input.amountMinor!;
    f.observe(a,"failed",amount);
    assert.equal(f.book().remaining[0]?.quantity,3);assert(f.book().next);
    assert.equal((await requestReturn(f.store,f.order,a,async()=>true,noSend)).replayed,true);assert.equal(calls,0);
    acknowledgeIntent(storage,f.order.id,f.book());const b=f.begin();persistIntent(storage,b);
    assert.notEqual(a.id,b.id);
    const seen=await requestReturn(f.store,f.order,b,async()=>true,async input=>{calls++;return {id:"refund-"+b.id,paymentId:f.order.payment!,amountMinor:input.amountMinor!,currency:"USD",status:"pending"};});
    assert.equal(seen.replayed,false);assert.equal(calls,1);assert.equal(f.book().next,null);
    assert.equal(f.book().remaining[0]?.quantity,2);
    await requestReturn(f.store,f.order,b,async()=>true,noSend);assert.equal(calls,1);
    f.observe(b,"reversed",amount);assert.equal(f.book().next,null);assert.equal(f.book().remaining[0]?.quantity,2);
    assert.throws(()=>f.begin());assert.equal(f.rows(),2);
    assert.equal(f.observe(b,"failed",amount),"review");
    assert.equal(f.book().rows[1]?.state,"reversed");assert.equal(f.book().remaining[0]?.quantity,2);assert.equal(f.book().next,null);
  }finally{f.cleanup();}
});

test("SDK response loss retains immutable reservation; retry has identical public input, no new command",async()=>{
  const f=fixture();try{
    const a=f.begin(),inputs:RefundInput[]=[];
    await assert.rejects(requestReturn(f.store,f.order,a,async()=>true,async input=>{inputs.push(input);throw Error("lost reply");}),/lost reply/);
    assert.equal(f.rows(),1);assert.equal(f.book().rows[0]?.state,"reserved");assert.equal(f.book().next,null);
    const result=await requestReturn(new Store(f.file,scope),f.order,a,async()=>true,async input=>{inputs.push(input);return {id:"refund-"+a.id,paymentId:f.order.payment!,amountMinor:input.amountMinor!,currency:"USD",status:"succeeded"};});
    assert.equal(result.replayed,true);assert.deepEqual(inputs[0],inputs[1]);assert.equal(f.rows(),1);
    assert.equal(f.book().rows[0]?.state,"succeeded");
    await requestReturn(f.store,f.order,a,async()=>{throw Error("terminal replay must not approve");},async()=>{throw Error("terminal replay must not dispatch");});
    assert.equal(f.rows(),1);
  }finally{f.cleanup();}
});

test("approval wait rechecks recorded state and never sends after an independent terminal observation",async()=>{
  const f=fixture();try{
    const a=f.begin();let calls=0;
    await requestReturn(f.store,f.order,a,async input=>{f.observe(a,"succeeded",input.amountMinor!);return true;},
      async()=>{calls++;throw Error("must not dispatch");});
    assert.equal(calls,0);assert.equal(f.rows(),1);assert.equal(f.book().rows[0]?.state,"succeeded");
  }finally{f.cleanup();}
});

test("shipping availability, non-divisible residual, mismatched immutable payload, and final exhaustion",()=>{
  const f=fixture(true);try{
    assert.equal(f.book().shippingMinor,800);
    const physical=f.begin({items:[{lineId:"weekender",quantity:1}],shippingMinor:800});
    const p=f.reserve(physical);assert.equal(p.input.amountMinor,7950);
    assert.throws(()=>f.reserve({...physical,shippingMinor:0}),/return_conflict/);
    assert.equal(f.book().shippingMinor,0);
    f.observe(physical,"succeeded",7950);
    assert.throws(()=>f.begin({...one,shippingMinor:800}),/availability/);
    const next=f.begin({items:[{lineId:"field-notes",quantity:3}],shippingMinor:0});
    assert.throws(()=>f.reserve({...next,items:[{lineId:"field-notes",quantity:4}]}),/refund_cap/);
    assert.throws(()=>f.reserve({...next,shippingMinor:1}),/refund_cap/);
    const a=f.reserve(next);assert.equal(a.input.amountMinor,4838);
    f.observe(next,"succeeded",4838);assert.equal(f.book().next,null);
    assert.equal(f.rows(),2);assert.equal(f.book().rows.reduce((n,r)=>n+r.amount,0),f.order.quote.totalMinor);
  }finally{f.cleanup();}
});

test("contradictory terminal evidence suppresses new generation, retains prior facts and durable review",()=>{
  const f=fixture();try{
    const a=f.begin(),r=f.reserve(a);
    f.observe(a,"failed",r.input.amountMinor!);
    const next=f.begin();
    assert.equal(f.observe(a,"succeeded",r.input.amountMinor!),"review");
    assert.equal(f.book().review,true);assert.equal(f.book().next,null);
    assert.throws(()=>f.reserve(next),/return_review/);
    assert.throws(()=>f.reserve(a),/return_review/);
    assert.equal(f.rows(),1);assert.equal(f.store.counts().resolution,1);
  }finally{f.cleanup();}
});

test("browser storage failure or corrupt intent fails closed, without generating another server command",()=>{
  const f=fixture(),storage=memory();try{
    storage.setItem(storageKey(f.order.id),"{bad");
    assert.throws(()=>readIntent(storage,f.order.id));
    assert.throws(()=>persistIntent(storage,f.begin()));
    const quota={...memory(),setItem:()=>{throw Error("quota");}};
    assert.throws(()=>persistIntent(quota,f.begin()),/quota/);
    assert.equal(f.rows(),0);
  }finally{f.cleanup();}
});

test("independent process tabs race the same generation; losers safely replay or conflict",async()=>{
  const f=fixture();try{
    const a=f.begin(),b=f.begin({items:[{lineId:"field-notes",quantity:2}],shippingMinor:0});
    async function worker(intent:ReturnIntent){
      const p=spawn(process.execPath,["--experimental-strip-types",new URL("merchant-child.ts",import.meta.url).pathname,f.file,"customer-return",f.guest.token,f.order.id,String(Date.now()),JSON.stringify(intent)],{stdio:["pipe","pipe","pipe"]});
      let output="";p.stdout.on("data",d=>output+=d.toString());
      const closed=once(p,"close");
      await new Promise<void>((resolve,reject)=>{
        const ready=()=>{if(output.includes("ready\n")){p.stdout.off("data",ready);resolve();}};
        p.stdout.on("data",ready);p.once("exit",code=>reject(Error("early worker exit "+code)));ready();
      });
      return {start:()=>p.stdin.end("go\n"),done:async()=>{await closed;return output;}};
    }
    const x=await worker(a),y=await worker(b);x.start();y.start();
    const results=await Promise.all([x.done(),y.done()]);
    assert.equal(results.filter(r=>r.includes('"amount"')).length,1);
    assert.equal(f.rows(),1);
    const row=f.book().rows[0]!;
    const winner=row.items[0]?.quantity===1?a:b,loser=winner===a?b:a;
    assert.equal(f.reserve(winner).replayed,true);
    assert.throws(()=>f.reserve(loser),/return_conflict/);
    assert.equal(f.rows(),1);console.log("independent competing tabs: one durable row; exact replay and mismatched terms rejection");
  }finally{f.cleanup();}
});

test("reviewed legacy return survives without reset; a different owned order cannot inherit its command or browser intent",async()=>{
  const f=fixture(),storage=memory();try{
    const old=f.store.prepareReturn(f.order,"legacy-browser-uuid",one.items,0);
    const history=f.book();
    const row=history.rows[0]!;
    assert.equal(row.id,"legacy-browser-uuid");assert.equal(row.previousId,null);assert.equal(row.amount,1613);
    const legacy=intentForRow(f.order.id,row);
    persistIntent(storage,legacy);
    assert.equal(f.reserve(legacy).input.idempotencyKey,old.idempotencyKey);
    assert.equal(f.rows(),1);
    const dto:RefundResult={id:"legacy-refund",paymentId:f.order.payment!,amountMinor:1613,currency:"USD",status:"succeeded"};
    f.store.observeRefund(row.id,dto);
    const next=f.begin();
    assert.notEqual(next.id,row.id);assert.equal(next.previousId,row.id);
    const second=f.store.approve(f.guest.token,[{sku:"studio-atlas",quantity:1}],"hosted_page",Date.now(),"separate-root");
    f.store.recordReceipt({id:"receipt-second",projectId:scope.projectId,environment:"test",customerId:second.customer!,orderReference:second.id,orderRevision:second.revision,paymentId:"second-payment",amountMinor:second.quote.totalMinor,currency:"USD",issuedAt:new Date()});
    const other=f.store.owned(f.guest.token,second.id)!;
    const book=f.store.returnBook(other);assert(book.next);assert.equal(book.rows.length,0);
    assert.notEqual(book.next.id,next.id);
    assert.equal(readIntent(storage,other.id),null);
    await assert.rejects(requestReturn(f.store,other,legacy,async()=>{throw Error("must not approve");},async()=>{throw Error("must not send");}),/return_conflict/);
    assert.equal(f.rows(),1);
  }finally{f.cleanup();}
});
