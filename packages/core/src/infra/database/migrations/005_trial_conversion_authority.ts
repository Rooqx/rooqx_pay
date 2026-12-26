import { installationMigrations as throughV4 } from "./004_privacy_storage";
import { defineMigration } from "./history";
import { rolePreflightSql, validateInstallationRoles, type InstallationRoles } from "./grants";

const authority = [
  "conversion_trial_claim_id", "conversion_command_id", "conversion_remote_customer_id",
  "conversion_authorized_at", "conversion_trial_end", "conversion_policy",
  "conversion_capture_by", "conversion_activation_ceiling"
] as const;
const aliases = ["conversion_remote_subscription_id", "conversion_first_invoice_id"] as const;
const immutableScope = [
  "id", "project_id", "environment", "created_at", "customer_id", "order_id", "revision_id",
  "account_id", "session_id", "occurrence_id", "plan_key", "plan_revision_id", "reference",
  "request_hash", "credential_version", "credential_purpose", "request_key"
] as const;
const table = "{{schema}}.provider_transactions";
const changed = (fields: readonly string[]) => fields.map(f => `NEW.${f} IS DISTINCT FROM OLD.${f}`).join(" OR\n          ");
const opaque = (column: string) => `(length(${column}) BETWEEN 1 AND 512 AND ${column} !~ '[[:cntrl:]]')`;

