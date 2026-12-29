// Test-only stdio fixture, never imported by the app or served by an HTTP route.
// Uses the actual merchant Store and requestReturn; positive DTOs below are
// merchant-boundary doubles, not independently verified engine payments.
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Store,catalog } from "../app/store/store.ts";
import { requestReturn } from "../app/store/return-request.ts";
import type { RefundResult } from "@rooqx-pay/core/types";
import type { ReturnIntent } from "../app/store/return-intent.ts";
const origin=process.env.RQXP042_ORIGIN;
if(!origin||!/^http:\/\/127\.0\.0\.1:3042[0-9]$/.test(origin))throw Error("local fixture only");
const dir=mkdtempSync(join(tmpdir(),"rqxp042_return_browser_"));
const store=new Store(join(dir,"merchant.sqlite"),{projectId:"test-project",account:{provider:"stripe",accountId:"synthetic-account",merchantRef:"synthetic"},origin});
const guest=store.createGuest(Date.now(),"018f1111-1111-7111-8111-111111111111");
const root=store.approve(guest.token,[{sku:"field-notes",quantity:3}],"hosted_page");
store.recordReceipt({id:"fixture-receipt",projectId:"test-project",environment:"test",customerId:root.customer!,orderReference:root.id,
  orderRevision:root.revision,paymentId:"fixture-payment",amountMinor:root.quote.totalMinor,currency:"USD",issuedAt:new Date()});
const owned=()=>store.owned(guest.token,root.id)!;
const project=()=>{
  const o=owned();return {id:o.id,revision:o.revision,expires:o.expires,state:o.state,presentation:o.presentation,quote:o.quote,receipt:o.receipt,ready:true,delivery:null,returnBook:store.returnBook(o)};
};
const data=()=>({catalog,inventory:store.inventory(),orders:[project()],guest:true,enabled:true,presentations:["hosted_page","redirect","custom"],features:[],access:"unavailable"});
const dto=(id:string,amount:number,status:RefundResult["status"]):RefundResult=>({id:"fixture-refund-"+id,paymentId:owned().payment!,amountMinor:amount,currency:"USD",status});
const commands = createInterface({input:process.stdin});
try{
  for await(const line of commands){
    try{
      const m=JSON.parse(line) as {kind:string;intent?:ReturnIntent;status?:RefundResult["status"];drop?:boolean;approve?:boolean;id?:string};
      let response:unknown;
      if(m.kind==="get")response={status:200,data:data()};
      else if(m.kind==="counts")response={status:200,data:{rows:store.counts().returns,book:project().returnBook}};
      else if(m.kind==="return"&&m.intent){
        const i=m.intent;
        const result=await requestReturn(store,owned(),i,async()=>m.approve!==false,
          async input=>dto(i.id,input.amountMinor!,m.status??"pending"));
        response={status:result.awaitingApproval?202:200,drop:!!m.drop,data:{order:project(),...result}};
      }else if(m.kind==="observe"&&m.id&&m.status){
        const row=project().returnBook.rows.find(r=>r.id===m.id);
        if(!row)throw Error("unknown fixture row");
        store.observeRefund(row.id,dto(row.id,row.amount,m.status));
        response={status:200,data:{order:project()}};
      }else throw Error("unsupported fixture action");
      console.log(JSON.stringify(response));
    }catch(e){console.log(JSON.stringify({status:409,data:{error:e instanceof Error?e.message:"fixture unavailable"}}));}
  }
}finally{rmSync(dir,{recursive:true,force:true});}
