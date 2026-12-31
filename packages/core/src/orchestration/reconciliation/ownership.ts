import { createHash } from "node:crypto";
import { sql } from "kysely";
import { RooqxError } from "../../foundation/errors";
import { assertUuidV7 } from "../../infra/database/uuid";

/** Trusted internal partition. Owner resolves exact immutable dispatch facts
 * against the separately persisted send journal before handing over IDs.
 * An empty inventory is NOT general authority. */
export interface CheckoutRecoveryOwner {
  readonly accountId:string;readonly installationId:string;readonly attemptIds:readonly string[];
}
export function checkoutOwner(input:CheckoutRecoveryOwner|undefined):CheckoutRecoveryOwner|undefined{
  if(!input)return undefined;
  assertUuidV7(input.accountId);
  if(!/^[A-Za-z0-9_.:-]{1,128}$/.test(input.installationId)||input.attemptIds.length>1000||
    new Set(input.attemptIds).size!==input.attemptIds.length)throw new RooqxError("VALIDATION_ERROR");
  for(const id of input.attemptIds)assertUuidV7(id);
  return Object.freeze({...input,attemptIds:Object.freeze([...input.attemptIds])});
}
export function repairJobKey(owner:CheckoutRecoveryOwner|undefined){
  return owner?"repair:checkout:"+createHash("sha256").update(JSON.stringify([owner.accountId,owner.installationId])).digest("hex"):"repair:sweep";
}
/** Origin is the append-only dispatch fact, not a caller label or destination.
 * General workers must never claim that partition even if its owner is absent. */
function installedAttempt(alias:string, owner?:CheckoutRecoveryOwner){
  const a=(c:string)=>sql.ref(alias+"."+c);
  return sql<boolean>`EXISTS (SELECT 1 FROM payments ownp JOIN payment_events owne
    ON owne.project_id=ownp.project_id AND owne.environment=ownp.environment AND owne.customer_id=ownp.customer_id
    AND owne.account_id=ownp.account_id AND owne.payment_id=ownp.id
    WHERE ownp.project_id=${a("project_id")} AND ownp.environment=${a("environment")}
    AND ownp.customer_id=${a("customer_id")} AND ownp.account_id=${a("account_id")} AND ownp.attempt_id=${a("id")}
    AND owne.kind='checkout_dispatch'
    ${owner?sql`AND ownp.account_id=${owner.accountId} AND ownp.attempt_id=ANY(${owner.attemptIds}::uuid[])`:sql``})`;
}
export function attemptPartition(alias:string,owner?:CheckoutRecoveryOwner){
  return owner?installedAttempt(alias,owner):sql<boolean>`NOT (${installedAttempt(alias)})`;
}
/** Bulk discovery uses a statement-local scoped set rather than a correlated
 * payment scan for every due attempt. The immutable FK binds every payment to
 * the exact attempt/customer/account; the independent owner list still applies. */
