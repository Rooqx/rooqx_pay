import { createHash } from "node:crypto";
import type { DatabaseSchema, JsonValue } from "../../infra/database/schema";
import type { DatabaseTransaction } from "../../infra/database/transaction";

type Tx = DatabaseTransaction<DatabaseSchema>;
type FactScope = {projectId:string;environment:"test"|"live";customerId:string;paymentId:string};
type Evidence = {factKey:string;generation:string;outcome:string;accountId:string;captureId:string;
  reference:string;amountMinor:bigint;currency:string;remoteId?:string};

/** Separates internal reservation metadata from every accepted external fact key. */
export function reservationFactKey(refundId:string):string {
  return JSON.stringify(["refund",2,"reservation",refundId]);
}

/** Looks up ordinary and conflicting content before effects, under the original payment lock. */
export async function observationIdentity(tx:Tx,s:FactScope,refundId:string,accountId:string,e:Evidence,active:boolean) {
  // Tuples keep suffixes such as ":stale:1" and the literal "reserved" inside the external key.
  const identity=active?["refund",2,"active",refundId,e.factKey]:["refund",2,"stale",refundId,e.generation,e.factKey];
  const digest=createHash("sha256").update(JSON.stringify([1,e.outcome,e.accountId,e.captureId,e.reference,
    e.amountMinor.toString(),e.currency,e.remoteId??null])).digest("hex");
  const ordinary=JSON.stringify(identity),conflicting=JSON.stringify(["refund",2,"conflict",identity,digest]);
  const prior=await tx.db.selectFrom("payment_events").select(["fact_key","facts"])
    .where("project_id","=",s.projectId).where("environment","=",s.environment)
    .where("account_id","=",accountId).where("payment_id","=",s.paymentId).where("refund_id","=",refundId)
    .where("fact_key","in",[ordinary,conflicting]).execute();
  const duplicate=prior.some(row=>storedDigest(row.facts)===digest);
  const conflict=prior.some(row=>row.fact_key===ordinary);
  return {duplicate,conflict,key:conflict?conflicting:ordinary,digest};
}
function storedDigest(facts:JsonValue):JsonValue|undefined {
  return typeof facts==="object" && facts!==null && !Array.isArray(facts)?facts.digest:undefined;
}
