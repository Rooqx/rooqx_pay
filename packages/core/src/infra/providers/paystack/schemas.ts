import { z } from "zod";
import { decimalToken, opaqueId } from "../contract";

/** Wire schemas for the unversioned Paystack REST API, reviewed 2026-12-20. */
export const code = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
export const integration = opaqueId;
export const domain = z.enum(["test", "live"]);
export const currency = z.enum(["NGN", "USD", "GHS", "ZAR", "KES", "XOF"]);
export const status = z.string().min(1).max(128);
const timestamp = z.string().datetime({ offset: true });
export const envelope = <T>(data: z.ZodType<T>) => z.object({ status: z.literal(true), data }).transform(x => x.data);
export const initialized = envelope(z.object({ reference: code, authorization_url: z.string().max(2048), access_code: code }));
export const payment = envelope(z.object({
  id: opaqueId, domain, reference: code, currency, amount: decimalToken, status,
  channel: status, integration: integration.optional(), paid_at: timestamp.nullish(),
  customer: z.object({customer_code: code}).optional()
}));
export const refund = z.object({
  id: opaqueId, reference: code, integration, domain, currency, amount: decimalToken, status, dispute: opaqueId.nullish(),
  transaction: z.union([opaqueId, z.object({ id: opaqueId, domain, currency, reference: code.optional() })])
});
export const refundReply = envelope(refund);
// Require an unambiguous complete page, not merely the first matching amount.
export const refundList = z.object({
  status: z.literal(true), data: z.array(refund).max(100),
  meta: z.object({ total: decimalToken, pageCount: decimalToken, page: decimalToken })
});
export const planCode = z.string().regex(/^PLN_[A-Za-z0-9_-]{1,120}$/);
export const subscriptionCode = z.string().regex(/^SUB_[A-Za-z0-9_-]{1,120}$/);
export const invoiceCode = z.string().regex(/^INV_[A-Za-z0-9_-]{1,120}$/);
export const customerCode = z.string().regex(/^CUS_[A-Za-z0-9_-]{1,120}$/);
export const interval = z.enum(["daily", "weekly", "monthly", "quarterly", "biannually", "annually"]);
export const plan = z.object({ plan_code: planCode, integration: integration.optional(), domain, currency, amount: decimalToken, interval });
export const planReply = envelope(plan.extend({ integration, name: z.string().max(128) }));
export const subscription = z.object({
  subscription_code: subscriptionCode, integration, domain, status, amount: decimalToken,
  start: decimalToken.refine(t => /^[0-9]{1,12}$/.test(t)).optional(), next_payment_date: timestamp.nullish(),
  plan, customer: z.object({ customer_code: customerCode, domain, integration }),
  email_token: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/).optional()
});
export const subscriptionReply = envelope(subscription);
export const accepted = z.object({ status: z.literal(true) });
export const webhook = z.object({ event: status, data: z.unknown() });

/** Bank IDs, not bank codes, are used by the needs-attention endpoint. */
export const banks = envelope(z.array(z.object({
  id: opaqueId, name: z.string().min(1).max(128), country: z.literal("Nigeria"), currency: z.literal("NGN"),
  active: z.boolean(), is_deleted: z.boolean()
})).max(100));
export const disputes = z.object({
  status: z.literal(true), data: z.array(z.object({
    id: opaqueId, domain, status, integration: integration.optional(),
    transaction: z.object({ id: opaqueId, domain, reference: code, amount: decimalToken, currency })
  })).max(100),
  meta: z.object({ page: decimalToken, pageCount: decimalToken, total: decimalToken })
});
