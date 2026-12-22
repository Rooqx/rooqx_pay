import { createHash } from "node:crypto";
import { sql } from "kysely";
import { originalRoute, sameRoute } from "../../domain/payments/route";
import type { RefundLease } from "../../domain/refunds";
import { RooqxError } from "../../foundation/errors";
import type { DatabaseClient } from "../../infra/database/client";
import type { DatabaseSchema } from "../../infra/database/schema";
import { runTransaction, type DatabaseTransaction } from "../../infra/database/transaction";
import { generateUuidV7 } from "../../infra/database/uuid";
import type { ProviderRequest } from "../../infra/providers/contract";
import type { PaystackOptions } from "../../infra/providers/paystack";
import type { MerchantBinding } from "../../infra/vault/eligibility";

type Tx = DatabaseTransaction<DatabaseSchema>;
type Budget = Parameters<PaystackOptions["consumeDispatch"]>[1];


function identity(binding: MerchantBinding, r: ProviderRequest, budget: Budget) {
  if (binding.provider !== "paystack" || r.provider !== binding.provider || r.environment !== binding.environment ||
      r.merchantRef !== binding.merchantRef || !/^[1-9][0-9]{0,127}$/.test(budget.integrationId) ||
      !["createRefund","initializeCheckout"].includes(r.operation) || !r.operationId ||
      (r.operation==="createRefund"?!r.originalChargeId:r.originalChargeId!==undefined) || !r.requestDigest ||
      !/^[a-f0-9]{64}$/.test(r.requestDigest) || !Number.isSafeInteger(budget.credentialVersion) || budget.credentialVersion<1 ||
      !Number.isSafeInteger(budget.deadlineMs)) throw new RooqxError("VALIDATION_ERROR");
  // One immutable operation per original reference, independent of caller retries or new operation IDs.
  const digest = createHash("sha256").update(JSON.stringify([r.operationId,r.reference,r.requestDigest,
    r.originalChargeId,r.amount.amountMinor.toString(),r.amount.currency,budget.integrationId,budget.credentialVersion])).digest("hex");
  return {project_id:binding.projectId,environment:binding.environment,owner_scope:binding.accountId,
    operation_kind:r.operation==="createRefund"?"paystack-refund-dispatch":"paystack-checkout-dispatch",business_key:r.reference.toLowerCase(),digest};
}
function lookup(tx:Tx,key:ReturnType<typeof identity>) {
  return tx.db.selectFrom("idempotency_keys").selectAll().where("project_id","=",key.project_id)
    .where("environment","=",key.environment).where("owner_scope","=",key.owner_scope)
    .where("operation_kind","=",key.operation_kind).where("business_key","=",key.business_key);
}
async function credentialReady(tx:Tx,binding:MerchantBinding,version:number) {
  const account=await tx.db.selectFrom("merchant_provider_accounts").select("id")
    .where("project_id","=",binding.projectId).where("environment","=",binding.environment).where("id","=",binding.accountId)
    .where("provider","=","paystack").where("merchant_ref","=",binding.merchantRef)
    .where("verified_at","is not",null).where("disabled_at","is",null).executeTakeFirst();
  const credential=await tx.db.selectFrom("credential_versions").select("id")
    .where("project_id","=",binding.projectId).where("environment","=",binding.environment).where("account_id","=",binding.accountId)
    .where("purpose","=","api").where("version","=",version).where("activated_at","<=",sql<Date>`clock_timestamp()`)
    .where("revoked_at","is",null).where(eb=>eb.or([eb("valid_until","is",null),eb("valid_until",">",sql<Date>`clock_timestamp()`)])).executeTakeFirst();
  return !!account && !!credential;
}

/** Lock the scoped operation before the command row in both approval and consumption.
 * The returned firstSend flag is a precise database comparison, not a millisecond approximation.
 */
async function operationRow(tx:Tx,binding:MerchantBinding,r:ProviderRequest) {
  if(r.operation==="initializeCheckout") {
    const attempt=await tx.db.selectFrom("provider_transactions").selectAll()
      .select(sql<boolean>`sent_at = last_admitted_at`.as("first_send"))
      .where("project_id","=",binding.projectId).where("environment","=",binding.environment)
      .where("account_id","=",binding.accountId).where("id","=",r.operationId!).where("reference","=",r.reference)
      .forUpdate().executeTakeFirst();
    const revision=attempt && await tx.db.selectFrom("order_revisions").select(["amount_minor","currency","mode"])
      .where("project_id","=",binding.projectId).where("environment","=",binding.environment)
      .where("id","=",attempt.revision_id).executeTakeFirst();
    if(!attempt || !revision || revision.mode==="subscription" || revision.amount_minor!==r.amount.amountMinor.toString() ||
        revision.currency!==r.amount.currency) return;
    return {...attempt,sending:attempt.state==="sending",credentialVersion:attempt.credential_version};
  }
  const refund=await tx.db.selectFrom("refunds").selectAll().select(sql<boolean>`sent_at = last_admitted_at`.as("first_send"))
    .where("project_id","=",binding.projectId).where("environment","=",binding.environment)
    .where("account_id","=",binding.accountId).where("id","=",r.operationId!).where("provider_ref","=",r.reference)
    .forUpdate().executeTakeFirst();
  const payment=refund && await tx.db.selectFrom("payments").selectAll().where("project_id","=",binding.projectId)
    .where("environment","=",binding.environment).where("account_id","=",binding.accountId).where("id","=",refund.payment_id).executeTakeFirst();
  if(!refund || !payment || payment.capture_id!==r.originalChargeId || refund.amount_minor!==r.amount.amountMinor.toString() ||
      refund.currency!==r.amount.currency) return;
  // Approval and consumption must independently reject a re-planned route even when
  // the same wire digest or an earlier generation is presented by a different worker.
  const route=await originalRoute(tx,payment,binding);
  if(!route || !sameRoute(route,r)) return;
  return {...refund,sending:refund.status==="sending",credentialVersion:null};
}

