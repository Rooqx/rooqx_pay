import type { Selectable } from "kysely";
import { createHash } from "node:crypto";
import { types } from "node:util";
import { RooqxError } from "../../foundation/errors";
import { assertNonNegativeStorageMinor, assertPositivePrincipalMinor, isSupportedCurrency } from "../../foundation/money";
import { encodePgInt8 } from "../../infra/database/codecs";
import type { DatabaseSchema, JsonValue, OrderRevisionsTable } from "../../infra/database/schema";
import type { DatabaseTransaction } from "../../infra/database/transaction";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";
import type { CustomerRef } from "../customers";

export type CheckoutTx = DatabaseTransaction<DatabaseSchema>;
export type OrderScope = CustomerRef & { orderId: string };
export type SessionScope = OrderScope & { sessionId: string };

/** Rejects invalid trusted input with a library-owned error. */
export function invalid(): never { throw new RooqxError("VALIDATION_ERROR"); }
/** Copies a caller-owned date without retaining its mutable value or overridden methods. */
export function snapshotDate(value: Date): Date {
  if (!types.isDate(value)) invalid();
  const millis = Date.prototype.getTime.call(value);
  if (!Number.isFinite(millis)) invalid();
  return new Date(millis);
}

/** Owns and validates the authorized checkout scope before acquiring any database lock. */
export function snapshotSessionScope(input: SessionScope): SessionScope {
  const {projectId, environment, customerId, orderId, sessionId} = input;
  for (const id of [projectId, customerId, orderId, sessionId]) assertUuidV7(id);
  if (environment !== "test" && environment !== "live") invalid();
  return {projectId, environment, customerId, orderId, sessionId};
}

/** Maps the authorized scope to immutable database owner columns. */
export function scopeColumns(scope: CustomerRef) {
  return {project_id: scope.projectId, environment: scope.environment, customer_id: scope.customerId};
}

/** Locks the authorized customer before any purchase rows. */
export async function lockCustomer(tx: CheckoutTx, scope: CustomerRef): Promise<void> {
  assertUuidV7(scope.projectId);
  assertUuidV7(scope.customerId);
  if (scope.environment !== "test" && scope.environment !== "live") invalid();
  const row = await tx.db.selectFrom("customers").select("id").where("id", "=", scope.customerId)
    .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment).forUpdate().executeTakeFirst();
  if (!row) invalid();
}

/** Acquires customer then root order locks; caller must already authorize the scope. */
export async function lockOrder(tx: CheckoutTx, scope: OrderScope) {
  await lockCustomer(tx, scope);
  assertUuidV7(scope.orderId);
  const row = await tx.db.selectFrom("orders").selectAll()
    .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment)
    .where("customer_id", "=", scope.customerId).where("id", "=", scope.orderId).forUpdate().executeTakeFirst();
  if (!row) invalid();
  return row;
}

/** Acquires the complete checkout prefix of the canonical lock order. */
export async function lockCheckout(tx: CheckoutTx, scope: SessionScope) {
  const order = await lockOrder(tx, scope);
  assertUuidV7(scope.sessionId);
  const session = await tx.db.selectFrom("checkout_sessions").selectAll()
    .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment)
    .where("customer_id", "=", scope.customerId).where("order_id", "=", scope.orderId)
    .where("id", "=", scope.sessionId).forUpdate().executeTakeFirst();
  if (!session) invalid();
  const revision = await readRevision(tx, scope, session.revision_id);
  return {order, session, revision};
}

/** Reads a frozen revision only inside its authorized order. */
export async function readRevision(tx: CheckoutTx, scope: OrderScope, revisionId: string) {
  assertUuidV7(revisionId);
  const row = await tx.db.selectFrom("order_revisions").selectAll()
    .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment)
    .where("customer_id", "=", scope.customerId).where("order_id", "=", scope.orderId)
    .where("id", "=", revisionId).executeTakeFirst();
  if (!row) invalid();
  return row;
}

