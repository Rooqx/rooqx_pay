import { applyConversionRead,graphMatchesHint,type ConversionAction } from "../reconciliation/conversion";
import { originalRoute } from "../../domain/payments/route";
import { historicalPaymentBinding } from "../../domain/customers";
import { createHash } from "node:crypto";
import { settleObservation, type ObservationTarget, type SettlementPolicy, type VerifiedObservation } from "../../domain/settlement";
import { lockCheckout } from "../../domain/checkout/orders";
import { lockAttemptPayments } from "../../domain/payments/records";
import { observeRefund, recordRefundReversal, type RefundScope, type RefundEvidence, type RefundReversalEvidence } from "../../domain/refunds";
import { correlateObservation, type Observation, type ObservationExpectation } from "../../infra/providers/contract";
import { envelopeSchema, type InboxEnvelope } from "./evidence";
import { claimInbox, completeInbox, completeInboxTx, releaseUnsentInbox, type Completion, type InboxDatabase, type InboxRow, type InboxScope, type InboxTx } from "./inbox";

/** Host supplies trusted local correlation and an authenticated read, never a notification-derived mutation.
 * Refund evidence must carry a previously acquired observation-only resource lease.
 */
export type Reconciliation =
  | { kind: "retry" | "review" | "ignored" }
  | ConversionAction
  | { kind: "payment"; proof: Observation; expected: ObservationExpectation; target: ObservationTarget;
      fact: VerifiedObservation; policy: SettlementPolicy }
  | { kind: "refund"; proof: Observation; expected: ObservationExpectation; target: RefundScope;
      refundId: string; fact: RefundEvidence | RefundReversalEvidence };

// Only a trusted internal coordinator may supply database-only subscription application.
export type CoordinatedReconciliation = Reconciliation | {kind:"subscription"; apply:(tx:InboxTx)=>Promise<Completion>};
export type FinishInbox = (tx:InboxTx, action:CoordinatedReconciliation)=>Promise<Completion|"stale">;

/** Only read operations belong here. Bind the original account and credential, match the local resource,
 * and honor deadline and signal in the transport. No network is allowed in coordinator transactions.
 */
export interface ReadInbox {
  (input: { scope: InboxScope; accountId: string; envelope: InboxEnvelope; deadline: number; signal: AbortSignal }): Promise<Reconciliation>;
}

