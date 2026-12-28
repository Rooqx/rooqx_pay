import { Pool } from "pg";
import type { ValidatedDatabaseConfig } from "../../foundation/config";
import { acquireManagedConnection, createDatabaseClient, type ManagedConnection, type OwnedPgPoolConfig, type PgPoolLike, type PgPoolClientLike, type PgQueryConfig, type PgQueryResult } from "./client";
import { installationMigrations } from "./migrations/007_plan_bindings";
import type { InstallationRoles } from "./migrations/grants";
import { InstallationCleanupError, readOnlyInstallation } from "./read-only-installation";

/** Names describe bounded checks, not comprehensive installation qualification. */
export type InstallationCheckName = "connectivity" | "runtime_identity" | "schema_owner" | "runtime_permissions" | "migration_history";
export type InstallationCheckReason = "not_checked" | "invalid_configuration" | "connected" | "connection_failed" |
  "identity_verified" | "identity_mismatch" | "schema_verified" | "schema_missing" | "schema_mismatch" |
  "permissions_verified" | "permissions_mismatch" | "objects_missing" | "history_missing" |
  "history_unreadable" | "history_verified" | "history_mismatch" | "probe_failed" | "cleanup_failed";
export interface InstallationCheck {
  readonly check: InstallationCheckName;
  readonly status: "pass" | "fail" | "unavailable";
  readonly reason: InstallationCheckReason;
}
type Target = {readonly databaseName:string; readonly schema:string; readonly roles:InstallationRoles};
type Database = Extract<ValidatedDatabaseConfig,{kind:"url"}>;
const names: readonly InstallationCheckName[] = ["connectivity","runtime_identity","schema_owner","runtime_permissions","migration_history"];
export function emptyInstallationChecks(reason: InstallationCheckReason = "not_checked"): InstallationCheck[] {
  return names.map(check => ({check,status:"unavailable",reason}));
}

// Exact relation inventory for migrations 001–007. This checks ownership and kind, not every column or trigger.
const tables = [
  "projects","merchant_provider_accounts","credential_versions","encrypted_secrets","customers","customer_provider_links",
  "provider_plans","plan_preparations","plan_bindings","idempotency_keys","orders","order_revisions","checkout_sessions","checkout_tokens","subscriptions",
  "trial_claims","billing_occurrences","provider_transactions","payments","purchase_receipts","entitlement_grants","refunds",
  "adjustment_cases","payment_events","subscription_events","credit_buckets","credit_ledger_entries","refund_assessments",
  "webhook_events","hook_deliveries","job_leases","recovery_cursors","admin_sessions","login_attempts","audit_logs",
  "privacy_scopes","privacy_requests","privacy_holds","privacy_retries","privacy_diagnostics","privacy_corrections",
  "rqxp_schema_migrations"
] as const;

type Identity = {database_name:string; session_name:string; current_name:string; read_only:string; isolation:string; elevated:boolean; membership:boolean};
async function readIdentity(conn: ManagedConnection): Promise<Identity | undefined> {
  return (await conn.queryRaw<Identity>(`SELECT pg_catalog.current_database() AS database_name,
    SESSION_USER AS session_name, CURRENT_USER AS current_name,
    pg_catalog.current_setting('transaction_read_only') AS read_only,
    pg_catalog.current_setting('transaction_isolation') AS isolation,
    (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls) AS elevated,
    EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid) AS membership
    FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER`)).rows[0];
}

/** Owns a single bounded read-only transaction; rollback and release even after a rejected identity. */
async function withReadOnly<T>(database: Database, schema: string, run: (conn:ManagedConnection)=>Promise<T>): Promise<T> {
  const client = createDatabaseClient({database,schema,poolOptions:{maxConnections:1,connectionTimeoutMillis:5000,
    idleTimeoutMillis:5000,statementTimeoutMillis:5000,queryTimeoutMillis:7000}});
  return readOnlyInstallation(() => acquireManagedConnection(client), run, () => client.close());
}

