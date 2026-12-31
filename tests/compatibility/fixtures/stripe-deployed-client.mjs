import { createPay } from "@rooqx-pay/core";
import { Pool } from "pg";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
let pay,merchant;
export function getPay(){
  if(pay)return pay;
  const c=JSON.parse(readFileSync(process.env.RQXP043_INSTALLED_CONFIG,"utf8"));
  const scope={projectId:c.projectId,environment:"test"},privacy={installationId:c.installationId,readinessNonce:c.readinessNonce},account={provider:"stripe",accountId:c.accountId,merchantRef:c.merchantRef};
  merchant=new Pool({connectionString:c.merchantUrl,max:1});
  pay=createPay({...scope,privacy,deployment:"deployed",database:c.runtimeUrl,schema:c.schema,appOrigin:c.origin,allowedDestinations:["/ok","/cancel"],
    providers:[account],routing:{fallback:"stripe"},installedCheckout:{kind:"installed-stripe-checkout-v1",...scope,...privacy},cron:{enabled:true},
    authorize:async r=>{
      const identity={customerId:c.customerId};
      if(r.projectId!==scope.projectId||r.environment!=="test"||!isDeepStrictEqual(r.identity,identity))return null;
      if(r.operation==="checkout.create"){
        const row=(await merchant.query("SELECT approval FROM compat_merchant.approvals WHERE reference=$1",[r.intent.order.reference])).rows[0];
        if(!row||!isDeepStrictEqual(row.approval,r.intent))return null;
      }else if(r.operation!=="checkout.getSession")return null;
      return {actorId:"compat-merchant",...scope,identity};
    }
  });
  console.log(JSON.stringify({fixture:"installed-runtime",runtime:process.version,nodeEnv:process.env.NODE_ENV??"unset",uid:process.getuid()}));
  return pay;
}
export async function closePay(){try{await pay?.close();}finally{await merchant?.end();pay=undefined;merchant=undefined;}}
if(process.argv[2]==="prepare"){
  const input=JSON.parse(readFileSync(process.argv[3],"utf8"));
  try{const result=await getPay().checkout.create(input);process.stdout.write(JSON.stringify({fixture:"prepared",result})+"\n");}finally{await closePay();}
}
if(process.argv[2]==="custom"){
  try{const result=await getPay().checkout.presentation(readFileSync(process.argv[3],"utf8"));process.stdout.write(JSON.stringify({fixture:"custom",result})+"\n");}finally{await closePay();}
}
if(process.argv[2]==="read"){
  try{const result=await getPay().checkout.getSession(JSON.parse(readFileSync(process.argv[3],"utf8")));process.stdout.write(JSON.stringify({fixture:"read",result})+"\n");}finally{await closePay();}
}
