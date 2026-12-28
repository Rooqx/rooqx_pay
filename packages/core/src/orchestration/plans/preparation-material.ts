import type { Selectable } from "kysely";
import { RooqxError } from "../../foundation/errors";
import { decodePgInt8 } from "../../infra/database/codecs";
import type { IdempotencyKeysTable, PlanPreparationsTable } from "../../infra/database/schema";
import { assertUuidV7 } from "../../infra/database/uuid";
import { hashIntent, resolveBusinessKey } from "../idempotency/intent";
import { planReservationCommand, PLAN_RESERVATION_KIND, snapshotReservationApproval,
  type NewPlanTerms, type PlanPredecessor, type PlanReservationApproval, type PlanReservationScope } from "./reservation-intent";

export type PreparationRow = Selectable<PlanPreparationsTable> & {readonly product_revision_exact: string};
export type ReservationRow = Selectable<IdempotencyKeysTable>;

/** Immutable business facts, not a lease, approval, send instruction or provider plan. */
export interface PreparedPlanRevision {
  readonly preparationId: string;
  readonly commandId: string;
  readonly predecessor: PlanPredecessor | null;
  readonly terms: NewPlanTerms;
}

function invalid(): never { throw new RooqxError("VALIDATION_ERROR"); }

/** Check the actual command row, not a submitted UUID, digest or lease in isolation. */
export function matchesReservation(row: ReservationRow, approved: PlanReservationApproval): boolean {
  const command = planReservationCommand(approved);
  return row.project_id === command.projectId && row.environment === command.environment &&
    row.owner_scope === command.ownerScope && row.operation_kind === PLAN_RESERVATION_KIND &&
    row.business_key === resolveBusinessKey(command.keys) && row.hash_version === 1 &&
    row.request_hash === hashIntent(command.intent, row.hash_version);
}

export function locallyClaimed(row: ReservationRow): boolean {
  return row.state === "claimed" && row.resource_id === null && row.outcome === null;
}

/** Reconstruct through the existing strict business validator. Stored metadata and JSON are
 * untrusted. Opaque validation-only labels below are never stored, checked as approval or used
 * for authority; the recovery caller must independently authenticate and authorize first.
 */
export function decodePreparation(row: PreparationRow, command: ReservationRow,
  scope: PlanReservationScope): PreparedPlanRevision {
  const preparationId = assertUuidV7(row.id);
  const commandId = assertUuidV7(row.command_id);
  if (preparationId === commandId || commandId !== command.id ||
      row.project_id !== scope.projectId || row.environment !== scope.environment ||
      row.account_id !== scope.accountId || row.command_owner_scope !== scope.accountId ||
      row.operation_kind !== PLAN_RESERVATION_KIND || row.installation_id !== scope.installationId ||
      row.provider !== scope.provider || row.format_version !== 1 || row.hash_version !== command.hash_version ||
      row.hash_version !== 1 || row.request_hash !== command.request_hash ||
      !(row.created_at instanceof Date) || !Number.isFinite(row.created_at.getTime()) ||
      (row.predecessor_id === null) !== (row.predecessor_revision === null)) invalid();
  if (row.predecessor_id === null ? row.revision !== 1 :
    row.predecessor_revision === null || row.predecessor_revision !== row.revision - 1 || row.predecessor_id === preparationId) invalid();
  // PostgreSQL JSONB can contain exact decimals that JS would round to an integer.
  // Read the database's text projection as well; reject any lossy numeric decode,
  // even if rounded data would happen to reproduce the approved digest.
  if (typeof row.product_revision_exact !== "string" || row.product_revision_exact.length > 1024) invalid();
  const revisionValue: unknown = JSON.parse(row.product_revision_exact);
  if (revisionValue !== row.product_revision ||
      (typeof revisionValue === "number" && (!Number.isSafeInteger(revisionValue) || revisionValue <= 0 ||
       String(revisionValue) !== row.product_revision_exact)) ||
      (typeof revisionValue !== "string" && typeof revisionValue !== "number")) invalid();
  const request = {planKey: row.plan_key, approvalRef: "material-validation-only"};
  const validated = snapshotReservationApproval({...request, scope, approvalVersion: "material-validation-only",
    expiresAtMs: 1, predecessor: row.predecessor_id === null ? null :
      {revisionId: row.predecessor_id, revision: row.predecessor_revision},
    terms: {planKey: row.plan_key, revision: row.revision, amountMinor: decodePgInt8(row.amount_minor),
      currency: row.currency, interval: row.billing_interval, productRevision: revisionValue, features: row.features}},
  scope, request);
  // A corrupted reorder must not silently normalize a supposedly canonical durable snapshot.
  if (!Array.isArray(row.features) || row.features.length !== validated.terms.features.length ||
      row.features.some((feature, i) => feature !== validated.terms.features[i]) ||
      !matchesReservation(command, validated)) invalid();
  return Object.freeze({preparationId, commandId, predecessor: validated.predecessor, terms: validated.terms});
}
