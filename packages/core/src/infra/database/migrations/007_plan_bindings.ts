import { installationMigrations as throughV6 } from "./006_plan_preparations";
import { defineMigration } from "./history";
import { rolePreflightSql, validateInstallationRoles, type InstallationRoles } from "./grants";

/** Local binding only. Immediate guards validate transitions; deferred guards reread final rows. */
export function createPlanBindingMigration(input: InstallationRoles) {
  const roles = validateInstallationRoles(input);
  const restricted = [roles.runtime, roles.credentialWorker, roles.reporting, roles.cleanup].map(r => `"${r}"`).join(", ");
  return defineMigration({version:7,name:"007_plan_bindings",steps:[
    rolePreflightSql(roles),
    // Hold through commit: no v6 writer may pass the inventory before the guards exist.
    `LOCK TABLE {{schema}}.idempotency_keys, {{schema}}.plan_preparations, {{schema}}.audit_logs IN ACCESS EXCLUSIVE MODE`,
    `DO $preflight$ BEGIN
      IF EXISTS (SELECT 1 FROM {{schema}}.idempotency_keys c WHERE operation_kind='plan.reserve.v1' AND
        (state<>'claimed' OR resource_id IS NOT NULL OR outcome IS NOT NULL OR cache_until IS NOT NULL OR
         safe_response IS NOT NULL OR next_reconcile_at IS NOT NULL OR
         (lease_owner IS NULL)<>(lease_until IS NULL) OR (lease_until IS NOT NULL AND NOT isfinite(lease_until)) OR
         (last_admitted_at IS NOT NULL AND NOT isfinite(last_admitted_at)) OR
         generation<>attempts OR (generation=0 AND (lease_owner IS NOT NULL OR last_admitted_at IS NOT NULL)) OR
         (generation>0 AND last_admitted_at IS NULL) OR
         id::text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' OR
         hash_version<>1 OR request_hash !~ '^[0-9a-f]{64}$' OR business_key !~ '^plan-v1:[0-9a-f]{64}$'
         -- Match final-state audit guards by exact global command reference.
         -- An inconsistent historical scope must fail the upgrade, not strand a claim.
         OR EXISTS (SELECT 1 FROM {{schema}}.audit_logs a WHERE a.command_ref=c.id::text
          AND a.action IN ('command.pending','plan.binding'))))
      OR EXISTS (SELECT 1 FROM {{schema}}.audit_logs WHERE action='plan.binding')
      THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='unexplained historical plan state'; END IF;
    END $preflight$`,
    `ALTER TABLE {{schema}}.plan_preparations ADD CONSTRAINT binding_preparation_scope_key
      UNIQUE(project_id,environment,command_id,id,account_id,installation_id,provider,plan_key,revision,format_version,hash_version,request_hash)`,
    `CREATE TABLE {{schema}}.plan_bindings (
      command_id uuid PRIMARY KEY,
      preparation_id uuid NOT NULL UNIQUE,
      project_id uuid NOT NULL, environment text NOT NULL, account_id uuid NOT NULL,
      installation_id text NOT NULL, provider text NOT NULL, plan_key text NOT NULL, revision integer NOT NULL,
      format_version integer NOT NULL CHECK(format_version=1), hash_version integer NOT NULL CHECK(hash_version=1),
      request_hash text NOT NULL,
      actor_ref text NOT NULL CHECK(actor_ref ~ '^[A-Za-z0-9_.:-]{1,128}$'),
      generation bigint NOT NULL CHECK(generation>0),
      lease_owner uuid NOT NULL,
      verified_at timestamptz NOT NULL CHECK(isfinite(verified_at)),
      approval_digest text NOT NULL CHECK(approval_digest ~ '^[0-9a-f]{64}$'),
      bound_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK(isfinite(bound_at)),
      FOREIGN KEY(project_id,environment,command_id,preparation_id,account_id,installation_id,provider,plan_key,revision,format_version,hash_version,request_hash)
        REFERENCES {{schema}}.plan_preparations(project_id,environment,command_id,id,account_id,installation_id,provider,plan_key,revision,format_version,hash_version,request_hash) ON DELETE RESTRICT
    )`,
    `CREATE FUNCTION {{schema}}.guard_plan_binding_insert() RETURNS trigger
      LANGUAGE plpgsql SET search_path=pg_catalog AS $guard$
      DECLARE c {{schema}}.idempotency_keys%ROWTYPE; admitted text;
      BEGIN
        SELECT * INTO c FROM {{schema}}.idempotency_keys WHERE id=NEW.command_id FOR UPDATE;
        IF NOT FOUND OR c.operation_kind<>'plan.reserve.v1' OR c.state<>'claimed' OR c.resource_id IS NOT NULL
          OR c.generation<>NEW.generation OR c.lease_owner IS DISTINCT FROM NEW.lease_owner OR c.lease_until<=clock_timestamp()
          OR c.lease_until IS NULL OR NEW.bound_at<c.last_admitted_at OR NEW.bound_at>clock_timestamp()
          THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='invalid binding prestate'; END IF;
        SELECT actor_ref INTO admitted FROM {{schema}}.audit_logs WHERE project_id=c.project_id AND environment=c.environment
          AND command_ref=c.id::text AND action='command.claim' AND outcome='execute' AND created_at>=c.last_admitted_at
          ORDER BY created_at DESC,id DESC LIMIT 1;
        IF admitted IS DISTINCT FROM NEW.actor_ref OR NOT EXISTS (
          SELECT 1 FROM {{schema}}.merchant_provider_accounts a WHERE a.project_id=NEW.project_id AND a.environment=NEW.environment
          AND a.id=NEW.account_id AND a.provider=NEW.provider AND a.disabled_at IS NULL AND a.verified_at=NEW.verified_at
          AND a.verified_at<=clock_timestamp())
          THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='invalid binding observation'; END IF;
        RETURN NEW;
      END $guard$`,
    `CREATE TRIGGER guard_plan_binding_insert BEFORE INSERT ON {{schema}}.plan_bindings
      FOR EACH ROW EXECUTE FUNCTION {{schema}}.guard_plan_binding_insert()`,
    `CREATE TRIGGER protect_history BEFORE UPDATE OR DELETE OR TRUNCATE ON {{schema}}.plan_bindings
      FOR EACH STATEMENT EXECUTE FUNCTION {{schema}}.reject_change()`,
    `CREATE FUNCTION {{schema}}.guard_plan_command() RETURNS trigger
      LANGUAGE plpgsql SET search_path=pg_catalog AS $guard$
      DECLARE b {{schema}}.plan_bindings%ROWTYPE; now_at timestamptz:=clock_timestamp();
      BEGIN
        IF TG_OP='DELETE' THEN
          IF OLD.operation_kind='plan.reserve.v1' THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='protected plan command'; END IF;
          RETURN OLD;
        END IF;
        IF TG_OP='UPDATE' AND OLD.operation_kind='plan.reserve.v1' AND
          (NEW.id,NEW.project_id,NEW.environment,NEW.owner_scope,NEW.operation_kind,NEW.business_key,NEW.hash_version,NEW.request_hash,NEW.created_at)
          IS DISTINCT FROM (OLD.id,OLD.project_id,OLD.environment,OLD.owner_scope,OLD.operation_kind,OLD.business_key,OLD.hash_version,OLD.request_hash,OLD.created_at)
          THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='immutable plan identity'; END IF;
        IF NEW.operation_kind<>'plan.reserve.v1' THEN RETURN NEW; END IF;
        IF NEW.state NOT IN ('claimed','pending','review') OR NEW.outcome IS NOT NULL OR NEW.cache_until IS NOT NULL OR NEW.safe_response IS NOT NULL
          OR NEW.id::text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
          OR NEW.hash_version<>1 OR NEW.request_hash !~ '^[0-9a-f]{64}$' OR NEW.business_key !~ '^plan-v1:[0-9a-f]{64}$'
          OR (NEW.lease_owner IS NULL)<>(NEW.lease_until IS NULL) OR (NEW.lease_until IS NOT NULL AND NOT isfinite(NEW.lease_until))
          OR (NEW.last_admitted_at IS NOT NULL AND NOT isfinite(NEW.last_admitted_at))
          OR (NEW.next_reconcile_at IS NOT NULL AND NOT isfinite(NEW.next_reconcile_at))
          OR NEW.generation<>NEW.attempts OR (NEW.generation=0 AND (NEW.lease_owner IS NOT NULL OR NEW.last_admitted_at IS NOT NULL))
          OR (NEW.generation>0 AND NEW.last_admitted_at IS NULL)
          OR (NEW.state='claimed' AND (NEW.resource_id IS NOT NULL OR NEW.next_reconcile_at IS NOT NULL))
          OR (NEW.state='pending' AND (NEW.resource_id IS NULL OR NEW.next_reconcile_at IS NULL))
          OR (NEW.state='review' AND (NEW.lease_owner IS NOT NULL OR NEW.next_reconcile_at IS NULL OR NEW.last_error_code IS DISTINCT FROM 'OUTCOME_UNKNOWN'))
          THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='invalid plan command shape'; END IF;
        IF TG_OP='INSERT' THEN
          -- Serialize a previously absent command UUID with a coincident audit reference.
          PERFORM pg_advisory_xact_lock(hashtextextended('plan.binding.audit:'||TG_TABLE_SCHEMA||':'||NEW.id::text,0));
          IF NEW.state<>'claimed' OR NEW.generation<>0 OR NEW.last_error_code IS NOT NULL
            THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='invalid initial plan command'; END IF;
          RETURN NEW;
        END IF;
        IF OLD.operation_kind<>NEW.operation_kind OR (OLD.resource_id IS NOT NULL AND NEW.resource_id IS DISTINCT FROM OLD.resource_id)
          THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='immutable binding'; END IF;
        IF OLD.state='review' AND (NEW.state<>OLD.state OR NEW.resource_id IS DISTINCT FROM OLD.resource_id OR
          NEW.generation<>OLD.generation OR NEW.attempts<>OLD.attempts OR NEW.last_admitted_at IS DISTINCT FROM OLD.last_admitted_at)
          THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='review cannot resume'; END IF;
        IF NEW.state='review' THEN
          IF NEW.resource_id IS DISTINCT FROM OLD.resource_id OR NEW.generation<>OLD.generation OR NEW.attempts<>OLD.attempts
            OR NEW.last_admitted_at IS DISTINCT FROM OLD.last_admitted_at
            THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='invalid quarantine'; END IF;
          RETURN NEW;
        END IF;
        IF OLD.state='pending' AND NEW.state<>'pending' THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='pending cannot reset'; END IF;
        IF OLD.state='claimed' AND NEW.state='pending' THEN
          SELECT * INTO b FROM {{schema}}.plan_bindings WHERE command_id=NEW.id;
          IF NOT FOUND OR b.preparation_id IS DISTINCT FROM NEW.resource_id OR b.generation<>OLD.generation
            OR b.lease_owner IS DISTINCT FROM OLD.lease_owner OR OLD.lease_until IS NULL OR OLD.lease_until<=now_at
            OR (NEW.generation,NEW.attempts,NEW.lease_owner,NEW.lease_until,NEW.last_admitted_at)
             IS DISTINCT FROM (OLD.generation,OLD.attempts,OLD.lease_owner,OLD.lease_until,OLD.last_admitted_at)
            THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='invalid binding transition'; END IF;
          RETURN NEW;
        END IF;
        IF NEW.generation<>OLD.generation THEN
          IF NEW.generation<>OLD.generation+1 OR NEW.attempts<>OLD.attempts+1 OR OLD.lease_until>now_at
            OR NEW.lease_owner IS NULL OR NEW.lease_owner IS NOT DISTINCT FROM OLD.lease_owner
            OR NEW.lease_until<=now_at OR NEW.last_admitted_at IS NULL OR NEW.last_admitted_at>now_at
            OR (OLD.last_admitted_at IS NOT NULL AND NEW.last_admitted_at<OLD.last_admitted_at)
            THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='invalid plan reclaim'; END IF;
        ELSE
          IF NEW.attempts<>OLD.attempts OR NEW.last_admitted_at IS DISTINCT FROM OLD.last_admitted_at OR
            (NEW.lease_owner IS NOT NULL AND NEW.lease_owner IS DISTINCT FROM OLD.lease_owner) OR
            ((NEW.lease_owner,NEW.lease_until,NEW.next_reconcile_at,NEW.last_error_code)
              IS DISTINCT FROM (OLD.lease_owner,OLD.lease_until,OLD.next_reconcile_at,OLD.last_error_code)
              AND (OLD.lease_until IS NULL OR OLD.lease_until<=now_at)) OR
            (NEW.lease_until IS NOT NULL AND NEW.lease_until<OLD.lease_until)
            THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='invalid plan lease mutation'; END IF;
        END IF;
        RETURN NEW;
      END $guard$`,
    `CREATE TRIGGER guard_plan_command BEFORE INSERT OR UPDATE OR DELETE ON {{schema}}.idempotency_keys
      FOR EACH ROW EXECUTE FUNCTION {{schema}}.guard_plan_command()`,
    `CREATE FUNCTION {{schema}}.guard_plan_command_truncate() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $guard$
      BEGIN IF EXISTS(SELECT 1 FROM {{schema}}.idempotency_keys WHERE operation_kind='plan.reserve.v1')
        THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='protected plan commands'; END IF; RETURN NULL; END $guard$`,
    `CREATE TRIGGER guard_plan_command_truncate BEFORE TRUNCATE ON {{schema}}.idempotency_keys
      FOR EACH STATEMENT EXECUTE FUNCTION {{schema}}.guard_plan_command_truncate()`,
    // No casts of arbitrary audit text to uuid. Lock the existing plan command before accepting
    // competing pending/binding audits; ordinary generic audit refs retain their old semantics.
    `CREATE FUNCTION {{schema}}.guard_plan_audit() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $guard$
      DECLARE c {{schema}}.idempotency_keys%ROWTYPE;
      BEGIN
        IF NEW.action NOT IN ('plan.binding','command.pending') THEN RETURN NEW; END IF;
        SELECT * INTO c FROM {{schema}}.idempotency_keys WHERE id::text=NEW.command_ref AND operation_kind='plan.reserve.v1' FOR UPDATE;
        IF NOT FOUND AND NEW.command_ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
          -- Unknown references remain legal for generic pending audit; fence a concurrent
          -- first insertion of that same possible plan UUID. Never cast arbitrary text.
          PERFORM pg_advisory_xact_lock(hashtextextended('plan.binding.audit:'||TG_TABLE_SCHEMA||':'||NEW.command_ref,0));
          SELECT * INTO c FROM {{schema}}.idempotency_keys WHERE id::text=NEW.command_ref AND operation_kind='plan.reserve.v1' FOR UPDATE;
        END IF;
        IF c.id IS NULL THEN
          IF NEW.action='plan.binding' THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='unknown plan audit'; END IF;
          RETURN NEW;
        END IF;
        IF c.project_id<>NEW.project_id OR c.environment<>NEW.environment OR c.state<>'pending' OR
           NEW.resource_ref IS DISTINCT FROM c.resource_id::text OR EXISTS (
             SELECT 1 FROM {{schema}}.audit_logs a WHERE a.command_ref=c.id::text AND a.action=NEW.action)
          THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='invalid or duplicate plan audit'; END IF;
        RETURN NEW;
      END $guard$`,
    `CREATE TRIGGER guard_plan_audit BEFORE INSERT ON {{schema}}.audit_logs FOR EACH ROW
      WHEN (NEW.action IN ('plan.binding','command.pending')) EXECUTE FUNCTION {{schema}}.guard_plan_audit()`,
    `CREATE FUNCTION {{schema}}.check_plan_binding_final() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $guard$
      DECLARE c {{schema}}.idempotency_keys%ROWTYPE; b {{schema}}.plan_bindings%ROWTYPE; ref text; n bigint; matched bigint;
      BEGIN
        IF TG_TABLE_NAME='audit_logs' THEN ref:=NEW.command_ref;
        ELSIF TG_TABLE_NAME='plan_bindings' THEN ref:=NEW.command_id::text;
        ELSE ref:=NEW.id::text; END IF;
        SELECT * INTO c FROM {{schema}}.idempotency_keys WHERE id::text=ref AND operation_kind='plan.reserve.v1';
        IF NOT FOUND THEN RETURN NULL; END IF;
        SELECT * INTO b FROM {{schema}}.plan_bindings WHERE command_id=c.id;
        IF c.resource_id IS NULL THEN
          IF FOUND OR EXISTS (SELECT 1 FROM {{schema}}.audit_logs WHERE command_ref=ref AND action IN ('plan.binding','command.pending'))
            THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='orphan local binding'; END IF;
          RETURN NULL;
        END IF;
        IF NOT FOUND OR c.state NOT IN ('pending','review') OR c.resource_id<>b.preparation_id
          THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='missing local binding'; END IF;
        SELECT count(*),count(*) FILTER(WHERE project_id=c.project_id AND environment=c.environment
          AND actor_ref=b.actor_ref AND resource_ref=b.preparation_id::text AND
          ((action='plan.binding' AND outcome='bound_no_dispatch' AND reason_code='local_binding_only')
          OR (action='command.pending' AND outcome='possible_send' AND reason_code IS NULL)))
          INTO n,matched FROM {{schema}}.audit_logs WHERE command_ref=ref AND action IN ('plan.binding','command.pending');
        IF n<>2 OR matched<>2 OR NOT EXISTS(SELECT 1 FROM {{schema}}.audit_logs WHERE command_ref=ref AND action='plan.binding')
          OR NOT EXISTS(SELECT 1 FROM {{schema}}.audit_logs WHERE command_ref=ref AND action='command.pending')
          THEN RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='missing or invalid binding audit'; END IF;
        RETURN NULL;
      END $guard$`,
    `CREATE CONSTRAINT TRIGGER plan_command_final AFTER INSERT OR UPDATE ON {{schema}}.idempotency_keys
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.operation_kind='plan.reserve.v1')
      EXECUTE FUNCTION {{schema}}.check_plan_binding_final()`,
    `CREATE CONSTRAINT TRIGGER plan_binding_final AFTER INSERT ON {{schema}}.plan_bindings
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION {{schema}}.check_plan_binding_final()`,
    `CREATE CONSTRAINT TRIGGER plan_binding_audit_final AFTER INSERT ON {{schema}}.audit_logs
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.action IN ('plan.binding','command.pending'))
      EXECUTE FUNCTION {{schema}}.check_plan_binding_final()`,
    `REVOKE ALL ON TABLE {{schema}}.plan_bindings FROM PUBLIC, ${restricted}`,
    `GRANT SELECT, INSERT ON TABLE {{schema}}.plan_bindings TO "${roles.runtime}"`,
    ...["guard_plan_binding_insert","guard_plan_command","guard_plan_command_truncate","guard_plan_audit","check_plan_binding_final"].map(name=>
      `REVOKE ALL ON FUNCTION {{schema}}.${name}() FROM PUBLIC, ${restricted}`)
  ]});
}
export function installationMigrations(roles: InstallationRoles) {
  return [...throughV6(roles),createPlanBindingMigration(roles)];
}
