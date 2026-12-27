import { z } from "zod";
import type { AdminCredentialEvidence,AdminCredentialQuery } from "../../types";
import { resolveCredential } from "../../infra/vault/credentials";
import { historicalPaymentBinding } from "../../domain/customers";
import { parse,uuid,provider,opaque } from "../sdk/validation";
import { inputs,type Principal } from "./policy";
import { columns,adminAudit,type AdminTx,type AdminScope } from "./sessions";
import { AdminDenied } from "./commands";
import { claimCommand,completeLocalCommand,releaseCommand } from "../../orchestration/idempotency/commands";

export type CredentialInput=z.infer<typeof inputs.validateCredential>;
const evidenceSchema=z.array(z.strictObject({projectId:uuid,environment:z.enum(["test","live"]),accountId:uuid,provider,
  merchantRef:opaque,purpose:z.enum(["api","signing"]),version:z.number().int().positive().max(2147483647),
  source:z.enum(["environment","vault"]),status:z.enum(["verified","revoked","unknown"])})).max(100);
export async function credentialQuery(t:AdminTx,s:AdminScope,v:CredentialInput):Promise<AdminCredentialQuery>{
  let binding;
  if(v.customerId&&v.paymentId){
    binding=await historicalPaymentBinding(t,{...s,customerId:v.customerId},v.paymentId);
    if(binding.accountId!==v.accountId)throw new AdminDenied();
  }else{
    const account=await t.db.selectFrom("merchant_provider_accounts").select(["provider","merchant_ref","id"])
      .where(eb=>eb.and(columns(s))).where("id","=",v.accountId).executeTakeFirst();
    if(!account)throw new AdminDenied();
    binding={...s,accountId:account.id,provider:account.provider,merchantRef:account.merchant_ref};
  }
  return {...binding,purpose:v.purpose,...(v.version===undefined?{}:{version:v.version})};
}
/** The SDK accepts only a server-owned independent evidence reader. No
 * browser proof, key prefix, current routing choice or raw credential can
 * manufacture eligibility for a historical payment. */
export async function validateCredential(t:AdminTx,s:AdminScope,p:Principal,v:CredentialInput,
  expected:AdminCredentialQuery,raw:readonly AdminCredentialEvidence[]){
  const query=await credentialQuery(t,s,v);
  if(JSON.stringify(query)!==JSON.stringify(expected))throw new AdminDenied();
  const proofs=parse(evidenceSchema,raw).map(e=>({binding:{projectId:e.projectId,environment:e.environment,accountId:e.accountId,
    provider:e.provider,merchantRef:e.merchantRef},purpose:e.purpose,version:e.version,source:e.source,status:e.status}));
  const cmd={...s,ownerScope:"administration",operationKind:"admin.validateCredential"};
  const c=await claimCommand(t,{...cmd,keys:{explicit:v.commandId},intent:{terms:v}},
    {authorize:async()=>({scope:cmd,actorRef:p.actor!}),validateReplay:async(_t,_s,r)=>r.resourceId===query.accountId?"available":"missing"});
  if(c.kind==="blocked")return {blocked:c.error.code};
  if(c.kind==="recover")return {blocked:"OUTCOME_UNKNOWN"};
  let candidate;
  try{candidate=await resolveCredential(t,query,query.purpose,proofs,query.version);}
  catch{
    if(c.kind==="execute")await releaseCommand(t,c.lease);
    await adminAudit(t,s,"admin.validateCredential",p.actor!,query.accountId,v.commandId,v.reason,"denied");
    return {blocked:"UNSUPPORTED_CAPABILITY"};
  }
  if(c.kind==="execute")await completeLocalCommand(t,c.lease,async()=>query.accountId);
  await adminAudit(t,s,"admin.validateCredential",p.actor!,query.accountId,v.commandId,v.reason,"verified");
  return {accountId:query.accountId,purpose:query.purpose,version:candidate.version,source:candidate.source,hint:"••••",status:"eligible"};
}
