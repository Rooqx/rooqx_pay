import { sql } from "kysely";
import type { DatabaseSchema } from "./schema";
import type { DatabaseTransaction } from "./transaction";
import { generateUuidV7 } from "./uuid";

/** Persist advisory lane preference across restarts. This row conveys no execution authority. */
export async function missingDateTurn(tx: DatabaseTransaction<DatabaseSchema>,
  scope: { projectId: string; environment: "test" | "live" }, key: string): Promise<boolean> {
  const row = (await sql<{ missing: boolean }>`
    INSERT INTO job_leases(id,project_id,environment,job_key,generation)
    SELECT ${generateUuidV7()}::uuid,${scope.projectId}::uuid,${scope.environment},${key},1
    WHERE EXISTS(SELECT 1 FROM projects WHERE id=${scope.projectId}::uuid)
    ON CONFLICT(project_id,environment,job_key) DO UPDATE SET generation=job_leases.generation+1
    RETURNING generation%2=1 AS missing
  `.execute(tx.db)).rows[0];
  // An absent project has no claimable work or authority to create an advisory row.
  return row?.missing??false;
}
