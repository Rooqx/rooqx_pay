import type { RefundInput, RefundResult } from "@rooqx-pay/core/types";
import type { Order, Store } from "./store.ts";
import type { ReturnIntent } from "./return-intent.ts";

/** Merchant request admission is durable before any approval/SDK call. The
 * callbacks supplied by the real route are the independently installed
 * approval and public SDK; tests may supply explicitly labeled DTO doubles. */
export async function requestReturn(store:Store,order:Order,intent:ReturnIntent,
  approve:(input:RefundInput)=>Promise<boolean>,dispatch:(input:RefundInput)=>Promise<RefundResult>) {
  if(intent.orderId!==order.id)throw Error("return_conflict");
  const reserve=()=>store.prepareCustomerReturn(order,intent.id,intent.items,intent.shippingMinor,intent.previousId);
  const first=reserve();
  const recorded={replayed:first.replayed,awaitingApproval:false};
  // Once the SDK supplied a refund ID (or a terminal observation exists),
  // reconciliation is a read, not a new create request.
  if(first.state!=="reserved"||first.canCheck)return recorded;
  if(!await approve(first.input))return {...recorded,awaitingApproval:true};
  // Approval can wait. Recheck the same immutable reservation and review fence
  // before dispatch; core still owns authorization, idempotency and settlement.
  const current=reserve();
  if(current.state!=="reserved"||current.canCheck)return recorded;
  const result=await dispatch(current.input);
  if(store.observeRefund(intent.id,result)==="review")throw Error("return_review");
  return recorded;
}
