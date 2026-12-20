import { z } from "zod";
import type { ProviderResult, ProviderScope } from "../../infra/providers/contract";
import type { MerchantBinding } from "../../infra/vault/eligibility";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_:.\-]{0,127}$/);
const instant = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const hintSchema = z.object({
  schemaVersion: z.literal(1), source: z.literal("verified_webhook"),
  provider: z.enum(["stripe", "paystack", "flutterwave"]), merchantRef: id,
  environment: z.enum(["test", "live"]), apiVersion: id,
  resource: z.enum(["payment", "refund", "subscription", "plan", "adjustment"]),
  reference: id, observedAt: instant, effectiveAt: instant,
  webhookVersion: id.optional(),
  ids: z.partialRecord(z.enum(["payment", "charge", "intent", "session", "subscription", "item", "invoice",
    "refund", "plan", "adjustment", "customer", "event", "transaction"]), id),
});
const unsupportedSchema = z.object({ kind: z.literal("unsupported"), scope: z.object({ provider: z.enum(["stripe", "paystack", "flutterwave"]),
  environment: z.enum(["test", "live"]), merchantRef: id, apiVersion: id }), webhookVersion: id, effectiveAt: instant });
const deliverySchema = z.object({ eventId: id, effectiveAt: instant, webhookVersion: id,
  merchantRef: id, environment: z.enum(["test", "live"]) });

/** Only lookup identities survive intake; notification outcomes and financial claims are never instructions. */
export type LookupHint = z.infer<typeof hintSchema>;
/** Versioned minimal evidence persisted without payment details, raw input or headers. */
export const envelopeSchema = z.object({
  version: z.literal(1), provider: z.enum(["stripe", "paystack", "flutterwave"]),
  merchantRef: id, apiVersion: id, eventId: id.nullable(),
  effectiveAt: instant.nullable(), webhookVersion: id.nullable(),
  hints: z.array(hintSchema).max(1), review: z.boolean(), classification: z.literal("unsupported").optional(),
});
export type InboxEnvelope = z.infer<typeof envelopeSchema>;

/** Stripe alone currently supplies a reliable delivery ID separately from resource IDs. */
export function normalize(binding: MerchantBinding, scope: ProviderScope, result: ProviderResult): InboxEnvelope | undefined {
  if (scope.provider !== binding.provider || scope.environment !== binding.environment || scope.merchantRef !== binding.merchantRef) return;
  if (result.observations.some(o => o.outcome === "mismatch")) return;
  const hints = z.array(hintSchema).max(1).safeParse(result.observations);
  if (!hints.success || hints.data.some(h => h.provider !== scope.provider || h.environment !== scope.environment ||
      h.merchantRef !== scope.merchantRef || h.apiVersion !== scope.apiVersion)) return;
  const delivery = deliverySchema.safeParse("delivery" in result ? result.delivery : undefined);
  if (delivery.success && (scope.provider !== "stripe" || delivery.data.merchantRef !== scope.merchantRef ||
      delivery.data.environment !== scope.environment || hints.data.some(h => h.ids.event !== delivery.data.eventId))) return;
  if ("delivery" in result && !delivery.success) return;
  if (!hints.data.length) {
    // Only an explicit authenticated classification can admit empty evidence.
    const unsupported = unsupportedSchema.safeParse(result.webhookIntake);
    if (!unsupported.success || unsupported.data.scope.provider !== scope.provider ||
        unsupported.data.scope.environment !== scope.environment || unsupported.data.scope.merchantRef !== scope.merchantRef ||
        unsupported.data.scope.apiVersion !== scope.apiVersion || scope.provider === "flutterwave" ||
        (scope.provider === "stripe" && (!delivery.success || delivery.data.effectiveAt !== unsupported.data.effectiveAt ||
          delivery.data.webhookVersion !== unsupported.data.webhookVersion))) return;
    return envelopeSchema.parse({ version: 1, provider: scope.provider, merchantRef: scope.merchantRef,
      apiVersion: scope.apiVersion, eventId: delivery.success ? delivery.data.eventId : null,
      effectiveAt: unsupported.data.effectiveAt, webhookVersion: unsupported.data.webhookVersion, hints: [],
      review: true, classification: "unsupported" });
  }
  if (result.webhookIntake?.kind === "unsupported") return;
  return envelopeSchema.parse({ version: 1, provider: scope.provider, merchantRef: scope.merchantRef,
    apiVersion: scope.apiVersion, eventId: delivery.success ? delivery.data.eventId : null,
    effectiveAt: delivery.success ? delivery.data.effectiveAt : hints.data[0]?.effectiveAt ?? null,
    webhookVersion: delivery.success ? delivery.data.webhookVersion : hints.data[0]?.webhookVersion ?? null,
    hints: hints.data, review: result.webhookIntake?.kind !== "lookup" && result.reviewRequired === true });
}
