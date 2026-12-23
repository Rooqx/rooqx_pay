import { sql } from "kysely";
import { RooqxError } from "../../foundation/errors";
import { runTransaction } from "../../infra/database/transaction";
import type { RepairDb, RepairScope, RepairTx } from "../reconciliation/leases";

/** Commit a database-only operation; unknown commits are not silently retried. */
export async function privacyTransaction<T>(db:RepairDb,work:(tx:RepairTx)=>Promise<T>):Promise<T> {
  try {
    const result=await runTransaction(db,work);
    if(result.status==="committed") return result.value;
  } catch { /* Database and verifier details are never returned to privacy callers. */ }
  throw new RooqxError("OUTCOME_UNKNOWN");
}

/** A durable per-scope mutex shared by cleanup, holds and rights mutations.
 * The integration owner must provision the installation binding before enabling any operation.
 */
export async function lockPrivacyScope(tx:RepairTx,scope:RepairScope,installationId:string):Promise<void> {
  const row=await sql`SELECT 1 FROM privacy_scopes WHERE project_id=${scope.projectId} AND environment=${scope.environment}
    AND installation_id=${installationId} FOR UPDATE`.execute(tx.db);
  if(row.rows.length!==1) throw new RooqxError("VALIDATION_ERROR");
}