/** Checks fulfillment under the order lock. */
export async function hasReceipt(tx: CheckoutTx, scope: OrderScope): Promise<boolean> {
  return !!(await tx.db.selectFrom("purchase_receipts").select("id").where("project_id", "=", scope.projectId)
    .where("environment", "=", scope.environment).where("customer_id", "=", scope.customerId)
    .where("order_id", "=", scope.orderId).executeTakeFirst());
}

export interface ApprovedTerms {
  readonly mode: "payment" | "credits" | "subscription";
  readonly amountMinor: bigint;
  readonly currency: string;
  /** Server-approved JSON snapshot, including any store item breakdown. */
  readonly terms: {[key: string]: JsonValue};
  readonly reservationExpiresAt?: Date;
}

function canonical(value: JsonValue, depth = 0, budget = {remaining:100_000}): string {
  if (depth > 8 || --budget.remaining < 0 || types.isProxy(value)) invalid();
  if (typeof value === "string" && (budget.remaining -= value.length) < 0) invalid();
  if (typeof value === "string" && value.length > 512) invalid();
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" && Number.isSafeInteger(value) && !Object.is(value, -0)) return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (value.length > 200 || Object.getOwnPropertyNames(value).length !== value.length + 1 || Object.getOwnPropertySymbols(value).length !== 0) invalid();
    const entries: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, i);
      if (!descriptor || !("value" in descriptor)) invalid();
      entries.push(canonical(descriptor.value as JsonValue, depth + 1, budget));
    }
    return "[" + entries.join(",") + "]";
  }
  if (typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) invalid();
  if (Object.keys(value).length > 40 || Object.getOwnPropertyNames(value).length !== Object.keys(value).length || Object.getOwnPropertySymbols(value).length !== 0) invalid();
  return "{" + Object.keys(value).sort().map(k => {
    if (["__proto__", "constructor", "prototype"].includes(k)) invalid();
    if ((budget.remaining -= k.length) < 0) invalid();
    const descriptor = Object.getOwnPropertyDescriptor(value, k);
    if (!descriptor || !("value" in descriptor)) invalid();
    return JSON.stringify(k) + ":" + canonical(descriptor.value as JsonValue, depth + 1, budget);
  }).join(",") + "}";
}

function exactMinor(value: JsonValue | undefined): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(value)) invalid();
  return assertNonNegativeStorageMinor(BigInt(value));
}

function onlyKeys(value: ApprovedTerms["terms"], allowed: readonly string[]): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) invalid();
}

function opaqueKey(value: JsonValue | undefined): boolean {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
}

function positiveVersion(value: JsonValue | undefined): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

const COMMON_KEYS = ["quoteDigest", "quoteVersion", "reservationId", "policyRef"] as const;
const MODE_KEYS = {
  payment: ["features", "productRef", "productRevision", "lineItems", "shippingMinor", "shippingTaxMinor",
    "allocationVersion", "fulfillmentPolicyRef"],
  credits: ["units", "expiresAt", "packId", "packRevision", "reverseUnits"],
  subscription: ["planId", "planKey", "planRevisionId", "planRevision", "trialDays", "features", "billingInterval", "productRevision"]
} as const;

