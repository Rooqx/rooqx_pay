import { RooqxError } from "../../foundation/errors";
import { assertPositivePrincipalMinor } from "../../foundation/money";

/** Additional whole units owed after all earlier assessments, including shortfalls. */
export function assessIncrement(units: bigint, principal: bigint, refunded: bigint, prior: bigint): bigint {
  assertPositivePrincipalMinor(units);
  assertPositivePrincipalMinor(principal);
  if (typeof refunded !== "bigint" || typeof prior !== "bigint" || refunded < 0n || refunded > principal || prior < 0n) {
    throw new RooqxError("VALIDATION_ERROR");
  }
  const target = units * refunded / principal;
  if (prior > target) throw new RooqxError("VALIDATION_ERROR");
  return target - prior;
}
