import { types } from "node:util";
import { RooqxError } from "../../../foundation/errors";
import { validatePgRoleName } from "./lock";

/** Preprovisioned, mutually isolated roles; reporting reads one installation mode only. */
export interface InstallationRoles {
  readonly owner: string;
  readonly runtime: string;
  readonly credentialWorker: string;
  readonly reporting: string;
  readonly cleanup: string;
  readonly reportingEnvironment: "test" | "live";
}

/** Validates trusted deployment mapping without invoking getters or including input in errors. */
export function validateInstallationRoles(input: InstallationRoles): Readonly<InstallationRoles> {
  if (typeof input !== "object" || input === null || types.isProxy(input) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(input))) {
    throw new RooqxError("VALIDATION_ERROR");
  }
  const keys = ["owner", "runtime", "credentialWorker", "reporting", "cleanup", "reportingEnvironment"] as const;
  if (Reflect.ownKeys(input).length !== keys.length) throw new RooqxError("VALIDATION_ERROR");
  const values = keys.map(key => {
    const d = Object.getOwnPropertyDescriptor(input, key);
    if (!d || !("value" in d) || typeof d.value !== "string") throw new RooqxError("VALIDATION_ERROR");
    return d.value as string;
  });
  const [owner, runtime, credentialWorker, reporting, cleanup, reportingEnvironment] = values;
  for (const role of values.slice(0, 5)) {
    validatePgRoleName(role);
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(role) || role === "public" || role.startsWith("pg_")) {
      throw new RooqxError("VALIDATION_ERROR");
    }
  }
  if (new Set(values.slice(0, 5)).size !== 5 || (reportingEnvironment !== "test" && reportingEnvironment !== "live")) {
    throw new RooqxError("VALIDATION_ERROR");
  }
  return Object.freeze({ owner: owner!, runtime: runtime!, credentialWorker: credentialWorker!, reporting: reporting!, cleanup: cleanup!, reportingEnvironment });
}

/** Fails before application DDL if the actual owner or restricted role trust boundary is wrong. */
export function rolePreflightSql(input: InstallationRoles): string {
  const roles = validateInstallationRoles(input);
  const restricted = [roles.runtime, roles.credentialWorker, roles.reporting, roles.cleanup];
  const names = restricted.map(name => `'${name}'`).join(", ");
  // Granting USAGE cannot remove existing CREATE or delegation rights; reject them under the installer lock.
  return `DO $roles$
BEGIN
  IF current_user <> '${roles.owner}' OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_default_acl WHERE defaclrole = current_user::pg_catalog.regrole) OR
     (SELECT count(*) FROM pg_catalog.pg_roles WHERE rolname IN (${names})) <> 4 OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname IN (${names})
       AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)) OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname IN (${names})
       AND (pg_catalog.has_schema_privilege(r.oid, '{{schema}}'::pg_catalog.regnamespace, 'CREATE')
         OR pg_catalog.has_schema_privilege(r.oid, '{{schema}}'::pg_catalog.regnamespace, 'USAGE WITH GRANT OPTION')
         OR pg_catalog.has_schema_privilege(r.oid, '{{schema}}'::pg_catalog.regnamespace, 'CREATE WITH GRANT OPTION'))) OR
     EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r ON r.oid = m.member
       WHERE r.rolname IN (${names})) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'invalid installation role boundary';
  END IF;
END;
$roles$;`;
}

// Only projections and workflow state are mutable. Scope, approved terms and initial lot sizes are omitted.
const runtimeUpdates: Readonly<Record<string, readonly string[]>> = {
  customers: ["contact_ciphertext", "scrubbed_at"],
  idempotency_keys: ["resource_id", "outcome", "cache_until", "safe_response", "state"],
  orders: ["cancelled_at", "hold_reason"],
  checkout_sessions: ["state", "closed_at", "completed_at"],
  checkout_tokens: ["revoked_at"],
  subscriptions: ["account_id", "plan_revision_id", "remote_id", "trial_start", "trial_end", "paid_from", "paid_through", "auto_renew", "cancel_at", "revoked_at", "renewal_state", "state"],
  billing_occurrences: ["collection_state"],
  provider_transactions: ["remote_session_id", "remote_intent_id", "remote_item_id", "credential_version", "request_key", "sent_at", "redirect_ciphertext", "redirect_expires_at", "state"],
  payments: ["capture_id", "captured_at", "fee_minor", "fee_currency", "refund_status", "dispute_status", "status"],
  entitlement_grants: ["revoked_at"],
  refunds: ["remote_id", "sent_at", "status"],
  adjustment_cases: ["state", "assigned_to", "deadline", "resolution"],
  credit_buckets: ["remaining_units", "held_at"],
  webhook_events: ["resource_ref", "ignore_reason", "state"],
  hook_deliveries: ["state"],
  job_leases: ["next_class", "started_at", "last_success_at", "last_error_code", "generation", "lease_owner", "lease_until"],
  recovery_cursors: ["cursor_value", "watermark"],
  admin_sessions: ["revoked_at"]
};
const leased = new Set(["idempotency_keys", "subscriptions", "provider_transactions", "payments", "refunds", "adjustment_cases", "webhook_events", "hook_deliveries"]);
const leaseColumns = ["generation", "lease_owner", "lease_until", "next_reconcile_at", "last_admitted_at", "attempts", "last_error_code"];
const credentialTables = new Set(["merchant_provider_accounts", "credential_versions", "encrypted_secrets"]);
const applicationTables = new Set([
  ...Object.keys(runtimeUpdates), ...credentialTables, "projects", "customer_provider_links",
  "provider_plans", "order_revisions", "trial_claims", "purchase_receipts", "payment_events", "subscription_events",
  "credit_ledger_entries", "refund_assessments", "login_attempts", "audit_logs"
]);

