import { z } from "zod";
import { decimalToken, opaqueId } from "../contract";

// V3 numeric IDs may exceed safe JS integers in response bodies. The path
// endpoints have separate documented int32 limits; never coerce response IDs.
export const numericId = opaqueId.pipe(z.string().regex(/^[1-9][0-9]{0,127}$/));
const text = z.string().min(1).max(512);
export const status = z.string().min(1).max(128);
export const envelope = <T extends z.ZodType>(data: T) => z.object({ status: z.literal("success"), data });
export const checkout = envelope(z.object({ link: z.string().max(2048) }));
export const transaction = envelope(z.object({
  id: numericId, tx_ref: text, flw_ref: text, account_id: numericId,
  amount: decimalToken, currency: text, status, payment_type: text,
  customer: z.object({ id: numericId, email: text }),
  mode: z.enum(["test", "live"]).optional(),
}));
export const refund = envelope(z.object({
  id: numericId, account_id: numericId, flw_ref: text, amount_refunded: decimalToken, status,
  transaction_id: numericId.optional(), currency: text.optional(),
  mode: z.enum(["test", "live"]).optional(),
}));
// V3 plan and subscription references omit account/mode, and the subscription
// reference also omits currency. If the provider supplies them, keep them for
// correlation rather than silently stripping a conflicting scope.
const optionalPlanScope = {
  account_id: numericId.optional(),
  mode: z.enum(["test", "live"]).optional(),
};
export const plan = envelope(z.object({
  ...optionalPlanScope,
  id: numericId, name: text, amount: decimalToken, currency: text, interval: text, status,
  duration: decimalToken,
}));
export const subscription = z.object({
  ...optionalPlanScope, currency: text.optional(),
  id: numericId, amount: decimalToken, plan: numericId, status,
  customer: z.object({ id: numericId, customer_email: text }),
});
export const subscriptionList = envelope(z.array(subscription)).extend({
  meta: z.object({ page_info: z.object({
    total: decimalToken, current_page: decimalToken, total_pages: decimalToken,
  }) }),
});
export const cancellation = envelope(subscription);
// The v3 refund callback is a bare PascalCase object, unlike the charge
// and subscription notification envelopes. V4 refund.completed is not admitted.
export const webhook = z.union([
  z.object({
    event: z.literal("charge.completed"),
    data: z.object({
      id: numericId, account_id: numericId.optional(), tx_ref: text,
      status: status.optional(), amount: decimalToken.optional(), currency: text.optional(),
      mode: z.enum(["test", "live"]).optional(),
    }),
  }).transform(({ data }) => ({ kind: "payment" as const, ...data })),
  z.object({
    id: numericId, AccountId: numericId, TransactionId: numericId, FlwRef: text,
    AmountRefunded: decimalToken, status, mode: z.enum(["test", "live"]).optional(),
  }).transform(data => ({ kind: "refund" as const, id: data.id, account_id: data.AccountId,
    charge: data.TransactionId, flw_ref: data.FlwRef, amount: data.AmountRefunded, mode: data.mode })),
  z.object({
    event: z.literal("subscription.cancelled"),
    data: z.object({
      id: numericId.optional(), customer: z.object({ email: text }), plan: z.object({ id: numericId }),
      amount: decimalToken, currency: text, status, account_id: numericId.optional(),
      mode: z.enum(["test", "live"]).optional(),
    }),
  }).transform(({ data }) => ({ kind: "subscription" as const, ...data })),
]);
