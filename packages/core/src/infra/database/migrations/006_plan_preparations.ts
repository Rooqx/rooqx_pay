import { installationMigrations as throughV5 } from "./005_trial_conversion_authority";
import { defineMigration } from "./history";
import { rolePreflightSql, validateInstallationRoles, type InstallationRoles } from "./grants";

/** Append-only local business material. Installation grants no provider or dispatch authority. */
export function createPlanPreparationMigration(input: InstallationRoles) {
  const roles = validateInstallationRoles(input);
  const restricted = [roles.runtime, roles.credentialWorker, roles.reporting, roles.cleanup].map(r => `"${r}"`).join(", ");
  return defineMigration({version: 6, name: "006_plan_preparations", steps: [
    rolePreflightSql(roles),
    // The additional keys permit the foreign keys to prove ownership and exact predecessor revision,
    // not merely that some row with the supplied UUID exists. No existing ACL is extended.
    `ALTER TABLE {{schema}}.idempotency_keys ADD CONSTRAINT preparation_command_scope_key
      UNIQUE (project_id, environment, id, owner_scope, operation_kind, hash_version, request_hash)`,
    `ALTER TABLE {{schema}}.provider_plans ADD CONSTRAINT preparation_predecessor_scope_key
      UNIQUE (project_id, environment, id, account_id, plan_key, revision)`,
    `CREATE TABLE {{schema}}.plan_preparations (
      id uuid PRIMARY KEY CHECK (id <> command_id AND id::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
      command_id uuid NOT NULL UNIQUE,
      project_id uuid NOT NULL,
      environment text NOT NULL CHECK (environment IN ('test','live')),
      account_id uuid NOT NULL,
      command_owner_scope text GENERATED ALWAYS AS (account_id::text) STORED,
      operation_kind text GENERATED ALWAYS AS ('plan.reserve.v1'::text) STORED,
      installation_id text NOT NULL CHECK (installation_id ~ '^[A-Za-z0-9_.:-]{1,128}$'),
      provider text NOT NULL CHECK (provider IN ('stripe','paystack','flutterwave')),
      plan_key text NOT NULL CHECK (plan_key ~ '^[A-Za-z0-9_.:-]{1,128}$'),
      revision integer NOT NULL CHECK (revision > 0),
      predecessor_id uuid,
      predecessor_revision integer,
      amount_minor bigint NOT NULL CHECK (amount_minor > 0),
      currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
      billing_interval text NOT NULL CHECK (billing_interval IN ('day','week','month','year')),
      product_revision jsonb NOT NULL CHECK (CASE jsonb_typeof(product_revision)
        WHEN 'number' THEN product_revision::text ~ '^[1-9][0-9]{0,15}$' AND (product_revision::text)::numeric <= 9007199254740991
        WHEN 'string' THEN true ELSE false END),
      features jsonb NOT NULL CHECK (jsonb_typeof(features)='array' AND jsonb_array_length(features)<=200),
      format_version integer NOT NULL CHECK (format_version=1),
      hash_version integer NOT NULL CHECK (hash_version=1),
      request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(created_at)),
      UNIQUE (project_id, environment, account_id, plan_key, revision),
      CHECK ((predecessor_id IS NULL AND predecessor_revision IS NULL AND revision=1) OR
        (predecessor_id IS NOT NULL AND predecessor_revision IS NOT NULL AND
         predecessor_revision>0 AND revision>1 AND predecessor_revision=revision-1 AND predecessor_id<>id)),
      FOREIGN KEY (project_id,environment,account_id)
        REFERENCES {{schema}}.merchant_provider_accounts(project_id,environment,id) ON DELETE RESTRICT,
      FOREIGN KEY (project_id,environment,command_id,command_owner_scope,operation_kind,hash_version,request_hash)
        REFERENCES {{schema}}.idempotency_keys(project_id,environment,id,owner_scope,operation_kind,hash_version,request_hash) ON DELETE RESTRICT,
      FOREIGN KEY (project_id,environment,predecessor_id,account_id,plan_key,predecessor_revision)
        REFERENCES {{schema}}.provider_plans(project_id,environment,id,account_id,plan_key,revision) ON DELETE RESTRICT
    )`,
    `CREATE TRIGGER protect_history BEFORE UPDATE OR DELETE OR TRUNCATE ON {{schema}}.plan_preparations
      FOR EACH STATEMENT EXECUTE FUNCTION {{schema}}.reject_change()`,
    `REVOKE ALL ON TABLE {{schema}}.plan_preparations FROM PUBLIC, ${restricted}`,
    `GRANT SELECT, INSERT ON TABLE {{schema}}.plan_preparations TO "${roles.runtime}"`
  ]});
}

/** Current sequence; previous registrations remain historical and byte-identical. */
export function installationMigrations(roles: InstallationRoles) {
  return [...throughV5(roles), createPlanPreparationMigration(roles)];
}
