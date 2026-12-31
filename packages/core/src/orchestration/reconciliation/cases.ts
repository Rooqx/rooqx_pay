import {casePartition} from "./ownership";
import { caseHistoryLookupUnsupported } from "../../domain/payments/cases";
import { generateUuidV7 } from "../../infra/database/uuid";
import type { RepairScope, RepairTx } from "./leases";

/** Revisit assigned local money discrepancies without deciding liability or releasing holds.
 * The immutable deadline remains visible; only one overdue notification is emitted per case.
 * Provider disputes without a qualified automatic reader retain assigned operator follow-up.
 */
export async function followUpLocalCase(tx:RepairTx,scope:RepairScope,caseId:string,destination:string,providerRevisit=false):Promise<"review"|"revisit"|"later"|"stale"> {
  const row=await tx.db.selectFrom("adjustment_cases").selectAll().where("project_id","=",scope.projectId)
    .where("environment","=",scope.environment).where("id","=",caseId).where(casePartition("adjustment_cases",scope.checkoutOwner)).forUpdate().executeTakeFirst();
  if(!row || !["open","review"].includes(row.state) || row.resolution!==null) return "stale";
  // Do not overwrite an active Task 030 observation claim.
  const now=await tx.readClockTimestamp();
  if(row.lease_owner && row.lease_until && row.lease_until>now) return "later";
  const prior=await tx.db.selectFrom("audit_logs").select("id").where("project_id","=",scope.projectId)
    .where("environment","=",scope.environment).where("resource_ref","=",row.id).where("action","=","case.review.overdue").executeTakeFirst();
  if(!prior && row.deadline<=now) {
    const correlation=generateUuidV7();
    await tx.db.insertInto("audit_logs").values({id:generateUuidV7(),project_id:scope.projectId,environment:scope.environment,
      action:"case.review.overdue",actor_ref:row.assigned_to,resource_ref:row.id,command_ref:null,correlation_id:correlation,
      reason_code:"verification_required",outcome:"recorded"}).execute();
    await tx.db.insertInto("hook_deliveries").values({id:generateUuidV7(),project_id:scope.projectId,environment:scope.environment,
      event_key:"case-review-overdue:"+row.id,destination,delivery_key:generateUuidV7(),receipt_id:null,state:"pending",next_reconcile_at:now,
      envelope:JSON.stringify({version:1,kind:"onPaymentQuarantined",caseId:row.id,paymentId:row.payment_id,reason:"verification_required"})})
      .onConflict(c=>c.columns(["project_id","environment","event_key","destination"]).doNothing()).execute();
  }
  if(providerRevisit && ["dispute","chargeback","external_refund"].includes(row.kind)) return "revisit";
  // A local reminder is not a provider observation. Keep an explicit unsupported
  // lookup visible to account history until a qualified read can make progress.
  await tx.db.updateTable("adjustment_cases").set({next_reconcile_at:new Date(now.getTime()+24*3600000),
    last_error_code:row.last_error_code===caseHistoryLookupUnsupported?caseHistoryLookupUnsupported:"verification_required"})
    .where("id","=",row.id).execute();
  return "review";
}