/** Read catalog posture and, only if authorized, a bounded prefix of the protected history. */
export async function inspectInstallation(database: Database, target: Target): Promise<InstallationCheck[]> {
  const checks = emptyInstallationChecks();
  let stage = 0;
  const set = (index:number,status:InstallationCheck["status"],reason:InstallationCheckReason) => {
    checks[index] = {check:names[index]!,status,reason};
  };
  try {
    await withReadOnly(database,target.schema,async conn => {
      set(0,"pass","connected");stage=1;
      const i = await readIdentity(conn);
      if (i?.database_name !== target.databaseName || i.session_name !== target.roles.runtime ||
          i.current_name !== target.roles.runtime || i.read_only !== "on" || i.isolation !== "repeatable read" || i.elevated !== false || i.membership !== false) {
        set(1,"fail","identity_mismatch");return;
      }
      set(1,"pass","identity_verified");stage=2;
      const schema = (await conn.queryRaw<{owner_name:string; usage:boolean; create:boolean; grantable:boolean}>(`
        SELECT r.rolname AS owner_name, pg_catalog.has_schema_privilege(n.oid,'USAGE') AS usage,
          pg_catalog.has_schema_privilege(n.oid,'CREATE') AS create,
          pg_catalog.has_schema_privilege(n.oid,'USAGE WITH GRANT OPTION') AS grantable
        FROM pg_catalog.pg_namespace n JOIN pg_catalog.pg_roles r ON r.oid=n.nspowner
        WHERE n.nspname=$1`,[target.schema])).rows[0];
      if (!schema) {set(2,"fail","schema_missing");return;}
      if (schema.owner_name !== target.roles.owner) {set(2,"fail","schema_mismatch");return;}
      set(2,"pass","schema_verified");stage=3;
      if (schema.usage !== true || schema.create !== false || schema.grantable !== false) {
        set(3,"fail","permissions_mismatch");return;
      }
      const objects = (await conn.queryRaw<{name:string; kind:string; owner_name:string; row_security:boolean; write_access:boolean; can_read:boolean; public_priv:boolean; foreign_write:boolean}>(`
        SELECT c.relname AS name, c.relkind AS kind, r.rolname AS owner_name, c.relrowsecurity AS row_security,
          pg_catalog.has_table_privilege(c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            OR pg_catalog.has_any_column_privilege(c.oid,'INSERT,UPDATE,REFERENCES') AS write_access,
          CASE WHEN c.relkind='r' AND c.relname='rqxp_schema_migrations' THEN
            (SELECT count(*)=3 AND pg_catalog.bool_and(pg_catalog.has_column_privilege(c.oid,a.attnum,'SELECT'))
              FROM pg_catalog.pg_attribute a WHERE a.attrelid=c.oid AND a.attname IN ('version','name','checksum') AND NOT a.attisdropped)
            ELSE false END AS can_read,
          EXISTS (SELECT 1 FROM pg_catalog.aclexplode(c.relacl) acl WHERE acl.grantee=0)
            OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) acl
              WHERE a.attrelid=c.oid AND NOT a.attisdropped AND acl.grantee=0) AS public_priv,
          EXISTS (SELECT 1 FROM pg_catalog.aclexplode(c.relacl) acl WHERE acl.grantee<>c.relowner
            AND acl.privilege_type IN ('INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'))
            OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) acl
              WHERE a.attrelid=c.oid AND NOT a.attisdropped AND acl.grantee<>c.relowner
              AND acl.privilege_type IN ('INSERT','UPDATE','REFERENCES')) AS foreign_write
        FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        JOIN pg_catalog.pg_roles r ON r.oid=c.relowner
        WHERE n.nspname=$1 AND c.relname=ANY($2::text[])`,[target.schema,[...tables,"payment_report"]])).rows;
      const history = objects.find(o=>o.name==="rqxp_schema_migrations");
      if (!history) {set(3,"fail","history_missing");set(4,"fail","history_missing");return;}
      if (history.kind!=="r" || history.owner_name!==target.roles.owner || history.row_security!==false || history.write_access!==false || history.foreign_write!==false || history.public_priv!==false) {
        set(3,"fail","permissions_mismatch");return;
      }
      if (!tables.every(name=>objects.some(o=>o.name===name&&o.kind==="r"&&o.owner_name===target.roles.owner)) ||
          !objects.some(o=>o.name==="payment_report"&&o.kind==="v"&&o.owner_name===target.roles.owner)) {
        set(3,"fail","objects_missing");return;
      }
      // The new immutable table requires exactly runtime SELECT/INSERT, no delegation or
      // unrelated direct/column grants. A missing or changed table never qualifies as current.
      const preparation = (await conn.queryRaw<{safe:boolean}>(`
        SELECT NOT c.relrowsecurity
          AND pg_catalog.has_table_privilege(c.oid,'SELECT')
          AND pg_catalog.has_table_privilege(c.oid,'INSERT')
          AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(c.relacl) a
            WHERE a.grantee<>c.relowner AND (a.grantee<>CURRENT_USER::pg_catalog.regrole
              OR a.is_grantable OR a.privilege_type NOT IN ('SELECT','INSERT')))
          AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute col CROSS JOIN LATERAL pg_catalog.aclexplode(col.attacl) a
            WHERE col.attrelid=c.oid AND NOT col.attisdropped AND a.grantee<>c.relowner)
          AND EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid
            WHERE t.tgrelid=c.oid AND t.tgname='protect_history' AND t.tgenabled='O' AND t.tgtype=58
              AND p.proname='reject_change' AND p.pronamespace=c.relnamespace)
          AND EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid=c.oid
            AND k.contype='f' AND k.convalidated AND k.confdeltype='r'
            GROUP BY k.conrelid HAVING count(*)=3) AS safe
        FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=$1 AND c.relname='plan_preparations'`,[target.schema])).rows[0];
      if (preparation?.safe!==true) {set(3,"fail","permissions_mismatch");return;}
      const preparationColumns = (await conn.queryRaw<{name:string; type:string; required:boolean; generated:string}>(`
        SELECT a.attname AS name, pg_catalog.format_type(a.atttypid,a.atttypmod) AS type,
          a.attnotnull AS required, a.attgenerated AS generated
        FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=$1 AND c.relname='plan_preparations' AND a.attnum>0 AND NOT a.attisdropped
        ORDER BY a.attnum`,[target.schema])).rows;
      const expectedPreparationColumns = [
        ["id","uuid"],["command_id","uuid"],["project_id","uuid"],["environment","text"],["account_id","uuid"],
        ["command_owner_scope","text"],["operation_kind","text"],["installation_id","text"],["provider","text"],
        ["plan_key","text"],["revision","integer"],["predecessor_id","uuid"],["predecessor_revision","integer"],
        ["amount_minor","bigint"],["currency","text"],["billing_interval","text"],["product_revision","jsonb"],
        ["features","jsonb"],["format_version","integer"],["hash_version","integer"],["request_hash","text"],
        ["created_at","timestamp with time zone"]
      ];
      if (preparationColumns.length!==expectedPreparationColumns.length ||
          !expectedPreparationColumns.every(([name,type],i)=> {
            const c=preparationColumns[i], generated=i===5||i===6;
            return c!==undefined&&c.name===name&&c.type===type&&c.generated===(generated?"s":"")&&
              c.required===!(generated||i===11||i===12);
          })) {set(3,"fail","permissions_mismatch");return;}
      const bindingSafe = (await conn.queryRaw<{safe:boolean}>(`
        SELECT NOT c.relrowsecurity AND has_table_privilege(c.oid,'SELECT') AND has_table_privilege(c.oid,'INSERT')
          AND NOT EXISTS(SELECT 1 FROM aclexplode(c.relacl) a WHERE a.grantee<>c.relowner AND
            (a.grantee<>CURRENT_USER::regrole OR a.is_grantable OR a.privilege_type NOT IN ('SELECT','INSERT')))
          AND NOT EXISTS(SELECT 1 FROM pg_attribute col CROSS JOIN LATERAL aclexplode(col.attacl) a
            WHERE col.attrelid=c.oid AND NOT col.attisdropped AND a.grantee<>c.relowner)
          AND EXISTS(SELECT 1 FROM pg_constraint k WHERE k.conrelid=c.oid AND k.contype='f' AND k.convalidated AND k.confdeltype='r')
          AND (SELECT count(*) FROM pg_trigger t JOIN pg_class r ON r.oid=t.tgrelid JOIN pg_proc p ON p.oid=t.tgfoid
            WHERE r.relnamespace=c.relnamespace AND p.pronamespace=c.relnamespace AND t.tgenabled='O'
            AND ((r.relname='plan_bindings' AND t.tgname='protect_history' AND t.tgtype=58 AND p.proname='reject_change')
              OR (r.relname='plan_bindings' AND t.tgname='guard_plan_binding_insert' AND p.proname=t.tgname)
              OR (r.relname='idempotency_keys' AND t.tgname IN ('guard_plan_command','guard_plan_command_truncate') AND p.proname=t.tgname)
              OR (r.relname='audit_logs' AND t.tgname='guard_plan_audit' AND p.proname=t.tgname)
              OR (t.tgname IN ('plan_binding_final','plan_command_final','plan_binding_audit_final')
                AND p.proname='check_plan_binding_final' AND t.tgdeferrable AND t.tginitdeferred)))=8 AS safe
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=$1 AND c.relname='plan_bindings'`,[target.schema])).rows[0];
      if(bindingSafe?.safe!==true){set(3,"fail","permissions_mismatch");return;}
      const bindingColumns=(await conn.queryRaw<{name:string;type:string;required:boolean}>(`
        SELECT a.attname AS name, format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull AS required
        FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=$1 AND c.relname='plan_bindings' AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`,[target.schema])).rows;
      const expectedBindingColumns=[["command_id","uuid"],["preparation_id","uuid"],["project_id","uuid"],["environment","text"],
        ["account_id","uuid"],["installation_id","text"],["provider","text"],["plan_key","text"],["revision","integer"],
        ["format_version","integer"],["hash_version","integer"],["request_hash","text"],["actor_ref","text"],["generation","bigint"],
        ["lease_owner","uuid"],["verified_at","timestamp with time zone"],["approval_digest","text"],["bound_at","timestamp with time zone"]];
      if(bindingColumns.length!==expectedBindingColumns.length || !expectedBindingColumns.every(([name,type],i)=>
        bindingColumns[i]?.name===name&&bindingColumns[i]?.type===type&&bindingColumns[i]?.required===true)){
        set(3,"fail","permissions_mismatch");return;
      }
      const functions = ["reject_change","protect_binding","cleanup_expired","privacy_ready","privacy_stamp_sweep",
        "privacy_hold_lock","privacy_due","privacy_backlog","privacy_cleanup_one","protect_conversion_authority",
        "guard_plan_binding_insert","guard_plan_command","guard_plan_command_truncate","guard_plan_audit","check_plan_binding_final"];
      const installedFunctions = (await conn.queryRaw<{name:string; owner_name:string}>(`
        SELECT p.proname AS name,r.rolname AS owner_name FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace JOIN pg_catalog.pg_roles r ON r.oid=p.proowner
        WHERE n.nspname=$1 AND p.proname=ANY($2::text[]) AND p.prokind='f'`,[target.schema,functions])).rows;
      if (!functions.every(name=>installedFunctions.some(p=>p.name===name&&p.owner_name===target.roles.owner))) {
        set(3,"fail","objects_missing");return;
      }
      const columns = (await conn.queryRaw<{name:string; type:string; required:boolean}>(`
        SELECT a.attname AS name, pg_catalog.format_type(a.atttypid,a.atttypmod) AS type, a.attnotnull AS required
        FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=$1 AND c.relname='rqxp_schema_migrations' AND a.attnum>0 AND NOT a.attisdropped
        ORDER BY a.attnum`,[target.schema])).rows;
      const expectedColumns = [["version","integer"],["name","text"],["checksum","text"],["applied_at","timestamp with time zone"]];
      if (columns.length!==expectedColumns.length || !expectedColumns.every(([name,type],n)=>columns[n]?.name===name&&columns[n]?.type===type&&columns[n]?.required===true)) {
        set(3,"fail","permissions_mismatch");return;
      }
      set(3,"pass","permissions_verified");stage=4;
      if (history.can_read!==true) {set(4,"unavailable","history_unreadable");return;}
      const specs = installationMigrations(target.roles);
      // Schema is validated by the core configuration policy; no untrusted SQL fragment is admitted.
      const historyRows = (await conn.queryRaw<{version:number;name:string;checksum:string}>(
        `SELECT version,name,checksum FROM "${target.schema}".rqxp_schema_migrations ORDER BY version LIMIT $1`,[specs.length+1])).rows;
      if (historyRows.length!==specs.length || !specs.every((spec,n)=>historyRows[n]?.version===spec.version&&
          historyRows[n]?.name===spec.name&&historyRows[n]?.checksum===spec.checksum)) {set(4,"fail","history_mismatch");return;}
      set(4,"pass","history_verified");
    });
  } catch (error) {
    // Preserve completed independent checks but never convert a failed/uncertain read to a pass.
    if (error instanceof InstallationCleanupError || checks[stage]?.status==="pass") set(stage,"fail","cleanup_failed");
    else set(stage,"fail",stage===0?"connection_failed":"probe_failed");
  }
  return checks;
}

