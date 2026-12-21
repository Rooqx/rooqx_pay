import { resolveCustomer, bindProviderCustomer } from "../../../src/domain/customers";
import { committed } from "../../../src/orchestration/webhooks/inbox";
import { approveRevision, createOrder, openCheckout } from "../../../src/domain/checkout/orders";
import { claimCheckout } from "../../../src/domain/checkout/attempts";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createDatabaseClientFromConfig, type DatabaseClient } from "../../../src/infra/database/client";
import { parseConfig } from "../../../src/foundation/config";
import type { DatabaseSchema } from "../../../src/infra/database/schema";
import { generateUuidV7 as id } from "../../../src/infra/database/uuid";
import { startPostgres, type PostgresHarness } from "../postgres";
import { install, provision, roles, insert } from "../initial-schema-fixtures";
import { closeSuiteResources, trackPoolRemovals, type PoolRemovals } from "../pool-cleanup";

const schema = "rail_runtime_test";
let h: PostgresHarness;
let pool: Pool;
let db: DatabaseClient<DatabaseSchema>;
let removals: PoolRemovals;
let projectId: string;
beforeAll(async () => {
  h = await startPostgres();
  await provision(h);
  await install(h, schema);
  projectId = (await h.client.query<{ id: string }>(`select id from ${schema}.projects`)).rows[0]!.id;
  pool = new Pool({ connectionString: h.databaseUrl, max: 16, options: `-c role=${roles.runtime}` });
  removals = trackPoolRemovals(pool);
  db = createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({ environment: "test", deployment: "local", database: pool, schema }));
});
afterAll(() => closeSuiteResources({ label: "webhook", database: db, pool, removals, harness: h }));

import { slice2Runtime } from "../../../src/interfaces/http/webhooks/runtime";
import type { MerchantBinding } from "../../../src/infra/vault/eligibility";


import { createHmac } from "node:crypto";
import { stripe } from "../../../src/infra/providers/stripe";
import { paystack } from "../../../src/infra/providers/paystack";
import { API_VERSION as paystackVersion, endpoints as paystackEndpoints } from "../../../src/infra/providers/paystack/manifest";
import { flutterwave } from "../../../src/infra/providers/flutterwave";
import { runTransaction } from "../../../src/infra/database/transaction";
import type { Capability, ProviderAdapter, ProviderScope, RequestFor } from "../../../src/infra/providers/contract";
import type { StartResult } from "../../../src/domain/checkout/attempts";

