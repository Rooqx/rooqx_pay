import { RooqxError } from "../../foundation/errors";
import { assertUuidV7, generateUuidV7 } from "../../infra/database/uuid";
import type { DatabaseTransaction } from "../../infra/database/transaction";
import type { DatabaseSchema } from "../../infra/database/schema";
import { sameBinding, type MerchantBinding } from "../../infra/vault/eligibility";
import type { Environment } from "../../types";

export interface CustomerScope {
  projectId: string;
  environment: Environment;
}
export type CustomerIdentity = { customerId: string } | { externalId: string };
export interface AuthorizedCustomer {
  scope: CustomerScope;
  identity: CustomerIdentity;
}
export interface CustomerRef extends CustomerScope {
  customerId: string;
}
function scopeMatches(a: CustomerScope, b: CustomerScope): boolean {
  return a.projectId === b.projectId && a.environment === b.environment;
}
function validateScope(scope: CustomerScope): void {
  assertUuidV7(scope.projectId);
  if (scope.environment !== "test" && scope.environment !== "live") throw new RooqxError("VALIDATION_ERROR");
}
function opaqueId(value: string): string {
  if (typeof value !== "string" || !value.length || value.length > 512 || value.includes("\0") || Buffer.from(value, "utf8").toString("utf8") !== value) {
    throw new RooqxError("VALIDATION_ERROR");
  }
  return value;
}
function validateIdentity(identity: CustomerIdentity): void {
  if (Object.keys(identity).length !== 1) throw new RooqxError("VALIDATION_ERROR");
  if ("customerId" in identity) assertUuidV7(identity.customerId);
  else opaqueId(identity.externalId);
}
/**
 * Resolves an authorized local identity, or mirrors a stable host external ID.
 * The host must authorize the exact identity and scope before opening this caller-owned transaction.
 * No email or contact data participates in identity. Concurrent mirrors converge on a single row.
 */
export async function resolveCustomer(
  tx: DatabaseTransaction<DatabaseSchema>, scope: CustomerScope, requested: CustomerIdentity,
  authorization: AuthorizedCustomer
): Promise<CustomerRef> {
  validateScope(scope);
  validateIdentity(requested);
  validateIdentity(authorization.identity);
  if (!scopeMatches(scope, authorization.scope)) throw new RooqxError("VALIDATION_ERROR");
  const authorized = authorization.identity;
  const scoped = tx.db.selectFrom("customers").select("id")
    .where("project_id", "=", scope.projectId).where("environment", "=", scope.environment);
  let row: {id: string} | undefined;
  if ("customerId" in requested) {
    if (!("customerId" in authorized) || requested.customerId !== authorized.customerId) throw new RooqxError("VALIDATION_ERROR");
    row = await scoped.where("id", "=", requested.customerId).executeTakeFirst();
  } else {
    if (!("externalId" in authorized) || requested.externalId !== authorized.externalId) throw new RooqxError("VALIDATION_ERROR");
    await tx.db.insertInto("customers").values({
      id: generateUuidV7(), project_id: scope.projectId, environment: scope.environment,
      external_id: requested.externalId, contact_ciphertext: null, scrubbed_at: null
    }).onConflict(c => c.columns(["project_id", "environment", "external_id"]).doNothing()).execute();
    // A separate READ COMMITTED statement can see the winner after the unique-index wait.
    row = await scoped.where("external_id", "=", requested.externalId).executeTakeFirst();
  }
  if (!row) throw new RooqxError("VALIDATION_ERROR");
  return {projectId: scope.projectId, environment: scope.environment, customerId: row.id};
}

export interface ProviderLinkEvidence {
  customer: CustomerRef;
  binding: MerchantBinding;
  remoteId: string;
}
/**
 * Binds a verified remote customer exactly once. The evidence is trusted server-side provider
 * or operator proof obtained outside this transaction; browser IDs are not proof.
 */
export async function bindProviderCustomer(
  tx: DatabaseTransaction<DatabaseSchema>, customer: CustomerRef, binding: MerchantBinding,
  remoteId: string, proof: ProviderLinkEvidence
): Promise<string> {
  validateScope(customer);
  assertUuidV7(customer.customerId);
  assertUuidV7(binding.accountId);
  opaqueId(remoteId);
  if (!scopeMatches(customer, binding) || !scopeMatches(customer, proof.customer) ||
      customer.customerId !== proof.customer.customerId ||
      !sameBinding(binding, proof.binding) || remoteId !== proof.remoteId) throw new RooqxError("VALIDATION_ERROR");
  const owner = await tx.db.selectFrom("customers").select("id")
    .where("project_id", "=", customer.projectId).where("environment", "=", customer.environment)
    .where("id", "=", customer.customerId).forUpdate().executeTakeFirst();
  const account = await tx.db.selectFrom("merchant_provider_accounts").select("id")
    .where("project_id", "=", customer.projectId).where("environment", "=", customer.environment)
    .where("id", "=", binding.accountId).where("provider", "=", binding.provider)
    .where("merchant_ref", "=", binding.merchantRef).where("verified_at", "is not", null)
    .where("disabled_at", "is", null).executeTakeFirst();
  if (!owner || !account) throw new RooqxError("VALIDATION_ERROR");
  await tx.db.insertInto("customer_provider_links").values({
    id: generateUuidV7(), project_id: customer.projectId, environment: customer.environment,
    customer_id: customer.customerId, account_id: binding.accountId, remote_id: remoteId
  }).onConflict(c => c.doNothing()).execute();
  const existing = await tx.db.selectFrom("customer_provider_links").select(["id", "remote_id"])
    .where("project_id", "=", customer.projectId).where("environment", "=", customer.environment)
    .where("customer_id", "=", customer.customerId).where("account_id", "=", binding.accountId)
    .executeTakeFirst();
  if (!existing || existing.remote_id !== remoteId) throw new RooqxError("VALIDATION_ERROR");
  return existing.id;
}

/**
 * Reads the immutable original merchant binding of an authorized customer's payment.
 * The caller must already authorize the payment operation; never substitute a routing default.
 */
export async function historicalPaymentBinding(
  tx: DatabaseTransaction<DatabaseSchema>, customer: CustomerRef, paymentId: string
): Promise<MerchantBinding> {
  validateScope(customer);
  assertUuidV7(customer.customerId);
  assertUuidV7(paymentId);
  const row = await tx.db.selectFrom("payments as p").innerJoin("merchant_provider_accounts as m",join=>join
    .onRef("m.project_id","=","p.project_id").onRef("m.environment","=","p.environment").onRef("m.id","=","p.account_id"))
    .select(["m.id","m.provider","m.merchant_ref"]).where("p.project_id","=",customer.projectId)
    .where("p.environment","=",customer.environment).where("p.customer_id","=",customer.customerId)
    .where("p.id","=",paymentId).executeTakeFirst();
  if (!row) throw new RooqxError("VALIDATION_ERROR");
  return {projectId:customer.projectId,environment:customer.environment,accountId:row.id,provider:row.provider,merchantRef:row.merchant_ref};
}
