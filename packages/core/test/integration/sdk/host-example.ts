import type { Receipt } from "../../../src/types";
import type { Pool } from "pg";

/** A synthetic host's atomic fulfillment transaction. Host DB/schema is separate from core.
 * No browser status or purchased-credit grant is accepted here. */
export async function deliverOrder(pool:Pool,receipt:Receipt) {
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    const {rows:[order]}=await client.query("SELECT * FROM host_orders WHERE reference=$1 FOR UPDATE",[receipt.orderReference]);
    if(!order||order.customer_id!==receipt.customerId||order.project_id!==receipt.projectId||order.environment!==receipt.environment||
      order.revision!==receipt.orderRevision||order.amount_minor!==receipt.amountMinor||order.currency!==receipt.currency) throw Error("receipt mismatch");
    const r=await client.query("INSERT INTO host_receipts(id,reference,payment) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING",
      [receipt.id,receipt.orderReference,receipt.paymentId]);
    if(r.rowCount===1) {
      if(order.paid) throw Error("other receipt already fulfilled");
      await client.query("UPDATE host_orders SET paid=true WHERE reference=$1",[receipt.orderReference]);
      await client.query("INSERT INTO host_fulfillment(reference,receipt_id) VALUES($1,$2)",[receipt.orderReference,receipt.id]);
    }
    await client.query("COMMIT");
  } catch(e) {await client.query("ROLLBACK");throw e;} finally {client.release();}
}

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AuthorityRequest,AuthorityResult,CheckoutInput,CustomerSource,ProviderAccount,PackConfig } from "../../../src/types";

type Scope={projectId:string;environment:"test"|"live"};
/** Called by the authenticated merchant's quote builder, NOT the checkout handler.
 * A real merchant derives these lines, price, benefits, reservation and command
 * from its catalog/order database. This fixture stores that immutable approval. */
export async function persistQuote(pool:Pool,scope:Scope,actorId:string,customerId:string,approved:CheckoutInput,
  account:ProviderAccount,pack?:PackConfig) {
  if(approved.mode==="subscription") throw Error("fixture cannot approve subscription checkout");
  const identity:CustomerSource=approved.customer?{customer:approved.customer}:{customerId:approved.customerId};
  const amount=pack?.amountMinor??approved.amountMinor,currency=pack?.currency??approved.currency;
  const terms:Record<string,unknown>={quoteVersion:approved.order.revision};
  if(approved.mode==="credits") {
    terms.units=String(pack?.creditAmount??approved.creditAmount);
    terms.reverseUnits=pack?.reversalPolicy!=="retain";
    if(approved.packId) terms.packId=approved.packId;
  } else {
    if(approved.features!==undefined) terms.features=approved.features;
    if(approved.order.lineItems) {
      terms.lineItems=approved.order.lineItems.map(l=>({...l,unitAmountMinor:String(l.unitAmountMinor),discountMinor:String(l.discountMinor),taxMinor:String(l.taxMinor)}));
      terms.shippingMinor=String(approved.order.shippingMinor);terms.shippingTaxMinor=String(approved.order.shippingTaxMinor);terms.allocationVersion=1;
    }
  }
  const commandKey=approved.idempotencyKey??approved.idempotencyHeader??"order:"+createHash("sha256")
    .update(JSON.stringify([approved.order.reference,approved.order.revision])).digest("hex");
  // Store the complete effective approval. Never recreate it from the request,
  // default a missing benefit, or compare only the total after settlement.
  const intent={...approved,commandKey,presentation:approved.presentation??"hosted_page",
    approvedAmountMinor:String(amount),approvedCurrency:currency,approvedProvider:account,terms};
  await pool.query("INSERT INTO host_orders(reference,customer_id,project_id,environment,revision,amount_minor,currency,actor_id,identity,approval) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
    [approved.order.reference,customerId,scope.projectId,scope.environment,approved.order.revision,amount,currency,actorId,
      JSON.stringify(identity),JSON.stringify(intent)]);
}
/** Server-only authority for an independently authenticated principal. Re-read
 * persisted approval even on replay, before the SDK can create a session. */
export async function authorizeQuote(pool:Pool,principal:{actorId:string;identity:CustomerSource}&Scope,request:AuthorityRequest):Promise<AuthorityResult|null> {
  if(request.operation!=="checkout.create"||request.projectId!==principal.projectId||request.environment!==principal.environment||
      !isDeepStrictEqual(request.identity,principal.identity)) return null;
  const intent=request.intent as CheckoutInput;
  const {rows:[order]}=await pool.query("SELECT actor_id,identity,approval FROM host_orders WHERE reference=$1 AND project_id=$2 AND environment=$3 AND revision=$4",
    [intent.order.reference,principal.projectId,principal.environment,intent.order.revision]);
  if(!order||order.actor_id!==principal.actorId||!isDeepStrictEqual(order.identity,principal.identity)||
      !isDeepStrictEqual(order.approval,JSON.parse(JSON.stringify(intent)))) return null;
  return {...principal};
}
