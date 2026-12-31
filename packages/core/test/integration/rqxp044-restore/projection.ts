import type { PaymentFact } from "../../../src/orchestration/privacy/service";

/** Compare the entire allowlisted projection to independent expected facts.
 * Keep mismatch diagnostics static: even a failing private export must not enter logs.
 */
export function assertProjection(actual: readonly unknown[], expected: readonly PaymentFact[]) {
  const fields=["amount_minor","currency","dispute_status","id","refund_status","status"] as const;
  if(!expected.length || actual.length!==expected.length)
    throw Error("export projection count mismatch");
  for(const [i,fact] of expected.entries()) {
    const candidate=actual[i];
    if(!candidate || typeof candidate!=="object" ||
       Object.keys(candidate).sort().join(",")!==fields.join(","))
      throw Error("export projection fields mismatch");
    const row=candidate as Record<string,unknown>;
    if(!/^[1-9][0-9]*$/.test(fact.amount_minor) || !/^[A-Z]{3}$/.test(fact.currency) ||
       fields.some(field=>row[field]!==fact[field]))
      throw Error("export projection value mismatch");
  }
}
