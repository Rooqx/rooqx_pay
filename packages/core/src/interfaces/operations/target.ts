import { types } from "node:util";
import { parseConfig, validateDatabaseSchema, type ValidatedDatabaseConfig } from "../../foundation/config";
import { validateInstallationRoles, type InstallationRoles } from "../../infra/database/migrations/grants";
import { validateDatabaseName } from "../../infra/database/migrations/lock";

/** Explicit installation identity. It contains no connection credential. */
export interface InstallationTarget {
  readonly databaseName: string;
  readonly schema: string;
  readonly roles: InstallationRoles;
}
export type { InstallationRoles };

type UrlDatabase = Extract<ValidatedDatabaseConfig, { kind: "url" }>;
export interface ValidatedTarget {
  readonly target: InstallationTarget;
  readonly database: UrlDatabase;
  readonly url: string;
}
function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || types.isProxy(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      Reflect.ownKeys(value).length !== keys.length) throw new Error("invalid configuration");
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor)) throw new Error("invalid configuration");
    result[key] = descriptor.value;
  }
  return result;
}

/** Reject ambiguity before constructing any client, including implicit pg login or database selection. */
export function validateOperation(raw: unknown, field: "runtimeConnectionUrl" | "ownerConnectionUrl" | "workerConnectionUrl"): ValidatedTarget {
  const input = exactRecord(raw, ["target", field]);
  const fields = exactRecord(input.target, ["databaseName", "schema", "roles"]);
  if (typeof fields.databaseName !== "string" || typeof fields.schema !== "string" ||
      typeof input[field] !== "string" || input[field].length > 8192) throw new Error("invalid configuration");
  const databaseName = validateDatabaseName(fields.databaseName);
  const schema = validateDatabaseSchema(fields.schema);
  const roles = validateInstallationRoles(fields.roles as InstallationRoles);
  const url = input[field];
  const parsed = parseConfig({environment:"test", deployment:"local", database:url, schema}, {});
  if (parsed.database.kind !== "url" || parsed.database.databaseName !== databaseName) throw new Error("invalid configuration");
  const login = new URL(url);
  const expected = field === "runtimeConnectionUrl" ? roles.runtime : field === "workerConnectionUrl" ? roles.credentialWorker : roles.owner;
  // The URL must carry explicit credentials; pg environment defaults must not supply authority.
  if (decodeURIComponent(login.username) !== expected || login.password === "" ||
      /[\x00-\x1f\x7f]/.test(decodeURIComponent(login.password))) throw new Error("invalid configuration");
  return {target:Object.freeze({databaseName,schema,roles}),database:parsed.database,url};
}
