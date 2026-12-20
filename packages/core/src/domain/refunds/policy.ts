import { RooqxError } from "../../foundation/errors";
import { assertPositivePrincipalMinor } from "../../foundation/money";
import type { RefundsTable } from "../../infra/database/schema";

/** Stored refund states, independent of the original payment's capture status. */
export type RefundStatus = RefundsTable["status"];
/** Verified local observations; a timeout is uncertain, never failed. */
export type RefundOutcome = "processing" | "uncertain" | "needs_attention" | "succeeded" | "failed";

/**
 * Computes exact minor-unit capacity from distinct locked rows in the payment currency.
 * Caller must lock the payment before reading totals. Reversals require reviewed correction.
 * Invalid or inconsistent principal and totals throw VALIDATION_ERROR.
 */
export function refundCapacity(principal: bigint, rows: readonly {amount:bigint;status:RefundStatus}[]) {
  assertPositivePrincipalMinor(principal);
  let confirmed=0n, reserved=0n;
  for(const row of rows) {
    assertPositivePrincipalMinor(row.amount);
    if(row.status === "reversed") throw new RooqxError("VALIDATION_ERROR");
    if(row.status === "succeeded") confirmed+=row.amount;
    else if(row.status !== "failed") reserved+=row.amount;
  }
  // An unavailable provider read never makes an unresolved reservation spendable again.
  const remaining=principal-confirmed-reserved;
  if(remaining<0n) throw new RooqxError("VALIDATION_ERROR");
  return {confirmed,reserved,remaining};
}

/** Preserves success against older evidence; contradictory final facts require review. */
export function transitionRefund(current:RefundStatus, observed:RefundOutcome):{status:RefundStatus;review:boolean} {
  if(current === "reversed") return {status:current,review:true};
  if(current === "succeeded") return {status:current,review:observed === "failed"};
  if(current === "failed") return {status:observed === "succeeded" ? "succeeded" : "failed",review:observed === "succeeded"};
  // Older pending notifications cannot erase a visible attention or uncertainty state.
  if(observed === "processing" && (current === "uncertain" || current === "needs_attention")) return {status:current,review:false};
  return {status:observed,review:false};
}