type PartitionScope={readonly projectId:string;readonly environment:"test"|"live"};
function scopedOwnedPayments(scope:PartitionScope,owner?:CheckoutRecoveryOwner){
  return sql`WITH ownpayments AS MATERIALIZED (
    SELECT id,attempt_id,project_id,environment,customer_id,account_id FROM payments
    WHERE project_id=${scope.projectId} AND environment=${scope.environment}
      ${owner?sql`AND account_id=${owner.accountId} AND attempt_id=ANY(${owner.attemptIds}::uuid[])`:sql``}
  )
  SELECT p.* FROM ownpayments p WHERE EXISTS (
    SELECT 1 FROM payment_events e WHERE e.project_id=p.project_id AND e.environment=p.environment
      AND e.customer_id=p.customer_id AND e.account_id=p.account_id AND e.payment_id=p.id
      AND e.kind='checkout_dispatch')`;
}
export function bulkAttemptPartition(alias:string,scope:PartitionScope,owner?:CheckoutRecoveryOwner){
  const owned=sql<boolean>`${sql.ref(alias+".id")}=ANY(ARRAY(SELECT op.attempt_id FROM (${scopedOwnedPayments(scope,owner)}) op))`;
  return owner?owned:sql<boolean>`NOT (${owned})`;
}
export function bulkCasePartition(alias:string,scope:PartitionScope,owner?:CheckoutRecoveryOwner){
  const owned=sql<boolean>`${sql.ref(alias+".id")}=ANY(ARRAY(
    SELECT c.id FROM adjustment_cases c JOIN (${scopedOwnedPayments(scope,owner)}) op
      ON op.id=c.payment_id AND op.project_id=c.project_id AND op.environment=c.environment
      AND op.customer_id=c.customer_id AND op.account_id=c.account_id
    WHERE c.project_id=${scope.projectId} AND c.environment=${scope.environment}
      AND (c.kind='payment_read_review' OR EXISTS(SELECT 1 FROM payment_events e
        WHERE e.project_id=c.project_id AND e.environment=c.environment AND e.account_id=c.account_id
          AND e.payment_id=c.payment_id AND e.case_id=c.id AND e.kind IN ('quarantined','capture_observed')
          AND e.refund_id IS NULL))))`;
  return owner?owned:sql<boolean>`NOT (${owned})`;
}
function paymentOrigin(payment:ReturnType<typeof sql.ref>,project:ReturnType<typeof sql.ref>,env:ReturnType<typeof sql.ref>,owner?:CheckoutRecoveryOwner){
  return sql<boolean>`EXISTS (SELECT 1 FROM payments ownpay JOIN provider_transactions owna ON owna.id=ownpay.attempt_id
    AND owna.project_id=ownpay.project_id AND owna.environment=ownpay.environment
    AND owna.customer_id=ownpay.customer_id AND owna.account_id=ownpay.account_id
    WHERE ownpay.id=${payment} AND ownpay.project_id=${project} AND ownpay.environment=${env} AND ${installedAttempt("owna",owner)})`;
}
function checkoutCaseOrigin(alias:string,owner?:CheckoutRecoveryOwner){
  const c=(k:string)=>sql.ref(alias+"."+k);
  const owned=paymentOrigin(c("payment_id"),c("project_id"),c("environment"),owner);
  // Refund and dispute cases about the same payment retain their own owner.
  // Checkout review cases have specific local read origin, or a settlement
  // observation fact that names that exact case, never a refund event.
  return sql<boolean>`${owned} AND (${c("kind")}='payment_read_review' OR EXISTS(
    SELECT 1 FROM payment_events ownce WHERE ownce.project_id=${c("project_id")} AND ownce.environment=${c("environment")}
      AND ownce.account_id=${c("account_id")} AND ownce.payment_id=${c("payment_id")} AND ownce.case_id=${c("id")}
      AND ownce.kind IN ('quarantined','capture_observed') AND ownce.refund_id IS NULL))`;
}
export function casePartition(alias:string,owner?:CheckoutRecoveryOwner){
  const owned=checkoutCaseOrigin(alias,owner);
  return owner?owned:sql<boolean>`NOT (${owned})`;
}
export function inboxPartition(alias:string,owner?:CheckoutRecoveryOwner){
  const w=(k:string)=>sql.ref(alias+"."+k);
  // Exact original reference or known local Session/Intent, same account.
  // Unmatched orphans remain general work; a conflicting matching row is
  // never admitted by the general worker when an installed origin exists.
  const owned=sql<boolean>`EXISTS (SELECT 1 FROM provider_transactions owna WHERE
    owna.project_id=${w("project_id")} AND owna.environment=${w("environment")} AND owna.account_id=${w("account_id")}
    AND ${w("kind")}='payment' AND (owna.reference=${w("resource_ref")}
      OR owna.remote_session_id=${w("envelope")}->'hints'->0->'ids'->>'session'
      OR owna.remote_intent_id=${w("envelope")}->'hints'->0->'ids'->>'intent')
    AND ${installedAttempt("owna",owner)})`;
  return owner?owned:sql<boolean>`NOT (${owned})`;
}
/** Resolve the scoped immutable origin set once per SQL statement.
 * A CASE with correlated nested EXISTS led to expensive planned subqueries
 * even on nonfinancial rows. The prefixed keys preserve receipt priority,
 * exact local event identity, and both ordinary/installed ownership rules. */
export function hookPartition(alias:string,scope:PartitionScope,owner?:CheckoutRecoveryOwner){
  const h=(k:string)=>sql.ref(alias+"."+k);
  const owned=sql<boolean>`(CASE WHEN ${h("receipt_id")} IS NOT NULL THEN 'r:'||${h("receipt_id")}::text
    ELSE 'e:'||${h("event_key")} END)=ANY(ARRAY(
    WITH owned_payment AS MATERIALIZED (
      SELECT p.id,p.attempt_id,p.project_id,p.environment,p.customer_id,p.account_id
      FROM payment_events e JOIN payments p ON p.id=e.payment_id AND p.project_id=e.project_id
        AND p.environment=e.environment AND p.customer_id=e.customer_id AND p.account_id=e.account_id
      WHERE e.project_id=${scope.projectId} AND e.environment=${scope.environment} AND e.kind='checkout_dispatch'
        ${owner?sql`AND p.account_id=${owner.accountId} AND p.attempt_id=ANY(${owner.attemptIds}::uuid[])`:sql``}
    ), owned_case AS MATERIALIZED (
      SELECT c.id FROM adjustment_cases c JOIN owned_payment p ON p.id=c.payment_id AND p.project_id=c.project_id
        AND p.environment=c.environment AND p.customer_id=c.customer_id AND p.account_id=c.account_id
      WHERE c.kind='payment_read_review' OR EXISTS(SELECT 1 FROM payment_events e
        WHERE e.project_id=c.project_id AND e.environment=c.environment AND e.account_id=c.account_id
          AND e.payment_id=c.payment_id AND e.case_id=c.id AND e.kind IN ('quarantined','capture_observed') AND e.refund_id IS NULL)
    )
    SELECT 'r:'||r.id::text FROM purchase_receipts r JOIN owned_payment p ON p.id=r.payment_id AND p.project_id=r.project_id AND p.environment=r.environment
    UNION ALL SELECT 'e:case:'||id::text FROM owned_case
    UNION ALL SELECT 'e:case-review-overdue:'||id::text FROM owned_case
    UNION ALL SELECT 'e:payment-read-review:'||attempt_id::text FROM owned_payment
  ))`;
  return owner?sql<boolean>`${h("destination")}='sdk' AND ${owned}`:sql<boolean>`NOT (${owned})`;
}