function validateStoreTotal(terms: ApprovedTerms["terms"], total: bigint): void {
  if (terms.lineItems === undefined) {
    if (terms.shippingMinor !== undefined || terms.shippingTaxMinor !== undefined) invalid();
    return;
  }
  if (!Array.isArray(terms.lineItems) || !terms.lineItems.length) invalid();
  const ids = new Set<string>();
  let sum = exactMinor(terms.shippingMinor) + exactMinor(terms.shippingTaxMinor);
  for (const line of terms.lineItems) {
    if (!line || typeof line !== "object" || Array.isArray(line) ||
        typeof line.lineId !== "string" || !opaqueKey(line.lineId) || ids.has(line.lineId) ||
        !(opaqueKey(line.sku) || opaqueKey(line.productRef)) ||
        (line.sku !== undefined && !opaqueKey(line.sku)) ||
        (line.productRef !== undefined && !opaqueKey(line.productRef)) ||
        typeof line.quantity !== "number" || !Number.isSafeInteger(line.quantity) || line.quantity <= 0) invalid();
    onlyKeys(line, ["lineId", "sku", "productRef", "quantity", "unitAmountMinor", "discountMinor", "taxMinor"]);
    ids.add(line.lineId);
    const gross = exactMinor(line.unitAmountMinor) * BigInt(line.quantity);
    const discount = exactMinor(line.discountMinor);
    if (discount > gross) invalid();
    sum += gross - discount + exactMinor(line.taxMinor);
  }
  if (sum !== total) invalid();
}

/** Copies and validates approved terms before I/O; only necessary opaque business fields may enter immutable history. */
export function validateTerms(input: ApprovedTerms) {
  const {mode, amountMinor, currency, reservationExpiresAt: cutoff, terms: suppliedTerms} = input;
  if (cutoff !== undefined && !types.isDate(cutoff)) invalid();
  const reservationExpiresAt = cutoff === undefined ? null : new Date(Date.prototype.getTime.call(cutoff));
  assertPositivePrincipalMinor(amountMinor);
  if (!isSupportedCurrency(currency) || !["payment", "credits", "subscription"].includes(mode)) invalid();
  if (typeof suppliedTerms !== "object" || suppliedTerms === null || types.isProxy(suppliedTerms) || Array.isArray(suppliedTerms)) invalid();
  const json = canonical(suppliedTerms);
  if (json.length > 100_000) invalid();
  // Validate the serialized copy, not the caller's mutable object.
  const terms = JSON.parse(json) as ApprovedTerms["terms"];
  onlyKeys(terms, [...COMMON_KEYS, ...MODE_KEYS[mode]]);
  for (const key of ["quoteDigest", "reservationId", "policyRef", "productRef", "fulfillmentPolicyRef",
    "packId", "planId", "planKey", "planRevisionId"]) {
    if (terms[key] !== undefined && !opaqueKey(terms[key])) invalid();
  }
  for (const key of ["quoteVersion", "allocationVersion", "productRevision", "packRevision", "planRevision"]) {
    if (terms[key] !== undefined && !positiveVersion(terms[key]) && !opaqueKey(terms[key])) invalid();
  }
  if (mode === "payment") validateStoreTotal(terms, amountMinor);
  if (terms.features !== undefined && (!Array.isArray(terms.features) || terms.features.some(f => !opaqueKey(f)) ||
      new Set(terms.features).size !== terms.features.length)) invalid();
  if (mode === "subscription" && terms.billingInterval !== undefined &&
      !["day", "week", "month", "year"].includes(terms.billingInterval as string)) invalid();
  if (mode === "credits") {
    if (typeof terms.units !== "string" || !/^[1-9][0-9]{0,18}$/.test(terms.units)) invalid();
    assertPositivePrincipalMinor(BigInt(terms.units));
    if (terms.reverseUnits !== undefined && typeof terms.reverseUnits !== "boolean") invalid();
    if (terms.expiresAt !== undefined && terms.expiresAt !== null &&
      (typeof terms.expiresAt !== "string" || !Number.isFinite(Date.parse(terms.expiresAt)) ||
       new Date(terms.expiresAt).toISOString() !== terms.expiresAt)) invalid();
  }
  if (mode === "subscription" && terms.trialDays !== undefined &&
      (typeof terms.trialDays !== "number" || !Number.isSafeInteger(terms.trialDays) || terms.trialDays < 0)) invalid();
  if (reservationExpiresAt !== null && !Number.isFinite(reservationExpiresAt.getTime())) invalid();
  const hash = createHash("sha256").update(JSON.stringify([1, mode, amountMinor.toString(),
    currency, json, reservationExpiresAt?.toISOString() ?? null])).digest("hex");
  return {mode, amountMinor, currency, reservationExpiresAt, json, hash};
}

