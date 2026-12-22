import { defineMigration } from "./history";
import { rolePreflightSql, validateInstallationRoles, type InstallationRoles } from "./grants";
import { createInitialMigration } from "./001_init";

/** Forward upgrade: existing lease rows remain unmeasured; no synthetic backfill. */
export function createBacklogMigration(input:InstallationRoles) {
  const roles=validateInstallationRoles(input);
  return defineMigration({version:2,name:"002_recovery_backlog",steps:[
    rolePreflightSql(roles),
    `ALTER TABLE {{schema}}.job_leases
      ADD COLUMN backlog_measured_at timestamptz,
      ADD COLUMN backlog_oldest_due_at timestamptz,
      ADD COLUMN backlog_remaining bigint,
      ADD CONSTRAINT repair_backlog_sample CHECK (
        (backlog_measured_at IS NULL AND backlog_oldest_due_at IS NULL AND backlog_remaining IS NULL)
        OR (job_key='repair:sweep' AND backlog_measured_at IS NOT NULL AND backlog_remaining IS NOT NULL
          AND backlog_remaining>=0 AND (backlog_remaining<>0 OR backlog_oldest_due_at IS NULL)))`,
    `GRANT UPDATE (backlog_measured_at,backlog_oldest_due_at,backlog_remaining) ON {{schema}}.job_leases TO "${roles.runtime}"`
  ]});
}

/** Current internal installation sequence; version 1 definition and checksum are unchanged. */
export function installationMigrations(roles:InstallationRoles) {
  return [createInitialMigration(roles),createBacklogMigration(roles)];
}
