/** Case effects share the caller's payment locks and transaction; this module never sends funds. */
import { createHash } from "node:crypto";
import { sql, type Selectable } from "kysely";
import type { AdjustmentCasesTable, PaymentsTable } from "../../infra/database/schema";
import { generateUuidV7 } from "../../infra/database/uuid";
import { encodePgInt8 } from "../../infra/database/codecs";
import { generateReference } from "../../foundation/reference";
import type { CheckoutTx } from "../checkout/orders";
import { scopeColumns } from "../checkout/orders";
import type { CaseScope, NormalizedCaseEvidence } from "../payments/case-input";
import { adjustmentCapacity, lossIncrement, type CaseState } from "../payments/case-policy";
import { decrease, post, decisionTime } from "../credits/ledger";
import { importRefundEvidence } from "../refunds";
import { purchaseAssessmentNeedsReview } from "../credits/purchase";
import { appendFact } from "../payments/records";
import { reservationFactKey } from "../refunds/facts";
import { readAdjustmentBaseline } from "../payments/adjustment-baseline";

type Payment=Selectable<PaymentsTable>;
type Case=Selectable<AdjustmentCasesTable>;
const reserved=new Set(["pending","sending","processing","uncertain","needs_attention"]);

/** Applies a verified case disposition once. Uncertain baselines retain an unresolved case.
 * Caller authorizes the import, validates its evidence and holds customer, payment,
 * all refund rows and adjustment rows in canonical order.
 */
