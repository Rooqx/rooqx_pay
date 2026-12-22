import { z } from "zod";
import type { CheckoutTx } from "../checkout/orders";
import type { CaseScope } from "./case-input";

const minor=z.string().regex(/^(0|[1-9][0-9]*)$/).refine(v=>v.length<=19 && BigInt(v)<=9223372036854775807n);
const transition=z.object({resultState:z.string(),amountMinor:minor,stale:z.boolean(),conflict:z.boolean(),correctionReview:z.boolean()});
const confirmed=z.object({amountMinor:minor});
const assessment=z.object({increment:minor,expired:minor});

/** Reads effective loss principal and immutable assessments under the authorized payment lock.
 * Review is a workflow state, not proof that an earlier cash loss was returned. No restoration
 * policy is implied: contrary evidence keeps the old liability and pauses new assessments.
 */
export async function readAdjustmentBaseline(tx:CheckoutTx,s:CaseScope) {
  const rows=await tx.db.selectFrom("adjustment_cases").selectAll().where("project_id","=",s.projectId)
    .where("environment","=",s.environment).where("customer_id","=",s.customerId).where("payment_id","=",s.paymentId)
    .where("kind","in",["dispute","chargeback"]).execute();
  const events=await tx.db.selectFrom("payment_events").select(["case_id","kind","facts"]).where("project_id","=",s.projectId)
    .where("environment","=",s.environment).where("customer_id","=",s.customerId).where("payment_id","=",s.paymentId)
    .where("kind","in",["case_transition","case_loss_confirmed","case_loss_assessed"]).execute();
  const losses=new Map<string,bigint>();
  let uncertain=false,correctionPending=false,assessed=0n,expired=0n;
  for(const row of rows) if(row.state==="lost") {
    if(row.amount_minor===null) uncertain=true;
    else losses.set(row.id,BigInt(row.amount_minor));
  }
  for(const event of events) {
    const row=rows.find(c=>c.id===event.case_id);
    if(!row) continue;
    if(event.kind==="case_loss_assessed") {
      const parsed=assessment.safeParse(event.facts);
      if(!parsed.success) {uncertain=true;continue;}
      assessed+=BigInt(parsed.data.increment);expired+=BigInt(parsed.data.expired);continue;
    }
    let amount:string|undefined;
    if(event.kind==="case_loss_confirmed") {
      const parsed=confirmed.safeParse(event.facts);
      if(!parsed.success) {uncertain=true;continue;}
      amount=parsed.data.amountMinor;
    } else {
      // The reviewed submission predates explicit cash-loss facts. Recover its accepted final
      // liability from immutable transitions, including when the current projection is review.
      const parsed=transition.safeParse(event.facts);
      if(!parsed.success) {uncertain=true;continue;}
      if(parsed.data.stale || parsed.data.conflict) continue;
      correctionPending ||= parsed.data.correctionReview;
      if(parsed.data.resultState==="lost") amount=parsed.data.amountMinor;
    }
    if(amount!==undefined) {
      if(row.amount_minor!==amount || BigInt(amount)===0n) {uncertain=true;continue;}
      losses.set(row.id,BigInt(amount));
    }
  }
  return {principal:[...losses.values()].reduce((n,v)=>n+v,0n),assessed,expired,uncertain,correctionPending};
}
