import { Pool } from "pg";
import { parseConfig, parseEncryptionKeys } from "../../../src/foundation/config";
import { createDatabaseClientFromConfig } from "../../../src/infra/database/client";
import type { DatabaseSchema } from "../../../src/infra/database/schema";
import { runTransaction } from "../../../src/infra/database/transaction";
import { prepareRewrap, type SecretContext } from "../../../src/infra/vault/cipher";
import { commitRewrap, readRewrapCandidate } from "../../../src/infra/vault/storage";
import type { CredentialEvidence } from "../../../src/infra/vault/eligibility";
import { SurvivingAuthority } from "./authority";

process.once("message", async (input: {
  databaseUrl: string; role: string; schema: string; directory: string; context: SecretContext; evidence: CredentialEvidence;
}) => {
  const pool = new Pool({ connectionString: input.databaseUrl, options: `-c role=${input.role}`, max: 1 });
  const db = createDatabaseClientFromConfig<DatabaseSchema>(parseConfig({ environment: "test", deployment: "local", database: pool, schema: input.schema }));
  const config = parseEncryptionKeys({ ENCRYPTION_KEYS: `2:${Buffer.alloc(32, 2).toString("base64")},1:${Buffer.alloc(32, 1).toString("base64")}` });
  const salt = Buffer.alloc(32, 3);
  const authority = new SurvivingAuthority(input.directory);
  try {
    const old = await runTransaction(db, tx => readRewrapCandidate(tx, input.context, [input.evidence]));
    if (old.status !== "committed") throw new Error("Candidate read failed");
    const replacement = await prepareRewrap(config, salt, input.context, old.value, authority);
    if (!replacement) throw new Error("Already rotated");
    const result = await runTransaction(db, tx => commitRewrap(tx, input.context, old.value, replacement, [input.evidence], authority, config, salt));
    if (result.status !== "committed" || !result.value) throw new Error("Rotation failed");
    process.send!({ boundary: "oneRowCommitted" });
    // The parent kills this process before it can continue its inventory.
  } catch { process.send!({ boundary: "unexpectedFailure" }); }
});
