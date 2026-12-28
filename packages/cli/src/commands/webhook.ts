import { createServer } from "node:http";
import { randomBytes, createHmac } from "node:crypto";
import { stripe, STRIPE_API_VERSION, STRIPE_WEBHOOK_VERSION } from "@rooqx-pay/core/stripe";
import { paystack } from "@rooqx-pay/core/paystack";
import { flutterwave } from "@rooqx-pay/core/flutterwave";
import { fail } from "./shared";
import { fixtureAdmission } from "./fixture-admission";
import type { Provider, Result } from "./shared";

type Scenario = "signed"|"invalid"|"live"|"foreign"|"malformed"|"unknown";
type Fixture = {
  request(scenario:Scenario):{body:string;headers:Record<string,string>};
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
      request(scenario){
        const live=scenario==="live",valid=scenario!=="invalid";
        const now=Math.floor(Date.now()/1000);
        const body=scenario==="malformed"?"{":JSON.stringify({id:"evt_fixture",object:"event",created:now,livemode:live,account:scenario==="foreign"?"acct_foreign":scope.merchantRef,
          api_version:STRIPE_WEBHOOK_VERSION,type:scenario==="unknown"?"fixture.unknown":"payment_intent.succeeded",data:{object:{id:"pi_fixture",object:"payment_intent",created:now,livemode:live,metadata:{reference},currency:"usd",amount:100,amount_received:100,status:"succeeded",latest_charge:null}}});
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
      request(scenario){
        const live=scenario==="live",valid=scenario!=="invalid";
        const now=Math.floor(Date.now()/1000);
        const body=scenario==="malformed"?"{":JSON.stringify({event:scenario==="unknown"?"fixture.unknown":"charge.success",data:{domain:live?"live":"test",integration:scenario==="foreign"?43:42,id:123,reference}});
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
    request(scenario){
      const live=scenario==="live",valid=scenario!=="invalid";
      const body=scenario==="malformed"?"{":JSON.stringify({event:scenario==="unknown"?"fixture.unknown":"charge.completed",data:{id:123,account_id:scenario==="foreign"?43:42,tx_ref:reference,mode:live?"live":"test",status:"successful"}});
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
  const admit=fixtureAdmission();
  const server=createServer({requestTimeout:5000,headersTimeout:5000,keepAliveTimeout:1000},async(request,response)=>{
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
      const raw=Buffer.concat(chunks);
      response.statusCode=admit(raw,await synthetic.verify(raw,headers));
    }catch{response.statusCode=401;}
    response.end();
  });
  try{
    await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
    const address=server.address();
    if(!address||typeof address==="string"||address.address!=="127.0.0.1")return fail("FAILED","Synthetic loopback binding failed.");
    const probe=async({body,headers}:ReturnType<Fixture["request"]>)=>{
      const result=await fetch("http://127.0.0.1:"+address.port+"/fixture",{method:"POST",body,headers,redirect:"error",
        signal:AbortSignal.any([signal,AbortSignal.timeout(5000)])});
      return result.status;
    };
    // Negative controls must precede the one-shot admission. Otherwise its
    // capacity refusal could mask an incorrectly accepted provider input.
    const invalid=await probe(synthetic.request("invalid")),live=await probe(synthetic.request("live"));
    const foreign=await probe(synthetic.request("foreign")),malformed=await probe(synthetic.request("malformed")),
      unknown=await probe(synthetic.request("unknown"));
    const request=synthetic.request("signed");
    const signed=await probe(request),replay=await probe(request);
    if(signed!==204||invalid!==401||![live,foreign,malformed,unknown].every(status=>[400,401].includes(status))||replay!==409)
      return fail("FAILED","Synthetic intake controls did not pass.");
    return {message:"Synthetic loopback authentication, test-mode, malformed, cross-account and exact replay controls passed. No merchant endpoint or settlement tested.",
      data:{provider,signed,invalid,live,foreign,malformed,unknown,replay,replayScope:"ephemeral exact fixture body only",
        authentication:provider==="flutterwave"?"v3 static header, not body authentication":"signature",externalRequests:0,merchantEndpoint:"unavailable"}};

  }finally{
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
}
