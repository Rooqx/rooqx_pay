import { Pool } from "pg";
import { parseConfig } from "../../../src/foundation/config";
import { createDatabaseClientFromConfig, type PgPoolLike, type PgQueryConfig } from "../../../src/infra/database/client";
import type { DatabaseSchema } from "../../../src/infra/database/schema";
import { runTransaction } from "../../../src/infra/database/transaction";
import { completeLocalCommand, type CommandLease } from "../../../src/orchestration/idempotency/commands";
import { grant, spend } from "../../../src/domain/credits/ledger";

/** Suspends the worker at an observed SQL boundary until the parent kills it. */
async function stoppedAt(boundary: string): Promise<never> {
  process.send!({ boundary });
  return new Promise(() => {});
}
process.once("message", async (input: {
  databaseUrl: string; role: string; schema: string; lease: CommandLease;
  kind: "grant" | "spend"; boundary: "beforeCommit" | "afterCommit";
}) => {
  const pool = new Pool({ connectionString: input.databaseUrl, max: 1, options: `-c role=${input.role}` });
  const fault: PgPoolLike = {
    query: () => { throw new Error("Use the pinned transaction connection"); },
    async connect() {
      const c = await pool.connect();
      return {
        async query<Row>(config: PgQueryConfig) {
          if (config.text === "COMMIT" && input.boundary === "beforeCommit") await stoppedAt("beforeCommit");
          const result = await c.query({ text: config.text, values: [...(config.values ?? [])],
            ...(config.types === undefined ? {} : { types: config.types }) });
          // PostgreSQL has acknowledged COMMIT, but runTransaction and the caller have no reply.
          if (config.text === "COMMIT") await stoppedAt("afterCommit");
          return { command: result.command, rows: result.rows as Row[], rowCount: result.rowCount };
        },
        release: error => c.release(error)
      };
    }
  };
  const db = createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({
    environment: "test", deployment: "local", database: fault, schema: input.schema
  }));
  try {
    await runTransaction(db, tx => completeLocalCommand(tx, input.lease, async (t, groupId) => {
      const command = { projectId: input.lease.projectId, environment: input.lease.environment,
        customerId: input.lease.ownerScope, groupId, reason: "synthetic-exit" };
      if (input.kind === "grant") return grant(t, command, 8n);
      const result = await spend(t, command, 8n);
      if (result.status !== "applied") throw new Error("Synthetic balance was insufficient");
      return result.groupId;
    }));
    throw new Error("Crash boundary was not reached");
  } catch {
    process.send!({ boundary: "unexpectedFailure" });
    await db.close();
    await pool.end();
    process.exitCode = 1;
  }
});