/** Additive, nullable legacy authority. No admission, dispatch or settlement is enabled by installation. */
export function createTrialConversionMigration(input: InstallationRoles) {
  const roles = validateInstallationRoles(input);
  const restricted = [roles.credentialWorker, roles.reporting, roles.cleanup];
  const names = restricted.map(r => `'${r}'`).join(", ");
  const allRestricted = [roles.runtime, ...restricted].map(r => `"${r}"`).join(", ");
  return defineMigration({version:5, name:"005_trial_conversion_authority", steps:[
    rolePreflightSql(roles),
    // Table-level SELECT/INSERT grants follow added columns. Refuse drift rather than
    // accidentally extending unauthorized read/write access to the new authority.
    `DO $conversion_roles$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname IN (${names})
        AND (pg_catalog.has_table_privilege(r.oid, '${table}', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR pg_catalog.has_any_column_privilege(r.oid, '${table}', 'SELECT,INSERT,UPDATE,REFERENCES')))
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_class c, LATERAL pg_catalog.aclexplode(c.relacl) a
          WHERE c.oid='${table}'::pg_catalog.regclass AND a.grantee=0)
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute c, LATERAL pg_catalog.aclexplode(c.attacl) a
          WHERE c.attrelid='${table}'::pg_catalog.regclass AND a.grantee=0)
        OR pg_catalog.has_table_privilege('${roles.runtime}', '${table}', 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION')
        OR pg_catalog.has_any_column_privilege('${roles.runtime}', '${table}', 'SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION,REFERENCES WITH GRANT OPTION')
        OR NOT pg_catalog.has_table_privilege('${roles.runtime}', '${table}', 'SELECT')
        OR NOT pg_catalog.has_table_privilege('${roles.runtime}', '${table}', 'INSERT')
      THEN
        RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='unexpected conversion table privilege';
      END IF;
    END;
    $conversion_roles$`,
    `ALTER TABLE {{schema}}.trial_claims ADD CONSTRAINT conversion_claim_scope_key
      UNIQUE (project_id,environment,id,customer_id,plan_key)`,
    `ALTER TABLE {{schema}}.customer_provider_links ADD CONSTRAINT conversion_customer_scope_key
      UNIQUE (project_id,environment,customer_id,account_id,remote_id)`,
    `ALTER TABLE ${table}
      ADD COLUMN conversion_trial_claim_id uuid,
      ADD COLUMN conversion_command_id uuid,
      ADD COLUMN conversion_remote_customer_id text,
      ADD COLUMN conversion_authorized_at timestamptz,
      ADD COLUMN conversion_trial_end timestamptz,
      ADD COLUMN conversion_policy text,
      ADD COLUMN conversion_capture_by timestamptz,
      ADD COLUMN conversion_activation_ceiling timestamptz,
      ADD COLUMN conversion_remote_subscription_id text,
      ADD COLUMN conversion_first_invoice_id text,
      ADD CONSTRAINT conversion_claim_scope_fk FOREIGN KEY (project_id,environment,conversion_trial_claim_id,customer_id,plan_key)
        REFERENCES {{schema}}.trial_claims(project_id,environment,id,customer_id,plan_key) ON DELETE RESTRICT,
      ADD CONSTRAINT conversion_command_scope_fk FOREIGN KEY (project_id,environment,conversion_command_id)
        REFERENCES {{schema}}.idempotency_keys(project_id,environment,id) ON DELETE RESTRICT,
      ADD CONSTRAINT conversion_customer_scope_fk FOREIGN KEY (project_id,environment,customer_id,account_id,conversion_remote_customer_id)
        REFERENCES {{schema}}.customer_provider_links(project_id,environment,customer_id,account_id,remote_id) ON DELETE RESTRICT,
      ADD CONSTRAINT conversion_authority_complete CHECK (
        (${[...authority,...aliases].map(f => `${f} IS NULL`).join(" AND ")})
        OR (
          ${authority.map(f => `${f} IS NOT NULL`).join(" AND ")}
          AND session_id IS NOT NULL AND occurrence_id IS NULL
          AND plan_key IS NOT NULL AND plan_revision_id IS NOT NULL
          AND credential_version IS NOT NULL AND request_key IS NOT NULL AND length(request_key)>0
          AND ${opaque("conversion_remote_customer_id")}
          AND conversion_policy='bounded_preexpiry_v1'
          AND isfinite(conversion_authorized_at) AND isfinite(conversion_trial_end)
          AND isfinite(conversion_capture_by) AND isfinite(conversion_activation_ceiling)
          AND conversion_authorized_at < conversion_trial_end
          AND conversion_capture_by = conversion_trial_end + interval '15 minutes'
          AND conversion_activation_ceiling = conversion_capture_by + interval '72 hours'
          AND ((sent_at IS NULL AND state='prepared') OR
               (sent_at IS NOT NULL AND isfinite(sent_at) AND conversion_authorized_at <= sent_at AND sent_at < conversion_trial_end))
          AND (conversion_remote_subscription_id IS NULL OR ${opaque("conversion_remote_subscription_id")})
          AND (conversion_first_invoice_id IS NULL OR
              (conversion_remote_subscription_id IS NOT NULL AND ${opaque("conversion_first_invoice_id")}))
        ))`,
    ...["order_id","session_id","conversion_command_id"].map(f =>
      `CREATE UNIQUE INDEX conversion_unique_${f} ON ${table}(project_id,environment,${f})
        WHERE conversion_trial_claim_id IS NOT NULL`),
    `CREATE INDEX conversion_claim_attempts ON ${table}(project_id,environment,conversion_trial_claim_id,id)
      WHERE conversion_trial_claim_id IS NOT NULL`,
    ...aliases.map(f => `CREATE UNIQUE INDEX conversion_unique_${f} ON ${table}(project_id,environment,account_id,${f}) WHERE ${f} IS NOT NULL`),
    // Unlike protect_binding, this must reject marking an existing legacy row.
    `CREATE FUNCTION {{schema}}.protect_conversion_authority() RETURNS trigger
      LANGUAGE plpgsql SET search_path=pg_catalog AS $conversion$
      BEGIN
        IF ${changed(authority)} THEN
          RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='conversion authority is insert-only';
        END IF;
        IF OLD.conversion_trial_claim_id IS NOT NULL AND (${changed(immutableScope)}) THEN
          RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='conversion scope is immutable';
        END IF;
        IF ${aliases.map(f => `(OLD.${f} IS NOT NULL AND NEW.${f} IS DISTINCT FROM OLD.${f})`).join(" OR ")} THEN
          RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='conversion alias is bind-once';
        END IF;
        RETURN NEW;
      END;
      $conversion$`,
    `REVOKE ALL ON FUNCTION {{schema}}.protect_conversion_authority() FROM PUBLIC, ${allRestricted}`,
    `CREATE TRIGGER protect_conversion_authority BEFORE UPDATE ON ${table}
      FOR EACH ROW EXECUTE FUNCTION {{schema}}.protect_conversion_authority()`,
    `GRANT UPDATE (${aliases.join(", ")}) ON TABLE ${table} TO "${roles.runtime}"`
  ]});
}

/** Current isolated installer sequence. Historical definitions remain byte-identical. */
export function installationMigrations(roles: InstallationRoles) {
  return [...throughV4(roles), createTrialConversionMigration(roles)];
}
