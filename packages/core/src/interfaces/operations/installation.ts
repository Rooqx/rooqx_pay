import { emptyInstallationChecks, inspectInstallation, type InstallationCheck, verifiedMigrationPool } from "../../infra/database/installation-diagnostics";
import { createMigrationAuthority, runMigrations, type MigrationAuthority } from "../../infra/database/migrations/runner";
import { installationMigrations } from "../../infra/database/migrations/007_plan_bindings";
import { RooqxError } from "../../foundation/errors";
import { validateOperation, type InstallationTarget } from "./target";

export type { InstallationTarget, InstallationRoles } from "./target";
export type { InstallationCheck, InstallationCheckName, InstallationCheckReason } from "../../infra/database/installation-diagnostics";

/** A trusted runtime-only credential and explicit installation target. */
export interface DoctorInstallationInput {
  readonly target: InstallationTarget;
  readonly runtimeConnectionUrl: string;
}
/** Ordered, redacted check results; unavailable history is not verified. */
export interface DoctorInstallationResult {
  readonly checks: readonly InstallationCheck[];
  readonly sweep?: import("./sweep").InstalledSweepResult;
}

/** Inspect an installation using one bounded read-only transaction; never uses owner credentials. */
export async function doctorInstallation(input:DoctorInstallationInput):Promise<DoctorInstallationResult> {
  try {
    const {database,target}=validateOperation(input,"runtimeConnectionUrl");
    return {checks:await inspectInstallation(database,target)};
  } catch {
    const checks=emptyInstallationChecks();
    checks[0]={check:"connectivity",status:"fail",reason:"invalid_configuration"};
    return {checks};
  }
}

/** Dedicated installation owner credential; never use the application's runtime URL. */
export interface MigrateInstallationInput {
  readonly target: InstallationTarget;
  readonly ownerConnectionUrl: string;
}
/**
 * Only confirmed applied results carry counts. Unknown results require operator reconciliation;
 * failed means an unsuccessful invocation, not a promised rollback.
 */
export type MigrateInstallationResult =
  | {readonly status:"applied";readonly appliedCount:number;readonly alreadyAppliedCount:number;readonly cleanupFailed:boolean}
  | {readonly status:"rolled_back";readonly reason:"serialization_failure"|"deadlock_detected"}
  | {readonly status:"outcome_unknown";readonly reason:"commit_unconfirmed"|"runner_failed"}
  | {readonly status:"failed";readonly reason:"invalid_configuration"|"preflight_rejected"|"runner_rejected"};

/**
 * Install the registered transactional migrations once, using a dedicated owned connection.
 * Lock acquisition is bounded to ten seconds. A confirmed commit remains applied even if
 * closing the authority fails. Reconcile an unknown outcome before a deliberate retry.
 */
export async function migrateInstallation(input:MigrateInstallationInput):Promise<MigrateInstallationResult>{
  let authority:MigrationAuthority|undefined;
  let admitted=false;
  let result:MigrateInstallationResult={status:"failed",reason:"invalid_configuration"};
  try {
    const {target,url}=validateOperation(input,"ownerConnectionUrl");
    const migrations=installationMigrations(target.roles);
    authority=createMigrationAuthority({connectionUrl:url,schema:target.schema,expectedOwner:target.roles.owner,
      // The internal factory uses core's Pool configuration and verifies identity inside
      // the runner's pinned BEGIN, before any migration SQL or lock acquisition.
      poolFactory:config=>verifiedMigrationPool(config,target,()=>{admitted=true;}),
      poolOptions:{connectionTimeoutMillis:5000,idleTimeoutMillis:5000,statementTimeoutMillis:30000,queryTimeoutMillis:35000}});
    const outcome=await runMigrations({authority,migrations,installationRoles:target.roles,lockTimeoutMs:10000,statementTimeoutMs:30000});
    switch(outcome.status){
      case "applied": result={status:"applied",appliedCount:outcome.applied.length,
        alreadyAppliedCount:outcome.alreadyApplied.length,cleanupFailed:outcome.cleanupFailed};break;
      case "rolled_back": result={status:"rolled_back",reason:outcome.reason};break;
      case "outcome_unknown":result={status:"outcome_unknown",reason:"commit_unconfirmed"};break;
    }
  } catch(error) {
    // The runner distinguishes proven rollbacks and uncertain commits. Do not relabel
    // an arbitrary exception as a rollback, even when it looks like a database error.
    // The locked installation policy check rejects via VALIDATION_ERROR before COMMIT.
    result=!authority?{status:"failed",reason:"invalid_configuration"}:
      !admitted?{status:"failed",reason:"preflight_rejected"}:
      error instanceof RooqxError&&error.code==="VALIDATION_ERROR"?{status:"failed",reason:"runner_rejected"}:
      {status:"outcome_unknown",reason:"runner_failed"};
  } finally {
    if(authority){
      try {await authority.close();}
      catch {
        if(result.status==="applied")result={...result,cleanupFailed:true};
        // Preserve the primary outcome; never infer that an uncertain commit rolled back.
      }
    }
  }
  return result;
}
