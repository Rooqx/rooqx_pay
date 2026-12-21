import type { PaymentRoute } from "../payments/route";
import type { MerchantBinding } from "../../infra/vault/eligibility";
import type { OrderScope, SessionScope } from "../checkout/orders";

export interface ObservationTarget extends SessionScope {
  attemptId: string;
}
/** An authorized, previously bound renewal; never a substitute for a checkout session. */
export interface OccurrenceObservationTarget extends OrderScope {
  occurrenceId: string;
  subscriptionId: string;
  revisionId: string;
  planRevisionId: string;
  attemptId: string;
}
export type CaptureTarget = OrderScope & {attemptId: string};
interface VerifiedBase {
  binding: MerchantBinding;
  customerId: string;
  /** Verified remote customer identifier, when the provider uses a linked customer. */
  remoteCustomerId: string | null;
  reference: string;
  /** Original provider object IDs, when bound on the attempt. */
  remoteSessionId?: string;
  remoteIntentId?: string;
  remoteItemId?: string;
  revisionId: string;
  mode: "payment" | "credits" | "subscription";
  amountMinor: bigint;
  currency: string;
  factKey: string;
  source: "lookup" | "webhook" | "reconciliation" | "review";
  correlationId: string;
  /** Generation seen by the verifier; negative stale evidence must not retire a newer attempt. */
  generation: string;
}
export type VerifiedObservation = VerifiedBase & (
  {kind: "capture"; captureId: string; capturedAt: Date; route?: PaymentRoute} | {kind: "failure"}
);
export interface SettlementPolicy {
  /** Named durable hook destination, not an HTTP URL. */
  destination: string;
  assignee: string;
}
type Disposition = "fulfilled" | "surplus" | "quarantined" | "failed" | "ignored";
export interface SettlementResult {
  disposition: Disposition;
  paymentId: string;
  receiptId: string | null;
  caseId: string | null;
}
