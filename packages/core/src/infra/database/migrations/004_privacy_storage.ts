import { defineMigration } from "./history";
import { rolePreflightSql, validateInstallationRoles, type InstallationRoles } from "./grants";
import { installationMigrations as throughV3 } from "./003_capacity_indexes";

// No ordinary runtime table grants. The operator provisions the scope and separately
// administers the protected rights and independent journal connections.
export function createPrivacyMigration(input: InstallationRoles) {
  const roles=validateInstallationRoles(input);
  const restricted=[roles.runtime,roles.cleanup,roles.reporting,roles.credentialWorker].map(r=>`"${r}"`).join(", ");
  return defineMigration({version:4,name:"004_privacy_storage",steps:[
    rolePreflightSql(roles),
    // Migration 003 gave cleanup no table rights. Existing manual or inherited
    // grants would bypass the new procedure, so stop before changing any DDL.
    `DO $cleanup_roles$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
          WHERE n.oid='{{schema}}'::pg_catalog.regnamespace AND c.relkind IN ('r','p','v','m','f')
          AND (pg_catalog.has_table_privilege('${roles.cleanup}',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            OR pg_catalog.has_any_column_privilege('${roles.cleanup}',c.oid,'SELECT,INSERT,UPDATE,REFERENCES'))) THEN
          RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='unexpected cleanup table privilege';
        END IF;
      END;
    $cleanup_roles$`,
    `CREATE TABLE {{schema}}.privacy_scopes (
  project_id uuid NOT NULL, environment text NOT NULL CHECK(environment IN ('test','live')),
  installation_id text NOT NULL, mutex boolean NOT NULL DEFAULT false CHECK(mutex=false),
  ready boolean NOT NULL DEFAULT false, readiness_nonce uuid, CHECK (NOT ready OR readiness_nonce IS NOT NULL), network_window_ms integer CHECK(network_window_ms>=900000),
  sweep_generation bigint, sweep_epoch uuid,
  cleanup_generation bigint, cleanup_count integer NOT NULL DEFAULT 0 CHECK(cleanup_count BETWEEN 0 AND 25), PRIMARY KEY(project_id,environment), FOREIGN KEY(project_id) REFERENCES {{schema}}.projects(id)
)`,
    `CREATE TABLE {{schema}}.privacy_requests (
  id uuid PRIMARY KEY, project_id uuid NOT NULL, environment text NOT NULL, customer_id uuid NOT NULL,
  action text NOT NULL CHECK(action IN ('access','correct','erase','hold','release')),
  requester_id uuid NOT NULL, operator_id uuid NOT NULL, jurisdiction text NOT NULL,
  due_at timestamptz NOT NULL, reviewer_id uuid NOT NULL,
  copy_refs jsonb NOT NULL, recipient_refs jsonb NOT NULL, exception_refs jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  export_facts jsonb,
  outcome text NOT NULL CHECK(outcome IN ('pending','handed_off','corrected','appended','held','scrubbed','released')),
  FOREIGN KEY(project_id,environment,customer_id) REFERENCES {{schema}}.customers(project_id,environment,id)
)`,
    `CREATE TABLE {{schema}}.privacy_holds (
  id uuid PRIMARY KEY, project_id uuid NOT NULL, environment text NOT NULL,
  record_kind text NOT NULL CHECK(record_kind IN ('capability','session','network','cache','diagnostic','contact')),
  record_id uuid NOT NULL, owner_id uuid NOT NULL, reason_ref uuid NOT NULL,
  review_at timestamptz NOT NULL, released_at timestamptz, released_by uuid,
  CHECK((released_at IS NULL)=(released_by IS NULL)),
  FOREIGN KEY(project_id,environment) REFERENCES {{schema}}.privacy_scopes(project_id,environment)
)`,
    `CREATE TABLE {{schema}}.privacy_retries (
  project_id uuid NOT NULL, environment text NOT NULL, record_kind text NOT NULL, record_id uuid NOT NULL,
  next_at timestamptz NOT NULL, failures integer NOT NULL CHECK(failures>0),
  PRIMARY KEY(project_id,environment,record_kind,record_id), FOREIGN KEY(project_id,environment) REFERENCES {{schema}}.privacy_scopes(project_id,environment)
)`,
    `CREATE TABLE {{schema}}.privacy_diagnostics (
  id uuid PRIMARY KEY, project_id uuid NOT NULL, environment text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), expires_at timestamptz NOT NULL,
  approval_ref uuid NOT NULL, ciphertext bytea NOT NULL,
  CHECK(expires_at<=created_at+interval '30 days'),
  FOREIGN KEY(project_id,environment) REFERENCES {{schema}}.privacy_scopes(project_id,environment)
)`,
    `CREATE TABLE {{schema}}.privacy_corrections (
  request_id uuid PRIMARY KEY REFERENCES {{schema}}.privacy_requests(id), payment_id uuid NOT NULL, evidence_ref uuid NOT NULL
)`,
    ...["privacy_scopes","privacy_requests","privacy_holds","privacy_retries","privacy_diagnostics","privacy_corrections"].map(table=>
      `REVOKE ALL ON TABLE {{schema}}.${table} FROM PUBLIC, ${restricted}`),
    `REVOKE ALL ON FUNCTION {{schema}}.cleanup_expired() FROM PUBLIC, ${restricted}`,
    `CREATE OR REPLACE FUNCTION {{schema}}.cleanup_expired() RETURNS void
      LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $retired$
      BEGIN RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='legacy cleanup retired'; END;
      $retired$`,
    `CREATE FUNCTION {{schema}}.privacy_ready(p uuid,e text,i text,n uuid,worker boolean,pending boolean DEFAULT false) RETURNS boolean
      LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $ready$
      SELECT coalesce(nullif(current_setting('role'),'none'),session_user::text) =
        CASE WHEN worker THEN '${roles.cleanup}' ELSE '${roles.runtime}' END
        AND EXISTS (SELECT 1 FROM {{schema}}.privacy_scopes s
        WHERE s.project_id=p AND s.environment=e AND s.installation_id=i AND s.ready<>pending AND s.readiness_nonce=n)
      $ready$`,
    `REVOKE ALL ON FUNCTION {{schema}}.privacy_ready(uuid,text,text,uuid,boolean,boolean) FROM PUBLIC, ${restricted}`,
    `GRANT EXECUTE ON FUNCTION {{schema}}.privacy_ready(uuid,text,text,uuid,boolean,boolean) TO "${roles.runtime}", "${roles.cleanup}"`,
    // Admission stamps the epoch only after the lease row is locked. A restore cannot
    // turn an existing lease into current work, even if the database clock moves.
    `CREATE FUNCTION {{schema}}.privacy_stamp_sweep() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $stamp$
      BEGIN
        IF NEW.job_key='repair:sweep' AND (TG_OP='INSERT' OR NEW.generation IS DISTINCT FROM OLD.generation) THEN
          UPDATE {{schema}}.privacy_scopes SET sweep_generation=NEW.generation,
            sweep_epoch=CASE WHEN ready THEN readiness_nonce ELSE NULL END
            WHERE project_id=NEW.project_id AND environment=NEW.environment;
        END IF;
        RETURN NEW;
      END;
      $stamp$`,
    `REVOKE ALL ON FUNCTION {{schema}}.privacy_stamp_sweep() FROM PUBLIC, ${restricted}`,
    `CREATE TRIGGER privacy_sweep_epoch AFTER INSERT OR UPDATE OF generation ON {{schema}}.job_leases
      FOR EACH ROW EXECUTE FUNCTION {{schema}}.privacy_stamp_sweep()`,
    // Scope locking serializes current-hold imports, release and cleanup even from SQL clients.
    `CREATE FUNCTION {{schema}}.privacy_hold_lock() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $hold$
      BEGIN
        IF TG_OP='UPDATE' AND (OLD.project_id,OLD.environment,OLD.record_kind,OLD.record_id)
          IS DISTINCT FROM (NEW.project_id,NEW.environment,NEW.record_kind,NEW.record_id) THEN
          RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='immutable hold identity';
        END IF;
        PERFORM 1 FROM {{schema}}.privacy_scopes WHERE project_id=NEW.project_id AND environment=NEW.environment FOR UPDATE;
        RETURN NEW;
      END;
      $hold$`,
    `REVOKE ALL ON FUNCTION {{schema}}.privacy_hold_lock() FROM PUBLIC, ${restricted}`,
    `CREATE TRIGGER privacy_hold_mutex BEFORE INSERT OR UPDATE ON {{schema}}.privacy_holds
      FOR EACH ROW EXECUTE FUNCTION {{schema}}.privacy_hold_lock()`,
    `CREATE FUNCTION {{schema}}.privacy_due(p uuid,e text,w integer)
      RETURNS TABLE(kind text,id uuid,due_at timestamptz)
      LANGUAGE sql SET search_path=pg_catalog AS $due$
      SELECT 'capability',t.id,least(t.expires_at,t.revoked_at) FROM {{schema}}.checkout_tokens t
        WHERE t.project_id=p AND t.environment=e AND least(t.expires_at,t.revoked_at)<=clock_timestamp()
      UNION ALL SELECT 'session',t.id,least(t.expires_at,t.revoked_at) FROM {{schema}}.admin_sessions t
        WHERE t.project_id=p AND t.environment=e AND least(t.expires_at,t.revoked_at)<=clock_timestamp()
      UNION ALL SELECT 'network',t.id,t.created_at+w*interval '1 millisecond' FROM {{schema}}.login_attempts t
        WHERE t.project_id=p AND t.environment=e AND w IS NOT NULL AND t.created_at+w*interval '1 millisecond'<=clock_timestamp()
      UNION ALL SELECT 'cache',t.id,t.cache_until FROM {{schema}}.idempotency_keys t
        WHERE t.project_id=p AND t.environment=e AND t.state IN ('completed','rejected') AND t.safe_response IS NOT NULL AND t.cache_until<=clock_timestamp()
      UNION ALL SELECT 'diagnostic',t.id,least(t.expires_at,t.created_at+interval '30 days') FROM {{schema}}.privacy_diagnostics t
        WHERE t.project_id=p AND t.environment=e AND least(t.expires_at,t.created_at+interval '30 days')<=clock_timestamp()
      $due$`,
    `REVOKE ALL ON FUNCTION {{schema}}.privacy_due(uuid,text,integer) FROM PUBLIC, ${restricted}`,
    `CREATE FUNCTION {{schema}}.privacy_backlog(p uuid,e text,i text,n uuid)
      RETURNS TABLE(remaining bigint,oldest_at timestamptz)
      LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $backlog$
      DECLARE w integer;
      BEGIN
        IF coalesce(nullif(current_setting('role'),'none'),session_user::text) <> '${roles.cleanup}' THEN
          RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='cleanup role required';
        END IF;
        SELECT network_window_ms INTO w FROM {{schema}}.privacy_scopes s
          WHERE s.project_id=p AND s.environment=e AND s.installation_id=i AND s.ready AND s.readiness_nonce=n FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='privacy unavailable'; END IF;
        RETURN QUERY SELECT count(*), min(d.due_at) FROM {{schema}}.privacy_due(p,e,w) d;
      END;
      $backlog$`,
    `REVOKE ALL ON FUNCTION {{schema}}.privacy_backlog(uuid,text,text,uuid) FROM PUBLIC, ${restricted}`,
    `GRANT EXECUTE ON FUNCTION {{schema}}.privacy_backlog(uuid,text,text,uuid) TO "${roles.cleanup}"`,
    // Lock the sweep before the scope; restoration serializes against this mutation.
    // The active nonce and admission stamp reject otherwise-live pre-restore leases.
    // The scope row enforces the generation's cumulative quota.
    `CREATE FUNCTION {{schema}}.privacy_cleanup_one(p uuid,e text,i text,j uuid,o uuid,g bigint,n uuid)
      RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $cleanup$
      DECLARE w integer; target record; changed integer; expiry timestamptz; used integer;
      BEGIN
        IF coalesce(nullif(current_setting('role'),'none'),session_user::text) <> '${roles.cleanup}' THEN
          RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='cleanup role required';
        END IF;
        SELECT lease_until INTO expiry FROM {{schema}}.job_leases l
          WHERE l.id=j AND l.project_id=p AND l.environment=e AND l.job_key='repair:sweep'
            AND l.lease_owner=o AND l.generation=g AND l.lease_until>clock_timestamp() FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='cleanup lease unavailable'; END IF;
        SELECT network_window_ms,CASE WHEN cleanup_generation=g THEN cleanup_count ELSE 0 END INTO w,used
          FROM {{schema}}.privacy_scopes s WHERE s.project_id=p AND s.environment=e AND s.installation_id=i AND s.ready AND s.readiness_nonce=n
            AND s.sweep_generation=g AND s.sweep_epoch=n FOR UPDATE;
        IF NOT FOUND OR used>=25 OR expiry<=clock_timestamp() THEN
          RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='cleanup unavailable';
        END IF;
        SELECT d.* INTO target FROM {{schema}}.privacy_due(p,e,w) d
          WHERE NOT EXISTS (SELECT 1 FROM {{schema}}.privacy_holds h WHERE h.project_id=p AND h.environment=e
            AND h.record_kind=d.kind AND h.record_id=d.id AND h.released_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM {{schema}}.privacy_retries r WHERE r.project_id=p AND r.environment=e
            AND r.record_kind=d.kind AND r.record_id=d.id AND r.next_at>clock_timestamp())
          ORDER BY d.due_at,d.kind,d.id LIMIT 1;
        IF NOT FOUND THEN RETURN 'empty'; END IF;
        UPDATE {{schema}}.privacy_scopes SET cleanup_generation=g,cleanup_count=used+1 WHERE project_id=p AND environment=e;
        BEGIN
          CASE target.kind
            WHEN 'capability' THEN DELETE FROM {{schema}}.checkout_tokens WHERE project_id=p AND environment=e AND id=target.id AND least(expires_at,revoked_at)<=clock_timestamp();
            WHEN 'session' THEN DELETE FROM {{schema}}.admin_sessions WHERE project_id=p AND environment=e AND id=target.id AND least(expires_at,revoked_at)<=clock_timestamp();
            WHEN 'network' THEN DELETE FROM {{schema}}.login_attempts WHERE project_id=p AND environment=e AND id=target.id AND created_at+w*interval '1 millisecond'<=clock_timestamp();
            WHEN 'cache' THEN UPDATE {{schema}}.idempotency_keys SET safe_response=NULL WHERE project_id=p AND environment=e AND id=target.id AND state IN ('completed','rejected') AND cache_until<=clock_timestamp() AND safe_response IS NOT NULL;
            WHEN 'diagnostic' THEN DELETE FROM {{schema}}.privacy_diagnostics WHERE project_id=p AND environment=e AND id=target.id AND least(expires_at,created_at+interval '30 days')<=clock_timestamp();
          END CASE;
          GET DIAGNOSTICS changed=ROW_COUNT;
          DELETE FROM {{schema}}.privacy_retries WHERE project_id=p AND environment=e AND record_kind=target.kind AND record_id=target.id;
        EXCEPTION WHEN integrity_constraint_violation THEN
          INSERT INTO {{schema}}.privacy_retries(project_id,environment,record_kind,record_id,next_at,failures)
            VALUES(p,e,target.kind,target.id,clock_timestamp()+interval '1 minute',1)
            ON CONFLICT(project_id,environment,record_kind,record_id) DO UPDATE
            SET next_at=excluded.next_at,failures=least(privacy_retries.failures+1,1000000);
          changed=-1;
        END;
        IF expiry<=clock_timestamp() THEN RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='cleanup lease expired'; END IF;
        RETURN CASE changed WHEN 1 THEN 'changed' WHEN -1 THEN 'retry' ELSE 'skipped' END;
      END;
      $cleanup$`,
    `REVOKE ALL ON FUNCTION {{schema}}.privacy_cleanup_one(uuid,text,text,uuid,uuid,bigint,uuid) FROM PUBLIC, ${restricted}`,
    `GRANT EXECUTE ON FUNCTION {{schema}}.privacy_cleanup_one(uuid,text,text,uuid,uuid,bigint,uuid) TO "${roles.cleanup}"`
  ]});
}

/** Current internal installer; the first three version definitions are unchanged. */
export function installationMigrations(roles: InstallationRoles) {
  return [...throughV3(roles),createPrivacyMigration(roles)];
}
