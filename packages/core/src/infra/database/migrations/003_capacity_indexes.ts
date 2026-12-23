import { defineMigration } from "./history";
import { rolePreflightSql, validateInstallationRoles, type InstallationRoles } from "./grants";
import { installationMigrations as throughV2 } from "./002_recovery_backlog";

/** Add measured lookup indexes without changing existing rows, role grants or financial constraints. */
export function createCapacityMigration(input:InstallationRoles) {
  const roles=validateInstallationRoles(input);
  return defineMigration({version:3,name:"003_capacity_indexes",steps:[
    rolePreflightSql(roles),
    // Keep the predicate static: terminal refunds need not occupy the repair
    // index, but missing dates must remain discoverable under the same scope.
    `CREATE INDEX rqxp_refund_due ON {{schema}}.refunds (project_id, environment, next_reconcile_at, id)
      WHERE status IN ('pending','sending','processing','uncertain','needs_attention')`,
    // Status admission counts a scoped hash and a rolling time range. Indexing
    // the timestamp rather than now() keeps the predicate valid over time.
    `CREATE INDEX rqxp_status_rate ON {{schema}}.login_attempts (project_id, environment, action, ip_hash, created_at DESC)`
  ]});
}

/** Current installer sequence. The historical v1/v2 definitions remain immutable. */
export function installationMigrations(roles:InstallationRoles) {
  return [...throughV2(roles),createCapacityMigration(roles)];
}
