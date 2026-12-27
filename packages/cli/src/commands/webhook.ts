import { createServer } from "node:http";
import { randomBytes, createHmac } from "node:crypto";
import { stripe, STRIPE_API_VERSION, STRIPE_WEBHOOK_VERSION } from "@rooqx-pay/core/stripe";
import { paystack } from "@rooqx-pay/core/paystack";
import { flutterwave } from "@rooqx-pay/core/flutterwave";
import { fail } from "./shared";
import type { Provider, Result } from "./shared";

type Fixture = {
  request(live:boolean, valid:boolean):{body:string;headers:Record<string,string>};
  verify(raw:Uint8Array,headers:Headers):Promise<boolean>;
};
function fixture(provider:Provider):Fixture {
  const secret=(provider==="paystack"?"whsec_":"")+randomBytes(32).toString("hex");
  const noCredential=()=>{throw Error();};
  const reference="rqx-pay-"+"a".repeat(32);
  if(provider==="stripe"){
    const scope={provider,merchantRef:"acct_fixture",environment:"test",apiVersion:STRIPE_API_VERSION} as const;
    const adapter=stripe({scope,capabilities:[],credential:{scope,readSecret:noCredential},
      webhookVersion:STRIPE_WEBHOOK_VERSION,readWebhookSecret:()=>secret,authorize:()=>undefined});
    return {
      request(live,valid){
        const now=Math.floor(Date.now()/1000);
        const body=JSON.stringify({id:"evt_fixture",object:"event",created:now,livemode:live,account:scope.merchantRef,
          api_version:STRIPE_WEBHOOK_VERSION,type:"payment_intent.succeeded",data:{object:{id:"pi_fixture",object:"payment_intent",created:now,livemode:live,metadata:{reference},currency:"usd",amount:100,amount_received:100,status:"succeeded",latest_charge:null}}});
        const mac=createHmac("sha256",secret).update(now+"."+body).digest("hex");
        return {body,headers:{"stripe-signature":`t=${now},v1=${valid?mac:"0".repeat(64)}`}};
      },
      async verify(raw,headers){
        const result=await adapter.parseAndVerifyWebhook(raw,headers);
        return result.observations.length===1 && result.observations[0]?.outcome==="pending" && result.observations[0].environment==="test";
      }
    };
  }
  if(provider==="paystack"){
    // The frozen public adapter accepts this dated API version; no account resolution or send is enabled.
    const scope={provider,merchantRef:"fixture_integration",environment:"test",apiVersion:"2026-12-20"} as const;
    const adapter=paystack({scope,capabilities:[],resolveAccount:noCredential,operationContext:noCredential,
      consumeDispatch:async()=>({decision:"denied"}),resolveSigning:()=>({scope,integrationId:"42",policy:{mode:"current"},
        keys:[{id:"whk_fixture",enabled:true,secret}]})});
    return {
      request(live,valid){
        const now=Math.floor(Date.now()/1000);
        const body=JSON.stringify({event:"charge.success",data:{domain:live?"live":"test",integration:42,id:123,reference}});
        const mac=createHmac("sha512",secret).update(now+"."+body).digest("hex");
        return {body,headers:{"paystack-signature":`t=${now},v1=whk_fixture:${valid?mac:"0".repeat(128)}`}};
      },
      async verify(raw,headers){
        const result=await adapter.parseAndVerifyWebhook(raw,headers);
        return result.observations.length===1 && result.observations[0]?.outcome==="pending" && result.observations[0].environment==="test";
      }
    };
  }
  const scope={provider,merchantRef:"fixture_merchant",environment:"test",apiVersion:"v3"} as const;
  const adapter=flutterwave({credential:{scope,readSecret:noCredential},accountId:"42",capabilities:[],startsEnabled:false,bindings:[],
    webhook:{version:"v3",readSecret:()=>secret},deadlineMs:()=>Date.now()+1000});
  return {
    request(live,valid){
      const body=JSON.stringify({event:"charge.completed",data:{id:123,account_id:42,tx_ref:reference,mode:live?"live":"test",status:"successful"}});
      return {body,headers:{"verif-hash":valid?secret:"invalid"}};
    },
    async verify(raw,headers){
      const result=await adapter.parseAndVerifyWebhook(raw,headers);
      // Flutterwave v3 authenticates the endpoint header, never the body or payment.
      return result.observations.length===1 && result.observations[0]?.outcome==="pending" && result.observations[0].environment==="test";
    }
  };
}
/** Isolated synthetic signed/authorized intake probe using existing public parsers, never merchant data or provider requests. */
export async function webhookFixture(provider: Provider, signal: AbortSignal): Promise<Result> {
  const synthetic=fixture(provider);
  const server=createServer(async(request,response)=>{
    try {
      if(request.socket.remoteAddress!=="127.0.0.1"||request.method!=="POST"||request.url!=="/fixture"){
        response.statusCode=403;response.end();return;
      }
      const chunks:Buffer[]=[];let bytes=0;
      for await(const chunk of request){
        const data=Buffer.from(chunk);bytes+=data.length;
        if(bytes>4096){response.statusCode=413;response.end();return;}
        chunks.push(data);
      }
      const headers=new Headers();
      for(let i=0;i<request.rawHeaders.length;i+=2)headers.append(request.rawHeaders[i]!,request.rawHeaders[i+1]!);
      response.statusCode=await synthetic.verify(Buffer.concat(chunks),headers)?204:400;
    }catch{response.statusCode=401;}
    response.end();
  });
  try{
    await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
    const address=server.address();
    if(!address||typeof address==="string"||address.address!=="127.0.0.1")return fail("FAILED","Synthetic loopback binding failed.");
    const probe=async(live:boolean,valid:boolean)=>{
      const {body,headers}=synthetic.request(live,valid);
      const result=await fetch("http://127.0.0.1:"+address.port+"/fixture",{method:"POST",body,headers,redirect:"error",
        signal:AbortSignal.any([signal,AbortSignal.timeout(5000)])});
      return result.status;
    };
    const signed=await probe(false,true),invalid=await probe(false,false),live=await probe(true,true);
    if(signed!==204||invalid!==401||![400,401].includes(live))return fail("FAILED","Synthetic intake controls did not pass.");
    return {message:"Synthetic loopback authentication and test-mode controls passed. No merchant endpoint or settlement tested.",
      data:{provider,signed,invalid,live,authentication:provider==="flutterwave"?"v3 static header, not body authentication":"signature",externalRequests:0,merchantEndpoint:"unavailable"}};
  }finally{
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
}
