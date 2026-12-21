import { z } from "zod";
import { RooqxError } from "../../foundation/errors";
import type { MerchantBinding } from "../../infra/vault/eligibility";
import type { CheckoutTx } from "../checkout/orders";
import { appendFact, type Payment } from "./records";

const routeSchema = z.object({
  method:z.enum(["card","bank_transfer","direct_debit","mobile_money"]),
  region:z.string().regex(/^[A-Z]{2}$/),
  apiVersion:z.string().regex(/^[A-Za-z0-9._-]{1,100}$/)
}).strict();
export type PaymentRoute = Readonly<z.infer<typeof routeSchema>>;
export function snapshotRoute(input:PaymentRoute):PaymentRoute {
  const parsed=routeSchema.safeParse(input);
  if(!parsed.success) throw new RooqxError("UNSUPPORTED_CAPABILITY");
  return parsed.data;
}
export function sameRoute(a:PaymentRoute,b:PaymentRoute) {
  return a.method===b.method && a.region===b.region && a.apiVersion===b.apiVersion;
}

const key=(p:Payment)=>JSON.stringify(["payment-route",1,p.id]);
const stored=z.object({attemptId:z.string(),provider:z.string(),merchantRef:z.string(),route:routeSchema}).strict();
type Identity=Pick<MerchantBinding,"provider"|"merchantRef">;

/** Only the original trusted checkout or first verified capture may append this fact. */
export async function originalRoute(tx:CheckoutTx,p:Payment,b:Identity):Promise<PaymentRoute|null> {
  const event=await tx.db.selectFrom("payment_events").select("facts")
    .where("project_id","=",p.project_id).where("environment","=",p.environment)
    .where("customer_id","=",p.customer_id).where("account_id","=",p.account_id)
    .where("payment_id","=",p.id).where("kind","=","payment_route").where("fact_key","=",key(p)).executeTakeFirst();
  const fact=stored.safeParse(event?.facts);
  if(!fact.success || fact.data.attemptId!==p.attempt_id || fact.data.provider!==b.provider ||
    fact.data.merchantRef!==b.merchantRef) return null;
  return fact.data.route;
}

export async function rememberRoute(tx:CheckoutTx,p:Payment,b:Identity,route:PaymentRoute,at:Date,source:"checkout"|"settlement") {
  const prior=await originalRoute(tx,p,b);
  if(prior) {
    if(!sameRoute(prior,route)) throw new RooqxError("UNSUPPORTED_CAPABILITY");
    return;
  }
  await appendFact(tx,p,{key:key(p),kind:"payment_route",source,at,correlationId:p.attempt_id,
    facts:{attemptId:p.attempt_id,provider:b.provider,merchantRef:b.merchantRef,route:snapshotRoute(route)}});
}