export async function applyCaseAdjustment(tx:CheckoutTx,s:CaseScope,p:Payment,c:Case,e:NormalizedCaseEvidence,
  state:CaseState,eventId:string,now:Date,allowCash:boolean):Promise<{review:boolean}> {
  let refunds=await tx.db.selectFrom("refunds").selectAll().where("project_id","=",s.projectId)
    .where("environment","=",s.environment).where("customer_id","=",s.customerId).where("payment_id","=",p.id).orderBy("id").execute();
  let review=state==="review";
  if((e.kind==="dispute" || e.kind==="chargeback") && e.state==="lost" && allowCash) {
    const key=JSON.stringify(["case-loss-confirmed",c.id]);
    const prior=await tx.db.selectFrom("payment_events").select("id").where("project_id","=",s.projectId)
      .where("environment","=",s.environment).where("payment_id","=",p.id).where("fact_key","=",key).executeTakeFirst();
    // Preserve verified liability even when workflow review prevents applying the adjustment.
    // A pre-existing review does not make a first authoritative loss disappear.
    if(!prior) await appendFact(tx,p,{key,kind:"case_loss_confirmed",source:"settlement",at:now,correlationId:eventId,
      caseId:c.id,facts:{amountMinor:e.amountMinor.toString(),revision:e.revision}});
  }
  const baseline=await readAdjustmentBaseline(tx,s),losses=baseline.principal;
  review ||= baseline.uncertain || baseline.correctionPending;
  // Unsafe assessments cannot authorize another debit, regardless of other open holds.
  // The verified liability above must still commit with assigned review and its timeline.
  if(await purchaseAssessmentNeedsReview(tx,s,p.id)) review=true;

  // An unrelated review cannot hide newly verified cash. Conflicting content cannot authorize
  // effects, while valid terminal facts still pass through the refund owner's finality checks.
  if(e.kind==="external_refund" && allowCash && e.state!=="review") {
    // Terminal normalization is explicit: won means verified reversal; lost means confirmed refund.
    // Open observations do not manufacture either a reservation or a confirmed refund.
    if(e.state==="open") return {review:e.amountMinor>BigInt(p.amount_minor) || review};
    const byRemote=await tx.db.selectFrom("refunds").selectAll().where("project_id","=",s.projectId)
      .where("environment","=",s.environment).where("account_id","=",p.account_id).where("remote_id","=",e.providerId).executeTakeFirst();
    const byLocal=e.localRefundId?refunds.find(r=>r.id===e.localRefundId):undefined;
    const byReference=e.refundReference?refunds.find(r=>r.provider_ref===e.refundReference):undefined;
    if(e.localRefundId && !byLocal || e.refundReference && !byReference) return {review:true};
    const local=byRemote??byLocal??byReference;
    if(byRemote && (byLocal && byLocal.id!==byRemote.id || byReference && byReference.id!==byRemote.id) ||
      byLocal && byReference && byLocal.id!==byReference.id) return {review:true};
    if(local && (local.payment_id!==p.id || local.customer_id!==s.customerId || local.currency!==e.currency ||
      local.amount_minor!==e.amountMinor.toString() || local.remote_id!==null && local.remote_id!==e.providerId)) return {review:true};
    // Equal amount and timestamps are not correlation. An unbound local reservation requires an
    // original reference or an explicit reviewed operator disposition before importing a new ID.
    if(!local && refunds.some(r=>r.remote_id===null && reserved.has(r.status)) && !e.reviewed) return {review:true};
    if(e.state==="won" && (!local || !["succeeded","reversed"].includes(local.status) || local.remote_id!==e.providerId) ||
      e.state==="lost" && local && ["failed","reversed"].includes(local.status)) return {review:true};
    const status=e.state==="lost"?"succeeded":"reversed";
    const revision=await tx.db.selectFrom("order_revisions").select(["mode","terms"]).where("project_id","=",s.projectId)
      .where("environment","=",s.environment).where("customer_id","=",s.customerId).where("id","=",p.revision_id).executeTakeFirstOrThrow();
    const terms=revision.terms as {reverseUnits?:boolean};
    const reverseUnits=revision.mode==="credits"?(terms.reverseUnits??true):false;
    if(typeof reverseUnits!=="boolean") return {review:true};
    // A new outside refund has no dispatch window: insertion and verified confirmation commit
    // together through the normal refund owner. Existing rows keep their original credit policy.
    const refund=local??await tx.db.insertInto("refunds").values({id:generateUuidV7(),...scopeColumns(s),payment_id:p.id,account_id:p.account_id,
      amount_minor:encodePgInt8(e.amountMinor),currency:e.currency,business_key:JSON.stringify(["external",e.providerId]),
      provider_ref:generateReference("refund"),remote_id:e.providerId,status:"pending",reverse_units:reverseUnits,allocation:null,
      next_reconcile_at:null}).returningAll().executeTakeFirstOrThrow();
    if(!local) await tx.db.insertInto("payment_events").values({id:generateUuidV7(),...scopeColumns(s),payment_id:p.id,account_id:p.account_id,
      refund_id:refund.id,case_id:c.id,fact_key:reservationFactKey(refund.id),kind:"refund_reserved",source:"case-import",
      correlation_id:eventId,observed_at:now,facts:JSON.stringify({destination:e.destination,external:true,reverseUnits:refund.reverse_units})}).execute();
    const result=await importRefundEvidence(tx,s,refund.id,{factKey:"case-import:"+createHash("sha256").update(JSON.stringify([c.id,e.revision])).digest("hex"),
      accountId:e.accountId,captureId:e.captureId,reference:refund.provider_ref,amountMinor:e.amountMinor,currency:e.currency,
      remoteId:e.providerId,actorRef:e.actorRef,outcome:status});
    review ||= result==="review" || status==="reversed";
    refunds=await tx.db.selectFrom("refunds").selectAll().where("project_id","=",s.projectId).where("environment","=",s.environment)
      .where("customer_id","=",s.customerId).where("payment_id","=",p.id).orderBy("id").execute();
  }

  const confirmed=refunds.filter(r=>r.status==="succeeded").reduce((n,r)=>n+BigInt(r.amount_minor),0n);
  const reservations=refunds.filter(r=>reserved.has(r.status)).reduce((n,r)=>n+BigInt(r.amount_minor),0n);

  const capacity=adjustmentCapacity(BigInt(p.amount_minor),confirmed,reservations,losses);
  review ||= capacity.inconsistent || e.amountMinor>BigInt(p.amount_minor);
  const full=confirmed>=BigInt(p.amount_minor);
  await tx.db.updateTable("payments").set({refund_status:full?"full":confirmed>0n?"partial":reservations>0n?"pending":"none"})
    .where("id","=",p.id).execute();

  if((e.kind==="dispute" || e.kind==="chargeback") && state==="lost" && !review) {
    const lot=await tx.db.selectFrom("credit_buckets").selectAll().where("project_id","=",s.projectId)
      .where("environment","=",s.environment).where("customer_id","=",s.customerId).where("payment_id","=",p.id)
      .orderBy("id").forUpdate().executeTakeFirst();
    if(lot) {
      if(reservations>0n) return {review:true};
      const assessments=await tx.db.selectFrom("refund_assessments").selectAll().where("project_id","=",s.projectId)
        .where("environment","=",s.environment).where("customer_id","=",s.customerId).where("payment_id","=",p.id).execute();
      const assessed=assessments.reduce((n,a)=>n+BigInt(a.target_increment),baseline.assessed);
      const reversed=refunds.filter(r=>r.status==="succeeded" && r.reverse_units).reduce((n,r)=>n+BigInt(r.amount_minor),0n)+losses;
      // Reversal and deferred refund baselines cannot be silently consumed by a loss assessment.
      if(refunds.some(r=>r.status==="reversed" || r.status==="succeeded" && !assessments.some(a=>a.refund_id===r.id)) ||
        BigInt(lot.original_units)*reversed/BigInt(p.amount_minor)<assessed) return {review:true};
      // The lot lock may cross expiry; eligibility and postings use one exact post-lock instant.
      const instant=await decisionTime(tx);
      const increment=lossIncrement(BigInt(lot.original_units),BigInt(p.amount_minor),reversed,assessed);
      const expired=(await tx.db.selectFrom("credit_buckets").select(sql<boolean>`coalesce(expires_at <= ${instant}::timestamptz,false)`.as("expired"))
        .where("id","=",lot.id).executeTakeFirstOrThrow()).expired;
      const earlierExpired=assessments.reduce((n,a)=>n+BigInt(a.expired),baseline.expired);
      const remaining=BigInt(lot.remaining_units),expiryCapacity=remaining>earlierExpired?remaining-earlierExpired:0n;
      const removed=expired?0n:increment<remaining?increment:remaining;
      const expiredUnits=expired?(increment<expiryCapacity?increment:expiryCapacity):0n;
      const command={...s,groupId:eventId,reason:"case-loss"};
      if(removed>0n) {
        await decrease(tx,s,lot,removed);
        await post(tx,command,instant,"clawback",[{bucketId:lot.id,delta:-removed}]);
      }
      await appendFact(tx,p,{key:JSON.stringify(["case-loss",c.id,e.revision]),kind:"case_loss_assessed",source:"settlement",
        at:now,correlationId:eventId,caseId:c.id,facts:{assessedAt:instant,increment:increment.toString(),removed:removed.toString(),
          expired:expiredUnits.toString(),spent:(increment-removed-expiredUnits).toString()}});
    }
  }
  if(full || (e.kind==="dispute" || e.kind==="chargeback") && state==="lost" && !review) {
    // F11 revokes only this purchase's source; another purchase or subscription survives.
    await tx.db.updateTable("entitlement_grants").set({revoked_at:now}).where("project_id","=",s.projectId)
      .where("environment","=",s.environment).where("customer_id","=",s.customerId).where("payment_id","=",p.id)
      .where(eb=>eb.or([eb("revoked_at","is",null),eb("revoked_at",">",now)])).execute();
  }
  return {review};
}