/** Persist exact wire digest only for an already-authorized first-send checkout or refund generation.
 * Caller must positively commit the domain claim and this approval before invoking the adapter.
 * Unknown commits never authorize a send. No plaintext provider input is stored.
 */
export async function approvePaystackDispatch(tx:Tx, supplied:MerchantBinding, request:ProviderRequest, budget:Budget, lease:RefundLease) {
  const binding={...supplied},r=structuredClone(request),token={...lease};
  const key=identity(binding,r,budget);
  if (budget.signal?.aborted || Date.now()>=budget.deadlineMs) throw new RooqxError("OUTCOME_UNKNOWN");
  // A reclaimed sending row has a later admission time and cannot manufacture a fresh approval.
  const operation=await operationRow(tx,binding,r);
  const now=await tx.readClockTimestamp();
  if (!operation || !operation.first_send || !operation.sending || !operation.sent_at ||
      operation.lease_owner!==token.owner || operation.generation!==token.generation || !operation.lease_until ||
      operation.lease_until<=now || (operation.credentialVersion!==null && operation.credentialVersion!==budget.credentialVersion) ||
      !await credentialReady(tx,binding,budget.credentialVersion)) throw new RooqxError("VALIDATION_ERROR");
  const {digest,...columns}=key;
  await tx.db.insertInto("idempotency_keys").values({id:generateUuidV7(),...columns,hash_version:1,request_hash:digest,
    resource_id:operation.id,state:"claimed",lease_owner:token.owner,generation:token.generation,lease_until:operation.lease_until})
    .onConflict(c=>c.columns(["project_id","environment","owner_scope","operation_kind","business_key"]).doNothing()).execute();
  const saved=await lookup(tx,key).executeTakeFirstOrThrow();
  if (saved.request_hash!==digest || saved.resource_id!==operation.id || saved.generation!==token.generation ||
      saved.lease_owner!==token.owner || saved.state!=="claimed") throw new RooqxError("IDEMPOTENCY_CONFLICT");
  if (budget.signal?.aborted || Date.now()>=budget.deadlineMs) throw new RooqxError("OUTCOME_UNKNOWN");
}

/** Adapter callback for one scoped merchant. A committed consumed marker survives worker restarts;
 * recovery never resets it, even when the provider lookup is empty or the original lease expires.
 * Other mutation families stay denied until they have their own durable approval protocol.
 */
export function paystackDispatchConsumer(db:DatabaseClient<DatabaseSchema>, supplied:MerchantBinding):PaystackOptions["consumeDispatch"] {
  const binding={...supplied};
  return async (request,budget)=>{
    const r=structuredClone(request);
    let key:ReturnType<typeof identity>;
    try {key=identity(binding,r,budget);} catch {return {decision:"denied"};}
    if (budget.signal?.aborted || Date.now()>=budget.deadlineMs) return {decision:"denied"};
    const result=await runTransaction(db,{maxRetries:0},async tx=>{
      const time=Math.max(1,Math.min(1000,budget.deadlineMs-Date.now()))+"ms";
      await sql`select pg_catalog.set_config('lock_timeout',${time},true),pg_catalog.set_config('statement_timeout',${time},true)`.execute(tx.db);
      const operation=await operationRow(tx,binding,r);
      const row=await lookup(tx,key).forUpdate().executeTakeFirst();
      if (!row || row.request_hash!==key.digest || row.resource_id!==r.operationId) return "denied" as const;
      if (!await credentialReady(tx,binding,budget.credentialVersion)) return "denied" as const;
      if (row.state==="pending") return operation?"recover" as const:"denied" as const;
      const now=await tx.readClockTimestamp();
      if (row.state!=="claimed" || !row.lease_until || row.lease_until<=now || budget.signal?.aborted || Date.now()>=budget.deadlineMs)
        return "denied" as const;
      // Match the active domain generation while holding the operation lock before the command lock.
      if (!operation || !operation.sending || operation.lease_owner!==row.lease_owner ||
          operation.generation!==row.generation || !operation.lease_until || operation.lease_until<=now) return "denied" as const;
      await tx.db.updateTable("idempotency_keys").set({state:"pending",lease_owner:null,lease_until:null,last_admitted_at:now})
        .where("id","=",row.id).execute();
      return "dispatch" as const;
    });
    if (result.status!=="committed") throw result.error;
    return result.value==="denied"?{decision:"denied"}:{decision:result.value,requestDigest:r.requestDigest!};
  };
}
