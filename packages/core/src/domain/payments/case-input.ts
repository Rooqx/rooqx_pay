import { z } from "zod";
import { RooqxError } from "../../foundation/errors";

const id=z.string().uuid();
const opaque=z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/u);
const money=z.bigint().positive().max(9223372036854775807n);
/** Exact authorized payment owner. No provider metadata may select this scope. */
export const caseScopeSchema=z.object({projectId:id,environment:z.enum(["test","live"]),customerId:id,paymentId:id}).strict();
export type CaseScope=z.infer<typeof caseScopeSchema>;
/** A verified lookup or audited operator import; notifications supply no adjustment authority. */
export const caseEvidenceSchema=z.object({
  providerId:opaque,revision:z.string().regex(/^(0|[1-9][0-9]{0,18})$/),
  kind:z.enum(["dispute","chargeback","external_refund"]),state:z.enum(["open","won","lost","review"]),
  accountId:id,merchantRef:opaque,provider:z.enum(["stripe","paystack","flutterwave"]),
  captureId:opaque,amountMinor:money,currency:z.string().regex(/^[A-Z]{3}$/),
  source:z.enum(["lookup","operator"]),evidenceRef:opaque,verifiedAt:z.date(),
  assignedTo:opaque,deadline:z.date(),nextCheck:z.date(),actorRef:opaque,destination:opaque,
  resolution:opaque.nullable(),reviewed:z.boolean().default(false),
  localRefundId:id.optional(),refundReference:opaque.optional(),
  lease:z.object({owner:id,generation:z.string().regex(/^(0|[1-9][0-9]{0,18})$/)}).strict().optional()
}).strict();
export type CaseEvidence=z.input<typeof caseEvidenceSchema>;
export type NormalizedCaseEvidence=z.output<typeof caseEvidenceSchema>;
/** Validate without leaking rejected identifiers, provider payloads or evidence into errors. */
export function parseCaseInput<T>(schema:z.ZodType<T>,input:unknown):T {
  const parsed=schema.safeParse(input);
  if(!parsed.success) throw new RooqxError("VALIDATION_ERROR");
  return structuredClone(parsed.data);
}

/** Reviewed local disposition of surplus/internal evidence; never a money movement instruction. */
export const caseResolutionSchema=z.object({revision:z.string().regex(/^(0|[1-9][0-9]{0,18})$/),
  disposition:z.enum(["accepted_no_fulfillment","reviewed_no_change"]),reason:opaque,evidenceRef:opaque,
  actorRef:opaque,destination:opaque}).strict();
export type CaseResolution=z.infer<typeof caseResolutionSchema>;
