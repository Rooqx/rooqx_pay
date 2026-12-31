import { z } from "zod";
import { decimalToken, opaqueId } from "../contract";

// Endpoint snapshots are deliberately narrow: fields unrelated to financial evidence are discarded.
export const integer = decimalToken.pipe(z.string().regex(/^(0|[1-9][0-9]*)$/));
export const timestamp = integer.transform(s => Number(s) * 1000).pipe(z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER));
export const metadata = z.object({ reference: z.string().optional(), operation_id: z.string().optional(), plan_revision: z.string().optional() });
const base = { id: opaqueId, created: timestamp, livemode: z.boolean().optional(), metadata };
const money = { currency: z.string().regex(/^[a-z]{3}$/), amount: integer };
export const refund = z.object({ ...base, ...money, object: z.literal("refund"),
  failure_balance_transaction: z.union([z.string(), z.object({object:z.literal("balance_transaction"),id:z.string()})])
    .nullable().optional(), status: z.string(), charge: opaqueId, payment_intent: opaqueId.nullable() });
export const charge = z.object({ ...base, ...money, object: z.literal("charge"), livemode: z.boolean(), amount_captured: integer,
  paid: z.boolean(), captured: z.boolean(), status: z.string(), payment_intent: opaqueId, customer: opaqueId.nullable().optional(),
  balance_transaction: z.union([opaqueId, z.object({ object: z.literal("balance_transaction"), id: opaqueId, fee: integer, currency: z.string().regex(/^[a-z]{3}$/) })]).nullable().optional() });
export const intent = z.object({ ...base, ...money, object: z.literal("payment_intent"), livemode: z.boolean(), status: z.string(), amount_received: integer, customer: opaqueId.nullable().optional(),
  latest_charge: z.union([charge, opaqueId]).nullable() });
export const session = z.object({ ...base, object: z.literal("checkout.session"), livemode: z.boolean(), mode: z.enum(["payment", "subscription"]),
  expires_at: timestamp.optional(), client_reference_id: z.string().nullable(), currency: z.string().nullable(), amount_total: integer.nullable(), status: z.string(),
  payment_status: z.string(), payment_intent: z.union([intent, opaqueId]).nullable(), subscription: opaqueId.nullable(),
  invoice: opaqueId.nullable(), customer: opaqueId.nullable(), url: z.string().nullable() });
export const price = z.object({ id: opaqueId, object: z.literal("price"), livemode: z.boolean(), metadata, currency: z.string(), unit_amount: integer,
  recurring: z.object({ interval: z.enum(["day", "week", "month", "year"]), interval_count: integer }), product: opaqueId, active: z.boolean() });
export const invoice = z.object({ id: opaqueId, object: z.literal("invoice"), livemode: z.boolean(), created: timestamp, customer: opaqueId,
  status: z.string(), currency: z.string(), amount_paid: integer, amount_due: integer, billing_reason: z.string().nullable(),
  parent: z.object({ type: z.literal("subscription_details"), subscription_details: z.object({ subscription: opaqueId, metadata }).nullable() }).nullable(),
  lines: z.object({ has_more: z.boolean(), data: z.array(z.object({ amount: integer, currency: z.string(), invoice: opaqueId.nullable().optional(), livemode: z.boolean().optional(),
    quantity: integer.nullable().optional(), pricing: z.object({ type: z.literal("price_details"), price_details: z.object({ price: opaqueId, product: opaqueId }) }).nullable().optional(),
    period: z.object({ start: timestamp, end: timestamp }),
    parent: z.object({ type: z.literal("subscription_item_details"), subscription_item_details: z.object({ subscription_item: opaqueId, proration: z.boolean() }) }) })) }).optional(),
  payments: z.object({ has_more: z.boolean(), data: z.array(z.object({ object: z.literal("invoice_payment"), id: opaqueId, status: z.string(), invoice: opaqueId, livemode: z.boolean(), currency: z.string(),
    amount_requested: integer, status_transitions: z.object({ paid_at: timestamp.nullable() }),
    amount_paid: integer.nullable(), payment: z.object({ type: z.string(), payment_intent: opaqueId.optional() }) })) }).optional() });
export const subscription = z.object({ ...base, object: z.literal("subscription"), livemode: z.boolean(), status: z.string(), customer: opaqueId,
  trial_end: timestamp.nullable(), cancel_at_period_end: z.boolean(), latest_invoice: z.union([invoice, opaqueId]).nullable(),
  items: z.object({ has_more: z.boolean(), data: z.array(z.object({ object: z.literal("subscription_item"), id: opaqueId,
    subscription: opaqueId, current_period_start: timestamp, current_period_end: timestamp, quantity: integer, price })) }) });
export const dispute = z.object({ id: opaqueId, object: z.literal("dispute"), created: timestamp, livemode: z.boolean(), ...money,
  charge: opaqueId, payment_intent: opaqueId.nullable(), status: z.string(), evidence_details: z.object({ due_by: timestamp.nullable() }) });
export const event = z.object({ id: opaqueId, object: z.literal("event"), created: timestamp, livemode: z.boolean(), account: opaqueId.optional(),
  api_version: z.string().nullable(), type: z.string(), data: z.object({ object: z.unknown() }) });
export const account = z.object({ id: opaqueId, object: z.literal("account"), country: z.string(), charges_enabled: z.boolean() });