/**
 * Builds explicit per-object privileges for a fresh schema; no roles or memberships are created.
 * Run only within migration 001, after its tables exist. Never grant these roles owner membership.
 */
export function installationGrantSteps(input: InstallationRoles, tables: readonly string[]): readonly string[] {
  const roles = validateInstallationRoles(input);
  const roleNames = [roles.runtime, roles.credentialWorker, roles.reporting, roles.cleanup].map(n => `"${n}"`);
  const steps: string[] = [`GRANT USAGE ON SCHEMA {{schema}} TO ${roleNames.join(", ")}`];
  const runtime = `"${roles.runtime}"`;
  const worker = `"${roles.credentialWorker}"`;
  for (const table of tables) {
    if (!applicationTables.has(table)) throw new RooqxError("VALIDATION_ERROR");
    const target = `{{schema}}.${table}`;
    steps.push(`REVOKE ALL ON TABLE ${target} FROM PUBLIC, ${roleNames.join(", ")}`);
    if (table === "projects") {
      steps.push(`GRANT SELECT ON TABLE ${target} TO ${runtime}, ${worker}`);
    } else if (credentialTables.has(table)) {
      steps.push(`GRANT SELECT, INSERT ON TABLE ${target} TO ${worker}`);
      if (table !== "encrypted_secrets") steps.push(`GRANT SELECT ON TABLE ${target} TO ${runtime}`);
    } else {
      steps.push(`GRANT SELECT, INSERT ON TABLE ${target} TO ${runtime}`);
    }
    const updates = runtimeUpdates[table];
    if (updates) steps.push(`GRANT UPDATE (${[...updates, ...(leased.has(table) ? leaseColumns : [])].join(", ")}) ON TABLE ${target} TO ${runtime}`);
  }
  steps.push(
    `GRANT UPDATE (verified_at, disabled_at) ON TABLE {{schema}}.merchant_provider_accounts TO ${worker}`,
    `GRANT UPDATE (activated_at, valid_until, revoked_at) ON TABLE {{schema}}.credential_versions TO ${worker}`,
    `GRANT UPDATE (key_version, nonce, ciphertext, tag, hint, state, valid_until, revoked_at) ON TABLE {{schema}}.encrypted_secrets TO ${worker}`,
    `CREATE VIEW {{schema}}.payment_report WITH (security_barrier = true) AS
      SELECT project_id, environment, currency, status, count(*) AS payment_count, sum(amount_minor) AS amount_minor
      FROM {{schema}}.payments WHERE environment = '${roles.reportingEnvironment}'
        AND project_id = (SELECT id FROM {{schema}}.projects WHERE slug = 'default')
      GROUP BY project_id, environment, currency, status`,
    `REVOKE ALL ON TABLE {{schema}}.payment_report FROM PUBLIC, ${roleNames.join(", ")}`,
    `GRANT SELECT ON TABLE {{schema}}.payment_report TO "${roles.reporting}"`,
    `CREATE FUNCTION {{schema}}.cleanup_expired() RETURNS void
      LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $cleanup$
        DELETE FROM {{schema}}.checkout_tokens WHERE expires_at < pg_catalog.statement_timestamp();
        DELETE FROM {{schema}}.admin_sessions WHERE expires_at < pg_catalog.statement_timestamp();
        UPDATE {{schema}}.idempotency_keys SET safe_response = NULL
          WHERE cache_until < pg_catalog.statement_timestamp() AND safe_response IS NOT NULL;
      $cleanup$`,
    `REVOKE ALL ON FUNCTION {{schema}}.cleanup_expired() FROM PUBLIC, ${roleNames.join(", ")}`,
    `GRANT EXECUTE ON FUNCTION {{schema}}.cleanup_expired() TO "${roles.cleanup}"`,
    `REVOKE ALL ON FUNCTION {{schema}}.reject_change() FROM PUBLIC, ${roleNames.join(", ")}`,
    `REVOKE ALL ON FUNCTION {{schema}}.protect_binding() FROM PUBLIC, ${roleNames.join(", ")}`
  );
  return Object.freeze(steps);
}