function digest(parts: readonly string[]): string {
  return "webhook-read:" + createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** Apply a verified read through the existing coordinators, not a second financial write path. */
async function apply(tx: InboxTx, claim: InboxRow, envelope: InboxEnvelope, action: CoordinatedReconciliation): Promise<Completion> {
  if(action.kind==="conversion") return envelope.hints.some(h=>(h.resource==="payment"||h.resource==="subscription")&&graphMatchesHint(action.graph,h))?applyConversionRead(tx,claim,action):"review";
  if(action.kind==="subscription") return envelope.hints[0]?.resource==="subscription"?action.apply(tx):"review";
  if (action.kind !== "payment" && action.kind !== "refund") return action.kind;
  const { proof, expected, target, fact } = action;
  if (target.projectId !== claim.project_id || target.environment !== claim.environment ||
      proof.source !== "api_read" || expected.provider !== envelope.provider || expected.merchantRef !== envelope.merchantRef ||
      expected.environment !== claim.environment || expected.apiVersion !== envelope.apiVersion ||
      expected.resource !== action.kind || !envelope.hints.some(h => {
        if (h.resource !== action.kind) return false;
        if (action.kind === "refund") return h.ids.refund !== undefined
          ? h.ids.refund === proof.ids.refund && (!h.ids.charge || h.ids.charge === proof.ids.charge)
          : h.reference === expected.reference;
        const roles = ["payment", "transaction", "charge", "intent", "session"];
        const known = Object.entries(h.ids).filter(([role]) => roles.includes(role));
        return known.every(([role, value]) => proof.ids[role] === undefined || proof.ids[role] === value) &&
          (h.reference === expected.reference || known.some(([role, value]) => proof.ids[role] === value));
      })) return "review";
  const verified = correlateObservation(proof, expected);
  if (verified.outcome === "mismatch" || verified.outcome === "unknown") return "review";
  if (action.kind === "refund") return applyRefundRead(tx, claim, action);
  if (verified.outcome !== "verified_success" && verified.outcome !== "rejected") return "retry";
  if (!verified.amount || verified.amount.amountMinor !== fact.amountMinor || verified.amount.currency !== fact.currency ||
      verified.reference !== fact.reference) return "review";
  return applyPaymentRead(tx, claim, action);
}

/** Apply a correlated refund lookup, never an authorization to send. */
export async function applyRefundRead(tx:InboxTx,claim:Pick<InboxRow,"project_id"|"environment"|"account_id">,
  action:Extract<Reconciliation,{kind:"refund"}>):Promise<Completion> {
  const {proof,expected,target}=action;
  if(target.projectId!==claim.project_id || target.environment!==claim.environment || proof.source!=="api_read" ||
      expected.environment!==claim.environment || expected.resource!=="refund") return "review";
  const verified=correlateObservation(proof,expected);
  if(verified.outcome==="mismatch" || verified.outcome==="unknown") return "review";
  const reversal = verified.outcome === "verified_reversal";
  if(!reversal && verified.outcome!=="verified_success" && verified.outcome!=="rejected") return "retry";
  if(!verified.amount || verified.amount.amountMinor!==action.fact.amountMinor || verified.amount.currency!==action.fact.currency ||
      verified.reference!==action.fact.reference) return "review";
  const r = action.fact;
  if (r.accountId !== claim.account_id || !verified.ids.refund || verified.ids.refund !== r.remoteId ||
      verified.ids.charge !== r.captureId || r.outcome !== (reversal ? "reversed" : verified.outcome === "verified_success" ? "succeeded" : "failed")) return "review";
  const reservation = await tx.db.selectFrom("refunds").select(["id","status","remote_id"]).where("project_id", "=", claim.project_id)
    .where("environment", "=", claim.environment).where("account_id", "=", claim.account_id)
    .where("id", "=", action.refundId).where("customer_id", "=", action.target.customerId)
    .where("payment_id", "=", action.target.paymentId).where("provider_ref", "=", r.reference).executeTakeFirst();
  if (!reservation) return "review";
  const binding=await historicalPaymentBinding(tx,target,target.paymentId);
  if(binding.accountId!==claim.account_id || binding.provider!==verified.provider ||
    binding.merchantRef!==verified.merchantRef) return "review";
  const payment=await tx.db.selectFrom("payments").selectAll().where("id","=",target.paymentId)
    .where("project_id","=",claim.project_id).where("environment","=",claim.environment)
    .where("customer_id","=",target.customerId).where("account_id","=",claim.account_id).executeTakeFirst();
  if(!payment || (await originalRoute(tx,payment,binding))?.apiVersion!==verified.apiVersion) return "review";
  if (reversal) {
    if (!verified.refundReturnId || reservation.remote_id !== verified.ids.refund ||
        (reservation.status !== "succeeded" && reservation.status !== "reversed")) return "review";
    const correction = await recordRefundReversal(tx, target, action.refundId, {
      ...r, remoteId:verified.ids.refund, outcome:"reversed", actorRef:"refund-repair",
      factKey:digest([action.refundId, verified.ids.refund, "refund-return", verified.refundReturnId])
    });
    return correction === "stale" ? "retry" : correction === "review" ? "review" : "processed";
  }
  if (r.outcome === "reversed") return "review";
  const result = await observeRefund(tx, action.target, action.refundId, { ...r,
    factKey: digest([action.refundId, verified.ids.refund, r.outcome]), actorRef: "webhook-inbox" });
  return result === "stale" ? "retry" : result === "review" ? "review" : "processed";
}

/** Apply the same correlated API read for inbox, customer return and scheduled repair. */
export async function applyPaymentRead(tx: InboxTx, claim: Pick<InboxRow, "project_id"|"environment"|"account_id"|"id">,
  action: Extract<Reconciliation, {kind:"payment"}>): Promise<Completion> {
  const {proof, expected, target, fact} = action;
  if (target.projectId !== claim.project_id || target.environment !== claim.environment ||
      proof.source !== "api_read" || expected.environment !== claim.environment || expected.resource !== "payment") return "review";
  const verified = correlateObservation(proof, expected);
  if (verified.outcome === "mismatch" || verified.outcome === "unknown") return "review";
  if (verified.outcome !== "verified_success" && verified.outcome !== "rejected") return "retry";
  if (!verified.amount || verified.amount.amountMinor !== fact.amountMinor || verified.amount.currency !== fact.currency ||
      verified.reference !== fact.reference) return "review";
  const p = action.fact;
  if (p.binding.accountId !== claim.account_id || p.binding.projectId !== claim.project_id ||
      p.binding.environment !== claim.environment || p.binding.provider !== expected.provider ||
      p.binding.merchantRef !== expected.merchantRef || p.customerId !== action.target.customerId ||
      p.remoteCustomerId !== (verified.ids.customer ?? null) ||
      (p.remoteSessionId !== undefined && p.remoteSessionId !== verified.ids.session) ||
      (p.remoteIntentId !== undefined && p.remoteIntentId !== verified.ids.intent) ||
      (p.remoteItemId !== undefined && p.remoteItemId !== verified.ids.item) ||
      (p.kind === "capture" && (verified.outcome !== "verified_success" ||
        p.captureId !== (verified.ids.charge ?? verified.ids.payment ?? verified.ids.transaction) ||
        p.capturedAt.getTime() !== verified.effectiveAt)) ||
      (p.kind === "failure" && verified.outcome !== "rejected")) return "review";
  // Stable economic identity, not the delivery ID or inbox generation. Negative reads are
  // separated by attempt generation so a stale failure cannot consume a new observation.
  const attempt = await tx.db.selectFrom("provider_transactions").select("id")
    .where("project_id", "=", claim.project_id).where("environment", "=", claim.environment)
    .where("account_id", "=", claim.account_id).where("id", "=", action.target.attemptId)
    .where("customer_id", "=", action.target.customerId).where("order_id", "=", action.target.orderId)
    .where("session_id", "=", action.target.sessionId).where("reference", "=", p.reference).executeTakeFirst();
  if (!attempt) return "review";
  let canonical = p;
  if (p.kind === "capture" && expected.provider === "flutterwave") {
    // V3 currently reports read time rather than a stable capture timestamp. Serialize
    // with the coordinator's lock order and keep the first confirmed observation time.
    await lockCheckout(tx, action.target);
    const payments = await lockAttemptPayments(tx, action.target, action.target.attemptId);
    const existing = payments.find(row => row.account_id === claim.account_id && row.capture_id === p.captureId &&
      row.status === "succeeded" && row.captured_at !== null);
    if (existing?.captured_at) canonical = { ...p, capturedAt: existing.captured_at };
  }
  const key = digest([action.target.attemptId, canonical.kind, canonical.kind === "capture" ?
    canonical.captureId : canonical.generation, canonical.kind === "capture" ? canonical.capturedAt.toISOString() : "",
    canonical.reference, canonical.amountMinor.toString(), canonical.currency, canonical.remoteCustomerId ?? "",
    canonical.remoteSessionId ?? "", canonical.remoteIntentId ?? "", canonical.remoteItemId ?? "", canonical.revisionId, canonical.mode]);
  const result = await settleObservation(tx, action.target, { ...canonical, factKey: key, source: "lookup", correlationId: claim.id }, action.policy);
  return result.disposition === "quarantined" || result.disposition === "surplus" ? "review" : "processed";
}

// A trusted transport should honor cancellation. Do not let a stuck reader hold the
// batch open; a late result is discarded and cannot enter a coordinator transaction.
async function boundedRead(read: ReadInbox, input: Parameters<ReadInbox>[0]): Promise<Reconciliation> {
  let rejectOnAbort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    rejectOnAbort = () => reject(new Error("Inbox read cancelled"));
    input.signal.addEventListener("abort", rejectOnAbort, { once: true });
  });
  try {
    if (input.signal.aborted) return { kind: "retry" };
    return await Promise.race([read(input), cancelled]);
  } finally { input.signal.removeEventListener("abort", rejectOnAbort); }
}