test.each(["stripe","paystack","flutterwave"] as const)("T10/T16 %s actual adapter, signed early orphan and status/cron race",async provider=>{
  const environment="test" as const;
  const apiVersion=provider==="stripe"?"2025-03-31.basil":provider==="paystack"?paystackVersion:"v3";
  const binding:MerchantBinding={projectId,environment,provider,accountId:id(),merchantRef:provider==="stripe"?"acct_"+id().replaceAll("-",""):id()};
  const scope:ProviderScope={provider,environment,apiVersion,merchantRef:binding.merchantRef};
  const region=provider==="stripe"?"US":"NG",currency:"USD"|"NGN"=provider==="stripe"?"USD":"NGN";
  const customerId=provider==="stripe"?"cus_synthetic":provider==="paystack"?"CUS_synthetic":"7";
  const chargeId=provider==="stripe"?"ch_synthetic":"9007199254740993";
  const secret="whsec_synthetic-signing";
  const amount={kind:"canonical_money" as const,currency,amountMinor:10000n};
  const capability:Capability={operation:"verifyPayment",region,method:"card",currency,minMinor:1n,maxMinor:100000n,apiVersion,
    endpoints:provider==="stripe"?[{method:"GET",path:"/v1/payment_intents/:id"}]:provider==="paystack"?[paystackEndpoints.verifyPayment!]:[{method:"GET",path:"/v3/transactions/verify_by_reference"}]};
  await insert(h.client,schema,"merchant_provider_accounts",{id:binding.accountId,project_id:projectId,environment,provider,merchant_ref:binding.merchantRef,verified_at:new Date()});
  await insert(h.client,schema,"credential_versions",{id:id(),project_id:projectId,environment,account_id:binding.accountId,purpose:"api",version:1,source:"environment",activated_at:new Date()});
  const identity={externalId:id()};
  const customer=await committed(db,tx=>resolveCustomer(tx,binding,identity,{scope:binding,identity}));
  await committed(db,tx=>bindProviderCustomer(tx,customer,binding,customerId,{customer,binding,remoteId:customerId}));
  const orderId=await committed(db,tx=>createOrder(tx,customer,id()));
  const order={...customer,orderId};
  const revisionId=await committed(db,tx=>approveRevision(tx,order,{mode:"payment",amountMinor:amount.amountMinor,currency,terms:{features:["download"]}}));
  const sessionId=await committed(db,tx=>openCheckout(tx,order,revisionId,new Date(Date.now()+120000)));
  let dispatchReady!:(claim:Extract<StartResult,{kind:"dispatch"}>)=>void,allowCommit!:()=>void;
  const ready=new Promise<Extract<StartResult,{kind:"dispatch"}>>(r=>{dispatchReady=r;});
  const gate=new Promise<void>(r=>{allowCommit=r;});
  const creating=runTransaction(db,async tx=>{
    const claim=await claimCheckout(tx,{...order,sessionId,binding,credentialVersion:1});
    if(claim.kind!=="dispatch") throw new Error("Expected dispatch");
    dispatchReady(claim);await gate;return claim;
  });
  const d=await ready;
  const target={...order,sessionId,attemptId:d.claim.attemptId};
  const created=Math.floor(Date.now()/1000);
  const metadata={reference:d.reference,operation_id:d.claim.attemptId};
  let wrong=true,block=false,entered!:()=>void,release!:()=>void;
  const inRead=new Promise<void>(r=>{entered=r;});
  const readGate=new Promise<void>(r=>{release=r;});
  const body=()=>{
    if(provider==="stripe") {
      const remote=wrong?"cus_other":customerId;
      return {id:"pi_synthetic",object:"payment_intent",created,livemode:false,metadata,currency:"usd",amount:10000,amount_received:10000,
        status:"succeeded",customer:remote,latest_charge:{id:chargeId,object:"charge",created,livemode:false,metadata,currency:"usd",amount:10000,
        amount_captured:10000,paid:true,captured:true,status:"succeeded",payment_intent:"pi_synthetic",customer:remote}};
    }
    if(provider==="paystack") return {status:true,data:{id:chargeId,reference:d.reference,domain:environment,integration:"42",status:"success",
      currency,amount:10000,channel:"card",paid_at:new Date(created*1000).toISOString(),customer:{customer_code:wrong?"CUS_other":customerId}}};
    return {status:"success",data:{id:chargeId,tx_ref:d.reference,flw_ref:"FLW-synthetic",account_id:123,amount:100,currency,
      status:"successful",payment_type:"card",customer:{id:wrong?8:7,email:"buyer@example.invalid"}}};
  };
  const fetcher=vi.fn<typeof globalThis.fetch>(async()=>{if(block){entered();await readGate;}return Response.json(body());});
  vi.stubGlobal("fetch",fetcher);
  function adapter(deadline:number,signal:AbortSignal,request?:RequestFor<"verifyPayment">):ProviderAdapter {
    if(provider==="stripe") return stripe({scope,capabilities:[capability],credential:{scope,readSecret:()=>"sk_test_synthetic"},
      webhookVersion:apiVersion,readWebhookSecret:()=>secret,authorize:r=>({request:r,deadlineMs:deadline,signal,terms:{customerId}})});
    if(provider==="paystack") return paystack({scope,capabilities:[capability],resolveAccount:()=>({credential:{scope,readSecret:()=>"sk_test_synthetic"},
      integrationId:"42",verification:{method:"operator_attested_binding",evidenceRef:"synthetic",verifiedAtMs:Date.now()-1,credentialVersion:1},
      capabilities:[capability],startsEnabled:true}),operationContext:()=>({deadlineMs:deadline,signal,paymentCustomerCode:customerId}),
      consumeDispatch:async()=>({decision:"denied"}),resolveSigning:()=>({scope,integrationId:"42",policy:{mode:"current"},keys:[{id:"whk_synthetic",secret,enabled:true}]})});
    return flutterwave({credential:{scope,readSecret:()=>"FLWSECK_TEST-synthetic"},accountId:"123",capabilities:[capability],startsEnabled:true,
      bindings:request?[{request,customerEmail:"buyer@example.invalid",customerId}]:[],webhook:{version:"v3",readSecret:()=>secret},deadlineMs:()=>deadline,signal,testFetch:fetcher});
  }
  const noop={work:async()=>({processed:0,healed:0,skipped:0,error:null}),backlog:async()=>({remaining:0,oldestAt:null})};
  const effects=new Set<string>();
  const runtime=slice2Runtime(db,binding,{policy:{destination:"synthetic",assignee:"reviewer"},
    resolvePayment:async(terms,budget)=>{
      if(terms.target.attemptId!==target.attemptId) throw new Error("Fixture scope");
      expect(terms.remoteCustomerId).toBe(customerId);
      return {scope,region,method:"card",verifyPayment:r=>adapter(budget.deadline,budget.signal,r).verifyPayment(r)};
    },
    destinations:new Map([["synthetic",async delivery=>{effects.add(delivery.deliveryKey);}]]),paused:()=>false,
    otherMoney:noop,subscriptions:noop,cleanup:noop,readNonPayment:async()=>({kind:"review"})});
  const signal=new AbortController().signal;
  const sweep=()=>runtime.sweep({deadline:Date.now()+30000,requestMs:15000,reserveMs:1000});
  const receipts=()=>h.client.query(`select id from ${schema}.purchase_receipts where order_id=$1`,[orderId]);
  try {
    const raw=JSON.stringify(provider==="stripe"?{id:"evt_synthetic",object:"event",created,livemode:false,api_version:apiVersion,
      type:"payment_intent.succeeded",data:{object:body()}}:provider==="paystack"?{event:"charge.success",data:{id:chargeId,reference:d.reference,domain:environment,
        integration:"42",created_at:new Date(created*1000).toISOString()}}:{event:"charge.completed",data:{id:chargeId,tx_ref:d.reference,account_id:123,amount:100,currency,status:"successful"}});
    const mac=(algorithm:string)=>createHmac(algorithm,secret).update(created+"."+raw).digest("hex");
    const headers=provider==="stripe"?{"Stripe-Signature":`t=${created},v1=${mac("sha256")}`}:provider==="paystack"?
      {"Paystack-Signature":`t=${created},v1=whk_synthetic:${mac("sha512")}`}:{"verif-hash":secret};
    const hook=runtime.webhook({binding,adapter:adapter(Date.now()+10000,signal),admit:async()=>true});
    const delivery=()=>hook(new Request("http://localhost/webhook",{method:"POST",body:raw,headers:new Headers(headers as Record<string,string>)}));
    expect((await delivery()).status).toBe(200);
    expect((await delivery()).status).toBe(200);
    expect((await receipts()).rowCount).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
    allowCommit();expect((await creating).status).toBe("committed");
    if(provider==="stripe") await h.client.query(`update ${schema}.provider_transactions set remote_intent_id='pi_synthetic' where id=$1`,[target.attemptId]);
    // A correctly signed event plus a mismatched API customer still grants nothing.
    expect(await runtime.observe(target,Date.now()+10000,signal)).toBe("review");
    expect((await receipts()).rowCount).toBe(0);
    await h.client.query(`update ${schema}.job_leases set started_at=clock_timestamp()-interval '5 seconds' where project_id=$1`,[projectId]);
    wrong=false;block=true;
    const pull=runtime.observe(target,Date.now()+10000,signal);
    await Promise.race([inRead,new Promise<never>((_,reject)=>setTimeout(()=>reject(new Error("Actual HTTP read was not admitted")),3000))]);
    try {
      expect(await runtime.observe(target,Date.now()+10000,signal)).toBe("busy");
      await sweep();
      expect((await receipts()).rowCount).toBe(0);
    } finally {release();}
    expect(await pull).toBe("applied");
    await h.client.query(`update ${schema}.job_leases set started_at=clock_timestamp()-interval '5 seconds' where project_id=$1`,[projectId]);
    await sweep();
    expect((await receipts()).rowCount).toBe(1);
    const receipt=(await receipts()).rows[0]!.id;
    const outbox=await h.client.query(`select delivery_key from ${schema}.hook_deliveries where receipt_id=$1`,[receipt]);
    expect(outbox.rowCount).toBe(1);
    expect(effects.has(outbox.rows[0]!.delivery_key)).toBe(true);
  } finally {allowCommit();release();await creating;await runtime.close();vi.unstubAllGlobals();}
},30000);
