import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { createPay } from "@rooqx-pay/core";
import { stripe } from "@rooqx-pay/core/stripe";
import { Pool } from "pg";

/** Installed test host. Deployed/test intentionally does not supply the local synthetic binding. */
export function makePay(cfg,{deployment="local",appOrigin=cfg.origin,includeSyntheticStart=true}={}) {
  const scope={projectId:cfg.projectId,environment:"test"},identity={customerId:cfg.customerId};
  const epoch={installationId:cfg.installationId,readinessNonce:cfg.readinessNonce};
  const account={provider:"stripe",accountId:cfg.accountId,merchantRef:cfg.merchantRef};
  const providerScope={provider:"stripe",merchantRef:cfg.merchantRef,environment:"test",apiVersion:"2025-03-31.basil"};
  const pool=new Pool({connectionString:cfg.runtimeUrl,max:2,connectionTimeoutMillis:2000,application_name:"rqxp043-http"});
  const host=new Pool({connectionString:cfg.merchantUrl,max:2,connectionTimeoutMillis:2000,application_name:"rqxp043-merchant"});
  const principal={actorId:"compat-merchant",...scope,identity};
  const sdk=createPay({...scope,deployment,database:pool,schema:cfg.schema,appOrigin,
    allowedDestinations:["/ok","/cancel"],providers:[account],routing:{fallback:"stripe"},privacy:epoch,
    security:{checkoutSigningKey:Buffer.from(cfg.checkoutKey,"hex"),tempDataEncryptionKey:Buffer.from(cfg.tempKey,"hex")},
    status:{rateKey:Buffer.from(cfg.statusKey,"hex"),clientIp:()=>"127.0.0.1"},
    authorize:async r=>{
      if(r.projectId!==scope.projectId||r.environment!=="test"||!isDeepStrictEqual(r.identity,identity))return null;
      if(["checkout.create","credits.grant"].includes(r.operation)){
        const key=r.operation==="checkout.create"?r.intent.order.reference:"credit:"+r.intent.idempotencyKey;
        const row=(await host.query("SELECT approval FROM compat_merchant.approvals WHERE reference=$1",[key])).rows[0];
        if(!row||!isDeepStrictEqual(row.approval,r.intent))return null;
      }else if(!["checkout.getSession","credits.getBalance","credits.getHistory"].includes(r.operation))return null;
      return principal;
    },
    webhooks:[{provider:"stripe",adapter:stripe({scope:providerScope,capabilities:[],credential:{scope:providerScope,readSecret:()=>"sk_test_compat_fixture"},webhookVersion:providerScope.apiVersion,readWebhookSecret:()=>cfg.signing,authorize:()=>undefined,webhookExpectation:()=>undefined}),admit:async()=>true}],
    ...(includeSyntheticStart?{checkoutStart:{kind:"synthetic-checkout-v1",...scope,...epoch,brand:"Compatibility synthetic",
      qualification:{account,credentialVersion:1,credentialSource:"environment",credentialEvidence:{binding:{...scope,...account},purpose:"api",version:1,source:"environment",status:"verified"},method:"card",region:"US",apiVersion:providerScope.apiVersion,currency:"USD",minMinor:"1",maxMinor:"10000",
        validUntil:cfg.validUntil,origins:["https://checkout.synthetic.test"],endpoints:[{method:"POST",path:"/v1/checkout/sessions"}]},
      withApproval:async(lookup,use)=>{
        const client=await host.connect();
        try {
          await client.query("BEGIN");
          const row=(await client.query("SELECT approval FROM compat_merchant.approvals WHERE reference=$1 FOR UPDATE",[lookup.orderReference])).rows[0];
          const a=row?.approval;
          if(!a||lookup.projectId!==scope.projectId||lookup.environment!=="test"||lookup.customerId!==cfg.customerId||lookup.orderRevision!==a.order.revision)await use(null);
          else await use({...lookup,actorId:principal.actorId,commandKey:a.commandKey,mode:a.mode,amountMinor:a.approvedAmountMinor,currency:a.approvedCurrency,terms:a.terms,reservationExpiresAt:null,account:a.approvedProvider,successUrl:a.successUrl,cancelUrl:a.cancelUrl,presentation:a.presentation});
          await client.query("COMMIT");
        }catch(e){await client.query("ROLLBACK");throw e;}finally{client.release();}
      },
      reserveNonce:async(fingerprint,nonce)=>(await host.query("INSERT INTO compat_merchant.nonces VALUES($1,$2) ON CONFLICT DO NOTHING",[fingerprint,Buffer.from(nonce).toString("hex")])).rowCount===1,
      isTempKeyActive:()=>true,
      send:async(r,signal)=>{
        const uri=new URL(cfg.syntheticProvider);if(uri.protocol!=="http:"||uri.hostname!=="127.0.0.1")throw Error("synthetic loopback only");
        const response=await fetch(uri,{method:"POST",body:JSON.stringify(r),headers:{"Content-Type":"application/json"},signal,redirect:"error"});
        if(!response.ok)throw Error("unconfirmed synthetic send");
        const value=await response.json();return {...value,expiresAt:new Date(value.expiresAt)};
      }
    }}:{})
  });
  return {sdk,pool,host,async close(){try{await sdk.close();await pool.query("SELECT 1");}finally{await Promise.all([pool.end(),host.end()]);}}};
}
export function fixturePosture(cfg) {
  return cfg.nextMode==="next-deployed"?{deployment:"deployed",appOrigin:cfg.origin,includeSyntheticStart:false}:{};
}
let installed,reportedAdmission=false,reportedRejection=false;
export function getPay(){
  if(!installed){
    const path=process.env.RQXP043_HOST_CONFIG;if(!path)throw Error("private test fixture required");
    const cfg=JSON.parse(readFileSync(path,"utf8"));
    // Inspect the actual runtime environment, not a compile-time substituted
    // process.env.NODE_ENV expression. Only emit a bounded safe marker.
    const posture=fixturePosture(cfg);
    if(!reportedAdmission){
      const marker=Object.getOwnPropertyDescriptor(process.env,"NODE_ENV")?.value;
      console.log(JSON.stringify({fixture:"next-runtime-admission",nodeRuntime:process.version,
        nodeEnv:["production","development","test"].includes(marker)?marker:marker===undefined?"unset":"other",
        deployment:posture.deployment??"local",environment:"test",syntheticCheckout:posture.includeSyntheticStart??true}));
      reportedAdmission=true;
    }
    try{
      if(cfg.nextMode==="next-deployed"){
        // Real Next production process: deployed posture itself is allowed,
        // but the same local-only synthetic start binding must remain denied.
        assert.throws(()=>makePay(cfg,{...posture,includeSyntheticStart:true}),{code:"VALIDATION_ERROR",outcome:"not_applied"});
        console.log(JSON.stringify({fixture:"next-deployed-synthetic-denial",code:"VALIDATION_ERROR",outcome:"not_applied"}));
      }
      installed=makePay(cfg,posture);
    }
    catch(e){
      if(!reportedRejection){
        console.log(JSON.stringify({fixture:"next-runtime-rejection",validationDenied:e?.code==="VALIDATION_ERROR",
          code:e?.code==="VALIDATION_ERROR"?"VALIDATION_ERROR":"OTHER",outcome:e?.outcome==="not_applied"?"not_applied":"OTHER"}));
        reportedRejection=true;
      }
      throw e;
    }
  }
  return installed.sdk;
}