/**
 * Internal owned-pool constructor for the migration runner. Core supplies validated TLS and
 * timeout settings and owns release/close. Check the actual session inside the exact
 * transaction that will take the migration lock; transaction poolers cannot swap it between
 * an autocommit preflight and the runner's BEGIN.
 */
export function verifiedMigrationPool(config:OwnedPgPoolConfig,target:Target,onAdmission:()=>void):PgPoolLike {
  const pool=new Pool(config);
  return {
    async connect(){
      const raw=await pool.connect() as unknown as PgPoolClientLike;
      let admitted=false;
      return {
        async query<Row>(query:PgQueryConfig):Promise<PgQueryResult<Row>> {
          if(admitted)return raw.query<Row>(query);
          // The unmodified runner owns BEGIN, rollback, the advisory lock and COMMIT.
          // Do not admit any SQL until its pinned transaction's identity is verified.
          if(query.text!=="BEGIN ISOLATION LEVEL READ COMMITTED")throw Error("unexpected migration transaction");
          const begun=await raw.query<Row>(query);
          if(begun.command!=="BEGIN")return begun; // Runner discards contradictory acknowledgements.
          const parser=query.types===undefined?{}:{types:query.types};
          const identity=(await raw.query<{database_name:string;session_name:string;current_name:string}>({
            text:"SELECT pg_catalog.current_database() AS database_name, SESSION_USER AS session_name, CURRENT_USER AS current_name",
            ...parser})).rows[0];
          if(identity?.database_name!==target.databaseName||identity.session_name!==target.roles.owner||
            identity.current_name!==target.roles.owner)throw Error("owner identity rejected");
          const posture=(await raw.query<{count:number;unsafe:boolean}>({
            text:`SELECT pg_catalog.count(*)::int AS count, COALESCE(pg_catalog.bool_or(rolsuper OR rolcreaterole OR rolcreatedb
              OR rolreplication OR rolbypassrls OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid)),true) AS unsafe
              FROM pg_catalog.pg_roles r WHERE r.rolname=ANY($1::pg_catalog.text[])`,
            values:[[target.roles.runtime,target.roles.credentialWorker,target.roles.reporting,target.roles.cleanup]],...parser})).rows[0];
          if(posture?.count!==4||posture.unsafe!==false)throw Error("role preflight rejected");
          admitted=true;onAdmission();return begun;
          // A failed check throws from BEGIN; core marks the checkout unusable and discards it.
          // The server rolls back on disconnect, before any migration SQL has been dispatched.
        },
        release(error?:boolean|Error){raw.release(error);},
        on(event:string,listener:(...args:unknown[])=>unknown){return raw.on?.(event,listener);},
        off(event:string,listener:(...args:unknown[])=>unknown){return raw.off?.(event,listener);}
      };
    },
    // The runner uses only a pinned checkout; no alternate pool query path.
    query(){throw new Error("direct migration query unsupported");},
    end(){return pool.end();},
    on(event,listener){if(event!=="error")throw Error("unsupported pool event");return pool.on("error",listener);}
  };
}
