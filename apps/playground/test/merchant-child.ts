import { Store } from "../app/store/store.ts";
import { SyntheticCarrier,deliver } from "../app/store/carrier.ts";
import type { Receipt } from "@rooqx-pay/core/types";
import { createInterface } from "node:readline";
const [file,method,...args]=process.argv.slice(2);
if(!file||!method)process.exit(2);
const scope={projectId:"test-project",account:{provider:"stripe" as const,accountId:"test-account",merchantRef:"synthetic"},origin:"http://127.0.0.1:30420"};
const store=new Store(file,scope);
console.log("ready");
const input=createInterface({input:process.stdin});
for await(const line of input){
  if(line!=="go")continue;
  try{
    if(method==="approve"){const o=store.approve(args[0]!,[{sku:"weekender",quantity:1}],"hosted_page",Number(args[1]),args[2]);console.log(JSON.stringify({order:o.id}));}
    if(method==="receipt"){
      const receipt=JSON.parse(args[0]!) as Receipt;
      receipt.issuedAt=new Date(receipt.issuedAt);
      store.recordReceipt(receipt,Number(args[1]),args[2]==="before"?()=>process.exit(91):undefined);
      process.exit(92);
    }
    if(method==="carrier"){deliver(store,new SyntheticCarrier(args[0]!),args[1]!,()=>process.exit(93));}
    if(method==="customer-return"){
      const o=store.owned(args[0]!,args[1]!,Number(args[2]))!;
      const intent=JSON.parse(args[3]!) as import("../app/store/return-intent.ts").ReturnIntent;
      const ret=store.prepareCustomerReturn(o,intent.id,intent.items,intent.shippingMinor,intent.previousId);
      console.log(JSON.stringify({amount:ret.input.amountMinor,replayed:ret.replayed}));
    }
    if(method==="return"){
      const o=store.owned(args[0]!,args[1]!,Number(args[2]))!;
      const ret=store.prepareReturn(o,args[3]!,[{lineId:"field-notes",quantity:1}]);console.log(JSON.stringify({amount:ret.amountMinor}));
    }
  }catch(e){console.log(JSON.stringify({error:e instanceof Error?e.message:"unknown"}));}
  break;
}
