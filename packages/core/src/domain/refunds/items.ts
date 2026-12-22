import { types } from "node:util";
import { RooqxError } from "../../foundation/errors";
import { assertNonNegativeStorageMinor } from "../../foundation/money";

/** A merchant-approved quantity of an immutable checkout line. */
export interface ReturnItem { readonly lineId:string; readonly quantity:number }
interface LineShare extends ReturnItem { grossMinor:string; discountMinor:string; taxMinor:string }
interface Allocation { version:1; lines:LineShare[]; shippingMinor:string; shippingTaxMinor:string }
type History = {status:string;allocation:unknown;amount_minor:string};
function invalid():never { throw new RooqxError("VALIDATION_ERROR"); }
function record(v:unknown):Record<string,unknown> {
  if(!v || typeof v!=="object" || types.isProxy(v) || Object.getPrototypeOf(v)!==Object.prototype) invalid();
  return v as Record<string,unknown>;
}
function minor(v:unknown):bigint {
  if(typeof v!=="string" || !/^(0|[1-9][0-9]{0,18})$/.test(v)) invalid();
  return assertNonNegativeStorageMinor(BigInt(v));
}
/** Snapshot and sort the approved return intent. Duplicate line IDs are invalid. */
export function normalizeItems(value:unknown):ReturnItem[] {
  if(!Array.isArray(value) || types.isProxy(value) || value.length>200 ||
    Reflect.ownKeys(value).length!==value.length+1) invalid();
  const result:ReturnItem[]=[], ids=new Set<string>();
  for(let i=0;i<value.length;i++){
    const descriptor=Object.getOwnPropertyDescriptor(value,i.toString());
    if(!descriptor || !("value" in descriptor)) invalid();
    const line=record(descriptor.value);
    if(Reflect.ownKeys(line).length!==2) invalid();
    const a=Object.getOwnPropertyDescriptor(line,"lineId"),b=Object.getOwnPropertyDescriptor(line,"quantity");
    if(!a || !b || !("value" in a) || !("value" in b)) invalid();
    const lineId:unknown=a.value,quantity:unknown=b.value;
    if(typeof lineId!=="string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(lineId) || ids.has(lineId) ||
      typeof quantity!=="number" || !Number.isSafeInteger(quantity) || quantity<=0) invalid();
    ids.add(lineId);result.push({lineId,quantity});
  }
  return result.sort((a,b)=>a.lineId<b.lineId?-1:a.lineId>b.lineId?1:0);
}

/** Allocate against immutable approved components and all nonfailed history under the payment lock.
 * undefined items means all remaining components, including shipping. Explicit items never imply shipping.
 */
export function allocateItems(terms:unknown,principal:bigint,history:readonly History[],items:readonly ReturnItem[]|undefined,
  shipping:bigint,shippingTax:bigint):{amount:bigint;allocation:Allocation} {
  const quote=record(terms);
  if(!Array.isArray(quote.lineItems) || !quote.lineItems.length) invalid();
  const original=new Map<string,{quantity:bigint;gross:bigint;discount:bigint;tax:bigint}>();
  const totalShipping=minor(quote.shippingMinor),totalShippingTax=minor(quote.shippingTaxMinor);
  let total=totalShipping+totalShippingTax;
  for(const entry of quote.lineItems){
    const line=record(entry);
    const {lineId,quantity}=normalizeItems([{lineId:line.lineId,quantity:line.quantity}])[0]!;
    const n=BigInt(quantity),gross=minor(line.unitAmountMinor)*n,discount=minor(line.discountMinor),tax=minor(line.taxMinor);
    if(original.has(lineId) || discount>gross) invalid();
    original.set(lineId,{quantity:n,gross,discount,tax});total+=gross-discount+tax;
  }
  if(total!==principal) invalid();
  const allocated=new Map<string,{quantity:bigint;gross:bigint;discount:bigint;tax:bigint}>();
  const pending=new Set<string>();
  let usedShipping=0n,usedShippingTax=0n;
  for(const row of history){
    if(row.status==="failed") continue;
    if(row.status==="reversed" || !row.allocation) invalid();
    const saved=record(row.allocation);
    if(saved.version!==1 || !Array.isArray(saved.lines)) invalid();
    const seen=new Set<string>();
    let amount=minor(saved.shippingMinor)+minor(saved.shippingTaxMinor);
    usedShipping+=minor(saved.shippingMinor);usedShippingTax+=minor(saved.shippingTaxMinor);
    for(const value of saved.lines){
      const line=record(value), {lineId,quantity}=normalizeItems([{lineId:line.lineId,quantity:line.quantity}])[0]!;
      if(seen.has(lineId) || !original.has(lineId)) invalid();
      seen.add(lineId);
      const gross=minor(line.grossMinor),discount=minor(line.discountMinor),tax=minor(line.taxMinor);
      const prior=allocated.get(lineId)??{quantity:0n,gross:0n,discount:0n,tax:0n};
      allocated.set(lineId,{quantity:prior.quantity+BigInt(quantity),gross:prior.gross+gross,discount:prior.discount+discount,tax:prior.tax+tax});
      amount+=gross-discount+tax;
      if(row.status!=="succeeded") pending.add(lineId);
    }
    if(amount!==minor(row.amount_minor)) invalid();
  }
  if(usedShipping>totalShipping || usedShippingTax>totalShippingTax) invalid();
  for(const [key,prior] of allocated){
    const line=original.get(key)!;
    if(prior.quantity>line.quantity || prior.gross!==line.gross*prior.quantity/line.quantity ||
      prior.discount!==line.discount*prior.quantity/line.quantity || prior.tax!==line.tax*prior.quantity/line.quantity) invalid();
  }
  const requested=items??[...original].map(([lineId,line])=>({lineId,quantity:Number(line.quantity-(allocated.get(lineId)?.quantity??0n))})).filter(l=>l.quantity>0);
  const ship=items===undefined?totalShipping-usedShipping:shipping;
  const shipTax=items===undefined?totalShippingTax-usedShippingTax:shippingTax;
  if(ship<0n || shipTax<0n || ship+usedShipping>totalShipping || shipTax+usedShippingTax>totalShippingTax) invalid();
  let amount=ship+shipTax;
  const lines:LineShare[]=[];
  for(const item of requested){
    const line=original.get(item.lineId);
    if(!line || pending.has(item.lineId)) invalid();
    const prior=allocated.get(item.lineId)??{quantity:0n,gross:0n,discount:0n,tax:0n};
    const quantity=prior.quantity+BigInt(item.quantity);
    if(quantity>line.quantity) invalid();
    // Cumulative integer shares keep the last unit's residual even after non-divisible discounts.
    const gross=line.gross*quantity/line.quantity-prior.gross;
    const discount=line.discount*quantity/line.quantity-prior.discount;
    const tax=line.tax*quantity/line.quantity-prior.tax;
    amount+=gross-discount+tax;
    lines.push({...item,grossMinor:gross.toString(),discountMinor:discount.toString(),taxMinor:tax.toString()});
  }
  if(amount<=0n) invalid();
  return {amount,allocation:{version:1,lines,shippingMinor:ship.toString(),shippingTaxMinor:shipTax.toString()}};
}
