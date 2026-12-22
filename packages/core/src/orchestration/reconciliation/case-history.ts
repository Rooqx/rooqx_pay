import { importRecoveryCase, claimCase, deferCaseObservation, caseHistoryLookupUnsupported, type CaseEvidence } from "../../domain/payments/cases";
import type { MerchantBinding } from "../../infra/vault/eligibility";
import type { RepairDb } from "./leases";
import { currentCredential, type CaseHistoryReader } from "./coverage";
import { committed } from "../webhooks/inbox";
import { observeResource } from "./observation";
import { RooqxError } from "../../foundation/errors";

/** Explicit host qualification boundary: adapter must verify the selected credential,
 * merchant, provider/region/version and stable snapshot. No real provider is enabled. */
export interface QualifiedCaseHistoryReader {
  readPage(input:Parameters<CaseHistoryReader["readPage"]>[0]&{credentialVersion:number}):
    ReturnType<CaseHistoryReader["readPage"]>;
  readCase?(input:{binding:Readonly<MerchantBinding>;credentialVersion:number;providerId:string;
    captureId:string;kind:string;deadline:number;signal:AbortSignal}):
    Promise<{kind:"evidence";evidence:CaseEvidence}|{kind:"unsupported"}>;
}

export function createQualifiedCaseHistory(db:RepairDb,policy:{assignee:string;destination:string},source:QualifiedCaseHistoryReader):CaseHistoryReader {
  return {
    qualified:true,
    readPage:input=>{
      if(input.credentialVersion===undefined) throw new RooqxError("UNSUPPORTED_CAPABILITY");
      return source.readPage({...input,credentialVersion:input.credentialVersion});
    },
    importCase:(tx,scope,e)=>importRecoveryCase(tx,scope,{...e,assignedTo:policy.assignee,
      actorRef:policy.assignee,destination:policy.destination},"page",!!source.readCase),
    ...(source.readCase?{async revisitCase(c,caseId){
      const scope={projectId:c.projectId,environment:c.environment};
      const row=await committed(db,tx=>tx.db.selectFrom("adjustment_cases as a")
        .innerJoin("payments as p",j=>j.onRef("a.payment_id","=","p.id").onRef("a.project_id","=","p.project_id")
          .onRef("a.environment","=","p.environment").onRef("a.customer_id","=","p.customer_id").onRef("a.account_id","=","p.account_id"))
        .innerJoin("merchant_provider_accounts as m",j=>j.onRef("m.id","=","a.account_id")
          .onRef("m.project_id","=","a.project_id").onRef("m.environment","=","a.environment"))
        .select(["a.customer_id","a.payment_id","a.account_id","a.case_ref","a.kind","p.capture_id","m.provider","m.merchant_ref"])
        .where("a.project_id","=",scope.projectId).where("a.environment","=",scope.environment)
        .where("a.id","=",caseId).where("a.resolution","is",null).where("p.status","=","succeeded").executeTakeFirst());
      const idle={processed:0,healed:0,skipped:1,error:"unavailable" as const};
      if(!row?.capture_id || !row.case_ref) return idle;
      const target={...scope,customerId:row.customer_id,paymentId:row.payment_id};
      const binding:MerchantBinding={...scope,accountId:row.account_id,provider:row.provider,merchantRef:row.merchant_ref};
      const version=await committed(db,tx=>currentCredential(tx,binding));
      if(version===undefined) return idle;
      let admitted:Awaited<ReturnType<typeof claimCase>>|undefined;
      const disposition:{outcome:"applied"|"replayed"|"deferred"|"blocked"|"unavailable"|"review"}={outcome:"unavailable"};
      const result=await observeResource(db,scope,{accountId:binding.accountId,kind:"case",originalId:caseId},
        {deadline:c.deadline,reserveMs:1000,signal:c.signal,job:c.job},
        async budget=>{
          admitted=await c.commit(tx=>claimCase(tx,target,caseId,true));
          if(admitted.kind!=="observe" || admitted.case.resolution!==null) return {kind:"unavailable"};
          if(budget.signal.aborted || Date.now()>=budget.deadline) return {kind:"unavailable"};
          return {kind:"verified",value:structuredClone(await source.readCase!({binding,credentialVersion:version,providerId:row.case_ref!,
            captureId:row.capture_id!,kind:row.kind,deadline:budget.deadline,signal:budget.signal}))};
        },async(tx,observation)=>{
          if(admitted?.kind!=="observe" || !admitted.case.lease_owner) return;
          const claim=admitted.case,lease={owner:claim.lease_owner!,generation:claim.generation};
          if(await currentCredential(tx,binding)!==version) return;
          if(observation.kind==="verified" && observation.value.kind==="evidence"){
            const e=observation.value.evidence;
            if(!e || e.providerId!==row.case_ref || e.kind!==row.kind || e.captureId!==row.capture_id ||
              e.source!=="lookup" || e.reviewed || e.lease!==undefined) disposition.outcome="blocked";
            else disposition.outcome=await importRecoveryCase(tx,target,{...e,lease,assignedTo:claim.assigned_to,
              deadline:claim.deadline,actorRef:policy.assignee,destination:policy.destination},"claim");
          } else disposition.outcome=observation.kind==="review" || observation.kind==="verified"?"review":"unavailable";
          if(disposition.outcome!=="applied"){
            const delay=disposition.outcome==="review" || disposition.outcome==="blocked"?24*3600000:
              observation.kind==="rate_limited"?Math.max(60000,observation.retryAfterMs):60000;
            // Record explicit unsupported lookup separately from generic review or
            // transport errors. Only the current fenced claim may save this reason.
            const unsupported=observation.kind==="verified" && observation.value.kind==="unsupported" || observation.kind==="review";
            const released=await deferCaseObservation(tx,target,caseId,lease,
              unsupported?caseHistoryLookupUnsupported:disposition.outcome==="replayed" ||
                (disposition.outcome==="unavailable" && claim.last_error_code===caseHistoryLookupUnsupported)?null:
                disposition.outcome==="blocked"||disposition.outcome==="review"?"verification_required":"unavailable",delay);
            if(!released) disposition.outcome="deferred";
          }
          if(await currentCredential(tx,binding)!==version) throw new RooqxError("VALIDATION_ERROR");
        });
      if(result!=="applied") return idle;
      const accepted=["applied","replayed"].includes(disposition.outcome);
      return {processed:accepted?1:0,healed:accepted?1:0,skipped:accepted?0:1,
        error:accepted?null:disposition.outcome==="blocked"||disposition.outcome==="review"?"review":"unavailable"};
    }}:{})
  };
}
