import { RooqxError } from "../../foundation/errors";

/** A final provider outcome never regresses on an overlapping open read. */
export type CaseState = "open" | "won" | "lost" | "review";
/** Contrary final evidence needs explicit review; a correction never rewrites history. */
export function caseTransition(previous: CaseState, observed: CaseState, reviewed: boolean): CaseState {
  if (previous === "review" && !reviewed) return "review";
  if ((previous === "won" || previous === "lost") && observed === "open") return previous;
  if ((previous === "won" && observed === "lost" || previous === "lost" && observed === "won") && !reviewed) return "review";
  return observed;
}
/** Exact minor-unit capacity. A deficit freezes automation rather than hiding verified money. */
export function adjustmentCapacity(principal: bigint, confirmed: bigint, reserved: bigint, losses: bigint) {
  if (principal <= 0n || [confirmed,reserved,losses].some(v=>v<0n)) throw new RooqxError("VALIDATION_ERROR");
  const remaining = principal-confirmed-reserved-losses;
  return {remaining:remaining<0n?0n:remaining,inconsistent:remaining<0n};
}
/** Cumulative target for a purchase loss, net of refund and earlier loss assessments. */
export function lossIncrement(units: bigint, principal: bigint, reversed: bigint, assessed: bigint): bigint {
  if (units<0n || principal<=0n || reversed<0n || reversed>principal || assessed<0n) throw new RooqxError("VALIDATION_ERROR");
  const increment=units*reversed/principal-assessed;
  if (increment<0n) throw new RooqxError("OUTCOME_UNKNOWN");
  return increment;
}
/** Tuple encoding prevents provider punctuation from colliding with an internal fact namespace. */
export function caseFactKey(kind: string, providerId: string, revision: string): string {
  return JSON.stringify(["adjustment",1,kind,providerId,revision]);
}
