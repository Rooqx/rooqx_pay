import { generateUuidV7 as id } from "../../src/infra/database/uuid";
import { runTransaction } from "../../src/infra/database/transaction";
import { createOrder, approveRevision, openCheckout } from "../../src/domain/checkout/orders";
import { claimCheckout } from "../../src/domain/checkout/attempts";
import { settleObservation, type VerifiedObservation } from "../../src/domain/settlement";
import type { RepairDb, RepairScope, RepairTx } from "../../src/orchestration/reconciliation/leases";
import type { Observation } from "../../src/orchestration/reconciliation/observation";
import { insert } from "./initial-schema-fixtures";
import type { PostgresHarness } from "./postgres";

export async function committed<T>(db:RepairDb,work:(tx:RepairTx)=>Promise<T>):Promise<T>{
  const result=await runTransaction(db,work);
  if(result.status!=="committed")throw result.error;
  return result.value;
}

/** Real local checkout and settlement with deterministic synthetic verified lookup evidence. */
export async function capacityPurchase(h:PostgresHarness,schema:string,db:RepairDb,scope:RepairScope,customerId:string){
  const binding={...scope,accountId:id(),merchantRef:id(),provider:"stripe" as const};
  await insert(h.client,schema,"merchant_provider_accounts",{id:binding.accountId,project_id:scope.projectId,environment:scope.environment,
    provider:binding.provider,merchant_ref:binding.merchantRef,verified_at:new Date()});
  await insert(h.client,schema,"credential_versions",{id:id(),project_id:scope.projectId,environment:scope.environment,
    account_id:binding.accountId,purpose:"api",version:1,source:"environment",activated_at:new Date()});
  const customer={...scope,customerId};
  const order={...customer,orderId:await committed(db,tx=>createOrder(tx,customer,id()))};
  const revisionId=await committed(db,tx=>approveRevision(tx,order,{mode:"payment",amountMinor:100n,currency:"USD",terms:{features:["download"]}}));
  const sessionId=await committed(db,tx=>openCheckout(tx,order,revisionId,new Date(Date.now()+3600000)));
  const dispatch=await committed(db,tx=>claimCheckout(tx,{...order,sessionId,binding,credentialVersion:1}));
  if(dispatch.kind!=="dispatch")throw Error("Expected synthetic dispatch");
  const fact:VerifiedObservation={kind:"capture",captureId:id(),capturedAt:new Date(),binding,customerId,remoteCustomerId:null,
    reference:dispatch.reference,revisionId,mode:"payment",amountMinor:100n,currency:"USD",factKey:id(),source:"reconciliation",
    correlationId:id(),generation:dispatch.claim.generation};
  const apply=async(tx:RepairTx,result:Observation<VerifiedObservation>)=>{
    if(result.kind==="verified"){
      const settled=await settleObservation(tx,dispatch.claim,result.value,{destination:"synthetic",assignee:"review"});
      if(settled.disposition!=="fulfilled")throw Error("Expected fulfilled purchase");
    }
  };
  return {order,dispatch,fact,apply,identity:{accountId:binding.accountId,kind:"payment",originalId:dispatch.claim.attemptId}};
}