/** Bounded sweep contract for the shared repair runner. Deadline is absolute Unix milliseconds. */
export interface InboxBatch {
  scope: InboxScope;
  limit: number;
  deadline: number;
  signal: AbortSignal;
  read: ReadInbox;
  /** Optional resource coordinator: finish must run inside its fenced transaction. */
  coordinate?: (input: Parameters<ReadInbox>[0], finish: FinishInbox) => Promise<Completion|"stale"|"busy">;
}

/** Process due work one row at a time; retain failed or expired claims for subsequent recovery. */
export async function processInbox(db: InboxDatabase, batch: InboxBatch) {
  const counts = { claimed: 0, processed: 0, ignored: 0, retry: 0, review: 0, stale: 0, errors: 0,
    deferred: 0, error: null as "deadline" | "unavailable" | "partial_failure" | null };
  if (!Number.isSafeInteger(batch.limit) || batch.limit < 0 || batch.limit > 100 || !Number.isSafeInteger(batch.deadline)) throw new Error("Invalid inbox budget");
  const scope = { ...batch.scope };
  const commitReserve = 1_000;
  const canRead = () => !batch.signal.aborted && Date.now() + commitReserve < batch.deadline;
  const canCommit = () => !batch.signal.aborted && Date.now() < batch.deadline;
  while (counts.claimed < batch.limit) {
    if (!canRead()) { counts.deferred++; counts.error = "deadline"; break; }
    let claim;
    try { claim = await claimInbox(db, scope); } catch { counts.errors++; break; }
    if (!claim) break;
    // A DB lock wait or transaction can consume the available window. Release
    // without counting an attempt or pushing the next due time if no read began.
    if (!canRead()) {
      counts.error = "deadline";
      try {
        if (await releaseUnsentInbox(db, claim)) counts.deferred++;
        else counts.stale++;
      } catch { counts.errors++; }
      break;
    }
    counts.claimed++;
    const envelope = envelopeSchema.safeParse(claim.envelope);
    let action: Reconciliation = { kind: "retry" };
    if (!envelope.success || envelope.data.review) action = { kind: "review" };
    else {
      const deadline = Math.min(batch.deadline - commitReserve, Date.now() + 15_000);
      const signal = AbortSignal.any([batch.signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]);
      if (batch.coordinate) {
        try {
          const result = await batch.coordinate({scope,accountId:claim.account_id,envelope:structuredClone(envelope.data),deadline,signal},
            (tx, supplied)=>completeInboxTx(tx,claim,t=>apply(t,claim,envelope.data,supplied.kind==="subscription"?supplied:structuredClone(supplied)),canCommit));
          if (result === "busy") {
            // Resource/account admission was refused before a qualified read. Rotate
            // the unsent row durably; the runner still spends this slot and stops this class.
            const contention = canRead() && !signal.aborted && Date.now() + commitReserve < deadline;
            if (await releaseUnsentInbox(db, claim, contention ? "contention" : "deadline")) counts.deferred++;
            else counts.stale++;
            counts.error = contention ? "unavailable" : "deadline";
            counts.claimed--;
            break;
          }
          counts[result]++;
        } catch { counts.errors++; }
        continue;
      }
      try {
        action = structuredClone(await boundedRead(batch.read, { scope, accountId: claim.account_id, envelope: structuredClone(envelope.data), deadline, signal }));
        if (signal.aborted || Date.now() >= deadline) action = { kind: "retry" };
      } catch { counts.errors++; }
    }
    if (!canCommit()) { counts.error = "deadline"; if (!counts.errors) counts.errors++; break; }
    try {
      const result = await completeInbox(db, claim, tx => envelope.success ? apply(tx, claim, envelope.data, action) : Promise.resolve("review"), canCommit);
      counts[result]++;
    } catch { counts.errors++; if (!canCommit()) counts.error = "deadline"; }
  }
  if (counts.errors && !counts.error) counts.error = "partial_failure";
  return counts;
}
