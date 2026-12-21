import { RooqxError } from "../../foundation/errors";
import type { CheckoutTx } from "../checkout/orders";
import type { Payment } from "../payments/records";
import { trialSettlementIdentity, type TrialSettlement } from "./trial";
import type { SettlementResult } from "./types";

/** Local effect identity is independent of how many times the provider reports a capture. */
export const TRIAL_ADOPTION_PREFIX = "trial-adoption:";

/** Return a recorded explicit adoption without rewriting the provider's earlier fact. */
export async function readTrialAdoption(tx: CheckoutTx, payment: Payment, conversion: TrialSettlement) {
  const event = await tx.db.selectFrom("payment_events").select("facts")
    .where("project_id", "=", payment.project_id).where("environment", "=", payment.environment)
    .where("account_id", "=", payment.account_id).where("payment_id", "=", payment.id)
    .where("fact_key", "=", TRIAL_ADOPTION_PREFIX + payment.id).executeTakeFirst();
  if (!event) return undefined;
  const data = event.facts as unknown as {conversion: ReturnType<typeof trialSettlementIdentity>; result: SettlementResult};
  if (Object.entries(trialSettlementIdentity(conversion)).some(([key, value]) =>
    data.conversion[key as keyof typeof data.conversion] !== value)) throw new RooqxError("IDEMPOTENCY_CONFLICT");
  return data.result;
}

/**
 * Lock only a proven coverage-pending placeholder. A surplus label alone cannot distinguish
 * a missing lifecycle decision from real duplicate or disputed money.
 */
export async function lockCoveragePlaceholder(tx: CheckoutTx, payment: Payment): Promise<string | undefined> {
  if (payment.refund_status !== "none" || payment.dispute_status !== "none") return undefined;
  const cases = await tx.db.selectFrom("adjustment_cases").select(["id", "kind", "case_ref", "state", "resolution",
    "lease_owner", "lease_until", "amount_minor", "currency"])
    .where("project_id", "=", payment.project_id).where("environment", "=", payment.environment)
    .where("account_id", "=", payment.account_id).where("payment_id", "=", payment.id)
    .orderBy("id").forUpdate().execute();
  if (cases.length !== 1) return undefined;
  const [entry] = cases;
  if (!entry || entry.kind !== "surplus_payment" || entry.case_ref !== payment.id ||
      entry.state !== "open" || entry.resolution !== null || entry.lease_owner !== null || entry.lease_until !== null ||
      entry.amount_minor !== payment.amount_minor || entry.currency !== payment.currency) return undefined;
  const origin = await tx.db.selectFrom("payment_events").select("facts")
    .where("project_id", "=", payment.project_id).where("environment", "=", payment.environment)
    .where("account_id", "=", payment.account_id).where("payment_id", "=", payment.id)
    .where("case_id", "=", entry.id).where("kind", "in", ["capture_observed", "capture_correction"]).execute();
  const reasons = origin.map(({facts}) => facts && typeof facts === "object" && !Array.isArray(facts) ? facts.reason : undefined);
  // A later ordinary observation can reference the same case without opening it.
  if (reasons.filter(reason => reason === "subscription_coverage_pending").length !== 1 ||
      reasons.some(reason => reason !== null && reason !== "subscription_coverage_pending")) return undefined;
  const otherCapture = await tx.db.selectFrom("payments").select("id")
    .where("project_id", "=", payment.project_id).where("environment", "=", payment.environment)
    .where("customer_id", "=", payment.customer_id).where("order_id", "=", payment.order_id)
    .where("id", "!=", payment.id).where("capture_id", "is not", null).executeTakeFirst();
  return otherCapture ? undefined : entry.id;
}