/** Refuses to use an internally inconsistent stored revision for dispatch or fulfillment. */
export function validateStoredRevision(revision: Selectable<OrderRevisionsTable>): ApprovedTerms["terms"] {
  const terms = revision.terms;
  if (typeof terms !== "object" || terms === null || Array.isArray(terms)) invalid();
  const checked = validateTerms({mode: revision.mode, amountMinor: BigInt(revision.amount_minor),
    currency: revision.currency, terms, ...(revision.reservation_expires_at ? {reservationExpiresAt: revision.reservation_expires_at} : {})});
  if (checked.hash !== revision.terms_hash) invalid();
  return terms;
}

/** Creates one root for an authorized owner; replays must use the durable command identity. */
export async function createOrder(tx: CheckoutTx, scope: CustomerRef, externalRef: string): Promise<string> {
  await lockCustomer(tx, scope);
  if (typeof externalRef !== "string" || !externalRef || externalRef.length > 512 || externalRef.includes("\0")) invalid();
  const id = generateUuidV7();
  const row = await tx.db.insertInto("orders").values({id, ...scopeColumns(scope), external_ref: externalRef,
    cancelled_at: null, hold_reason: null}).onConflict(c => c.columns(["project_id", "environment", "external_ref"])
    .doNothing()).returning("id").executeTakeFirst();
  if (!row) throw new RooqxError("IDEMPOTENCY_CONFLICT");
  return row.id;
}

/** Appends, never updates, an approved revision under the root lock. */
export async function approveRevision(tx: CheckoutTx, scope: OrderScope, input: ApprovedTerms): Promise<string> {
  const snapshot = validateTerms(input);
  const order = await lockOrder(tx, scope);
  if (order.cancelled_at !== null || order.hold_reason !== null || await hasReceipt(tx, scope)) invalid();
  const prior = await tx.db.selectFrom("order_revisions").select("revision")
    .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment)
    .where("order_id", "=", scope.orderId).orderBy("revision", "desc").executeTakeFirst();
  const id = generateUuidV7();
  await tx.db.insertInto("order_revisions").values({id, ...scopeColumns(scope), order_id: scope.orderId,
    amount_minor: encodePgInt8(snapshot.amountMinor), currency: snapshot.currency, mode: snapshot.mode,
    revision: (prior?.revision ?? 0) + 1, terms: snapshot.json, terms_hash: snapshot.hash,
    reservation_expires_at: snapshot.reservationExpiresAt}).execute();
  return id;
}

/** Opens a presentation of an existing frozen revision, with an absolute UTC cutoff. */
export async function openCheckout(tx: CheckoutTx, scope: OrderScope, revisionId: string, expiresAt: Date): Promise<string> {
  const order = await lockOrder(tx, scope);
  await readRevision(tx, scope, revisionId);
  const now = await tx.readClockTimestamp();
  if (order.cancelled_at !== null || order.hold_reason !== null || await hasReceipt(tx, scope)) invalid();
  if (!(expiresAt.getTime() > now.getTime())) throw new RooqxError("SESSION_EXPIRED");
  const id = generateUuidV7();
  await tx.db.insertInto("checkout_sessions").values({id, ...scopeColumns(scope), order_id: scope.orderId,
    revision_id: revisionId, expires_at: expiresAt, state: "open", closed_at: null, completed_at: null}).execute();
  return id;
}

/** Retires a presentation without drawing any conclusion about its attempt or payment. */
export async function closeCheckout(tx: CheckoutTx, scope: SessionScope): Promise<void> {
  const {session} = await lockCheckout(tx, scope);
  if (session.state !== "open") return;
  const now = await tx.readClockTimestamp();
  await tx.db.updateTable("checkout_sessions").set({state: session.expires_at <= now ? "expired" : "cancelled",
    closed_at: now}).where("id", "=", session.id).execute();
}
