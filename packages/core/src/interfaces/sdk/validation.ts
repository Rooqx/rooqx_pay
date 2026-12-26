import { types } from "node:util";
import { z } from "zod";
import { RooqxError } from "../../foundation/errors";
import { isSupportedCurrency } from "../../foundation/money";
import { assertUuidV7 } from "../../infra/database/uuid";
import { resolveBusinessKey } from "../../orchestration/idempotency/intent";

export const invalid = ():never => { throw new RooqxError("VALIDATION_ERROR"); };
export const unsupported = ():never => { throw new RooqxError("UNSUPPORTED_CAPABILITY"); };

// Bound copying before any schema coercion; never invoke caller accessors or serialize arbitrary objects.
export function snapshot(value:unknown, depth=0, budget={remaining:100_000}):unknown {
  if (--budget.remaining<0 || depth>8 || types.isProxy(value)) return invalid();
  if (typeof value==="string") {
    if ((budget.remaining-=Buffer.byteLength(value))<0 || value.length>2048 || /[\x00-\x1f\x7f]/.test(value)) return invalid();
    return value;
  }
  if (value===null || typeof value==="boolean" || (typeof value==="number" && Number.isSafeInteger(value) && !Object.is(value,-0))) return value;
  if (types.isDate(value)) {
    const time=Date.prototype.getTime.call(value);
    return Number.isFinite(time)?new Date(time):invalid();
  }
  if (typeof value!=="object" || value===null || Object.getOwnPropertySymbols(value).length) return invalid();
  if (Array.isArray(value)) {
    if (value.length>200 || Object.getOwnPropertyNames(value).length!==value.length+1) return invalid();
    return Array.from({length:value.length},(_,i)=>{
      const d=Object.getOwnPropertyDescriptor(value,String(i));
      if (!d || !("value" in d)) return invalid();
      return snapshot(d.value,depth+1,budget);
    });
  }
  if (Object.getPrototypeOf(value)!==Object.prototype || Object.keys(value).length>40) return invalid();
  const result:Record<string,unknown>={};
  for (const key of Object.getOwnPropertyNames(value)) {
    const d=Object.getOwnPropertyDescriptor(value,key);
    if (!d?.enumerable || !("value" in d) || ["__proto__","prototype","constructor"].includes(key) || key.length>128) return invalid();
    if (d.value!==undefined) result[key]=snapshot(d.value,depth+1,budget);
  }
  return result;
}
export function parse<T>(schema:z.ZodType<T>,value:unknown):T {
  const parsed=schema.safeParse(snapshot(value));
  return parsed.success?parsed.data:invalid();
}
export const uuid=z.string().refine(v=>{ try {assertUuidV7(v);return true;} catch {return false;} });
export const opaque=z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
export const reason=z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);
export const positive=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const nonnegative=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const provider=z.enum(["stripe","paystack","flutterwave"]);
export const currency=z.string().refine(isSupportedCurrency);
export const keys={idempotencyKey:opaque.optional(),idempotencyHeader:opaque.optional()};
export const customer={customerId:uuid};
const contact=z.strictObject({externalId:opaque,email:z.email().max(254)});
const identity={customerId:uuid.optional(),customer:contact.optional()};
const line=z.strictObject({lineId:opaque,sku:opaque.optional(),productRef:opaque.optional(),quantity:positive,
  unitAmountMinor:nonnegative,discountMinor:nonnegative,taxMinor:nonnegative}).refine(l=>!!(l.sku||l.productRef));
const order=z.strictObject({reference:opaque,revision:positive,reservationExpiresAt:z.date().optional(),
  lineItems:z.array(line).min(1).max(200).optional(),shippingMinor:nonnegative.optional(),shippingTaxMinor:nonnegative.optional()});
const base={...identity,...keys,order,provider:provider.optional(),presentation:z.enum(["hosted_page","redirect","custom"]).optional(),
  successUrl:z.string().max(512),cancelUrl:z.string().max(512),metadata:z.strictObject({correlationId:opaque.optional()}).optional()};
export const checkoutSchema=z.union([
  z.strictObject({...base,mode:z.literal("payment"),amountMinor:positive,currency,features:z.array(opaque).max(100).optional()}),
  z.strictObject({...base,mode:z.literal("credits"),packId:opaque}),
  z.strictObject({...base,mode:z.literal("credits"),amountMinor:positive,currency,creditAmount:positive}),
  z.strictObject({...base,mode:z.literal("subscription"),planId:opaque,trialDays:nonnegative.optional()})
]).refine(v=>(v.customerId===undefined)!==(v.customer===undefined));
export const sessionSchema=z.strictObject({...customer,sessionId:uuid,orderReference:opaque,orderRevision:positive});
export const creditSchema=z.strictObject({...customer,...keys,units:positive,reason});
export const grantSchema=creditSchema.extend({expiresAt:z.date().optional()});
export const page={cursor:z.string().max(128).optional(),limit:z.number().int().min(1).max(100).optional()};
export const customerPage=z.strictObject({...customer,...page});
export const trialSchema=z.strictObject({...customer,...keys,planId:opaque,days:positive.optional(),end:z.date().optional()}).refine(v=>!(v.days!==undefined&&v.end!==undefined));
export const subscriptionSchema=z.strictObject({...customer,subscriptionId:uuid});
export const extensionSchema=subscriptionSchema.extend({...keys,end:z.date(),reason});
export const cancelSchema=subscriptionSchema.extend({...keys,reason,mode:z.enum(["period_end","immediate"]).optional()});
export const paymentSchema=z.strictObject({...customer,paymentId:uuid});
export const refundSchema=paymentSchema.extend({...keys,reason,amountMinor:positive.optional(),revokeCredits:z.boolean().optional(),
  items:z.array(z.strictObject({lineId:opaque,quantity:positive})).min(1).max(200).optional(),shippingMinor:nonnegative.optional(),shippingTaxMinor:nonnegative.optional()
}).refine(v=>!!v.items || (v.shippingMinor===undefined && v.shippingTaxMinor===undefined));
export const refundGetSchema=paymentSchema.extend({refundId:uuid});
export const refundListSchema=paymentSchema.extend(page);
export function key(input:{idempotencyKey?:string|undefined;idempotencyHeader?:string|undefined},derived?:string) {
  // Explicit host order command IDs are allowed; derive only when no explicit source is supplied.
  return resolveBusinessKey({...(input.idempotencyKey===undefined?{}:{explicit:input.idempotencyKey}),
    ...(input.idempotencyHeader===undefined?{}:{header:input.idempotencyHeader}),
    ...(derived!==undefined && input.idempotencyKey===undefined && input.idempotencyHeader===undefined?{derived}:{})});
}
