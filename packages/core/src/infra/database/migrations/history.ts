import { createHash } from "node:crypto";
import { types as nodeTypes } from "node:util";
import { CompiledQuery } from "kysely";
import { validateDatabaseSchema } from "../../../foundation/config";
import { RooqxError } from "../../../foundation/errors";
import type { DatabaseTransaction } from "../transaction";
import { validatePgRoleName } from "./lock";

/** Internal migration history table created inside the validated installation schema. */
export const MIGRATION_HISTORY_TABLE = "rqxp_schema_migrations" as const;

/** Domain separation tag for deterministic migration content checksums. */
export const MIGRATION_CHECKSUM_DOMAIN = "rooqx_pay:migration_checksum:v1" as const;

/** Canonical lowercase pattern for migration identifiers. */
export const MIGRATION_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,127}$/;

/** Canonical lowercase SHA-256 hex digest pattern stored in history. */
export const MIGRATION_CHECKSUM_PATTERN = /^[0-9a-f]{64}$/;

/** Placeholder token replaced with the validated quoted schema identifier at execution time. */
export const MIGRATION_SCHEMA_PLACEHOLDER = "{{schema}}" as const;

const MAX_PG_INT32 = 2_147_483_647;
const MAX_SQL_BYTES = 1_048_576;
const MAX_DESCRIPTION_LENGTH = 512;
const ASCII_CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const QUOTED_HISTORY_TABLE = `"${MIGRATION_HISTORY_TABLE}"`;

const EXPECTED_HISTORY_COLUMNS = [
  { name: "version", dataType: "integer", notNull: true, isSinglePk: true },
  { name: "name", dataType: "text", notNull: true, isSinglePk: false },
  { name: "checksum", dataType: "text", notNull: true, isSinglePk: false },
  { name: "applied_at", dataType: "timestamp with time zone", notNull: true, isSinglePk: false }
] as const;

/**
 * Narrow, read-only session context provided to step parameter builders.
 * Exposes no database handle or SQL execution capability so transaction control stays inside the runner.
 */
export interface MigrationStepContext {
  readonly schema: string;
  readonly quotedSchema: string;
  readonly currentUser: string;
  readonly backendPid: number;
  /** Reads `pg_catalog.clock_timestamp()` on the pinned connection while its parameter builder is active. */
  readClockTimestamp(): Promise<Date>;
  /** Reads `pg_catalog.pg_backend_pid()` on the pinned connection while its parameter builder is active. */
  readBackendPid(): Promise<number>;
}

/** Trusted single SQL statement; use transaction-local settings and avoid session effects. */
export interface MigrationSqlStep {
  readonly sql: string;
  /** Supplies generated bound values (e.g. UUIDv7 seed IDs); the checksum covers static SQL templates. */
  readonly parameters?:
    | ((ctx: MigrationStepContext) => readonly unknown[] | Promise<readonly unknown[]>)
    | undefined;
}

/** Input accepted by {@link defineMigration}. */
export interface DefineMigrationInput {
  readonly version: number;
  readonly name: string;
  /** Optional human-readable summary for diagnostics; never substitutes for executable SQL in checksums. */
  readonly description?: string | undefined;
  /**
   * Ordered single-statement transactional SQL steps executed verbatim (replacing `{{schema}}` with the validated
   * quoted target schema). Checksums hash the exact UTF-8 bytes of every step's `sql` template.
   */
  readonly steps: readonly (string | MigrationSqlStep)[];
}

/** Trusted branded migration definition minted exclusively by {@link defineMigration}. */
export interface MigrationDefinition {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
  readonly description?: string;
}

/** Immutable migration history row returned after verification or installation. */
export interface AppliedMigrationRecord {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
  readonly appliedAt: Date;
}

/** Normalized executable step stored inside the module-private WeakMap. */
export interface InternalMigrationStep {
  readonly sql: string;
  readonly parameters?: (
    ctx: MigrationStepContext
  ) => readonly unknown[] | Promise<readonly unknown[]>;
}

/** Internal validated migration specification stored in a module-private WeakMap. */
export interface InternalMigrationSpec {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
  readonly steps: readonly InternalMigrationStep[];
}

/** Input accepted by {@link computeMigrationChecksum}. */
export interface ComputeMigrationChecksumInput {
  readonly version: number;
  readonly name: string;
  /** Exact executable SQL templates hashed verbatim as UTF-8 bytes (no newline normalization). */
  readonly steps: readonly string[];
}

// WeakMap branding ensures arbitrary caller objects or proxies can never masquerade as trusted migrations.
const trustedMigrationSpecs = new WeakMap<object, InternalMigrationSpec>();

function validationError(): RooqxError<"VALIDATION_ERROR"> {
  return new RooqxError("VALIDATION_ERROR");
}

function unsupportedError(): RooqxError<"UNSUPPORTED_CAPABILITY"> {
  return new RooqxError("UNSUPPORTED_CAPABILITY");
}

function isPlainNonProxyObject(value: unknown): value is Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    nodeTypes.isProxy(value) ||
    Array.isArray(value)
  ) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertSafeOwnDataProperties(target: object): void {
  if (Object.getOwnPropertySymbols(target).length > 0) {
    throw validationError();
  }
  for (const key of Object.getOwnPropertyNames(target)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw validationError();
    }
    const desc = Object.getOwnPropertyDescriptor(target, key);
    if (desc === undefined || !("value" in desc)) {
      throw validationError();
    }
  }
}

function readOwnSafeDescriptor(target: unknown, key: string): unknown {
  if (typeof target !== "object" || target === null || nodeTypes.isProxy(target)) {
    throw new RooqxError("INTERNAL_ERROR");
  }
  const desc = Object.getOwnPropertyDescriptor(target, key);
  if (desc === undefined || !("value" in desc)) {
    throw new RooqxError("INTERNAL_ERROR");
  }
  return desc.value;
}

function encodeLengthPrefixedUtf8(value: string): Buffer {
  const utf8 = Buffer.from(value, "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(utf8.length, 0);
  return Buffer.concat([header, utf8]);
}

function validateVersion(version: unknown): number {
  if (
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    Object.is(version, -0) ||
    version < 1 ||
    version > MAX_PG_INT32
  ) {
    throw validationError();
  }
  return version;
}

function validateMigrationName(name: unknown): string {
  if (typeof name !== "string" || !MIGRATION_NAME_PATTERN.test(name)) {
    throw validationError();
  }
  return name;
}

function validateDescription(description: unknown): string {
  if (
    typeof description !== "string" ||
    description.length === 0 ||
    description.length > MAX_DESCRIPTION_LENGTH ||
    ASCII_CONTROL_PATTERN.test(description)
  ) {
    throw validationError();
  }
  return description;
}

function validateSqlStringBounds(raw: unknown): string {
  if (
    typeof raw !== "string" ||
    raw.includes("\u0000") ||
    Buffer.byteLength(raw, "utf8") > MAX_SQL_BYTES ||
    raw.trim().length === 0
  ) {
    throw validationError();
  }
  return raw;
}

function matchDollarQuoteTag(sqlText: string, pos: number): string | undefined {
  if (sqlText[pos] !== "$") {
    return undefined;
  }
  const closeIdx = sqlText.indexOf("$", pos + 1);
  if (closeIdx < 0) {
    return undefined;
  }
  const inner = sqlText.slice(pos + 1, closeIdx);
  if (inner === "" || /^[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*$/.test(inner)) {
    return sqlText.slice(pos, closeIdx + 1);
  }
  return undefined;
}

/**
 * Splits SQL text into top-level statements while preserving quotes (`'...'`, `"..."`, `$tag$...$tag$`)
 * and stripping comments (`-- ...`, `/* ... *\/`) outside string/dollar-quoted literals.
 * Rejects unclosed quotes, identifiers, dollar-quoted bodies, or block comments with `VALIDATION_ERROR`.
 */
function extractTopLevelNormalizedStatements(sqlText: string): string[] {
  const statements: string[] = [];
  let current: string[] = [];
  let i = 0;

  while (i < sqlText.length) {
    const ch = sqlText[i]!;
    const next = sqlText[i + 1];

    // Line comment outside literals.
    if (ch === "-" && next === "-") {
      // PostgreSQL ends line comments at either CR or LF; never hide SQL after a lone CR.
      i += 2;
      while (i < sqlText.length && sqlText[i] !== "\r" && sqlText[i] !== "\n") {
        i += 1;
      }
      current.push(" ");
      continue;
    }

    // Block comment (supports PostgreSQL nested /* ... */).
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < sqlText.length && depth > 0) {
        if (sqlText[i] === "/" && sqlText[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sqlText[i] === "*" && sqlText[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      if (depth > 0) {
        throw validationError();
      }
      current.push(" ");
      continue;
    }

    // Consume unquoted identifiers as tokens: their embedded dollars are not quote delimiters.
    if (/[A-Za-z_\u0080-\uFFFF]/.test(ch)) {
      const start = i++;
      while (i < sqlText.length && /[A-Za-z0-9_$\u0080-\uFFFF]/.test(sqlText[i]!)) {
        i += 1;
      }
      current.push(sqlText.slice(start, i));
      continue;
    }

    // Single-quoted literals support doubled quotes and explicit PostgreSQL E-string escapes.
    if (ch === "'") {
      const escapeString = /[Ee]/.test(sqlText[i - 1] ?? "") &&
        (i < 2 || !/[A-Za-z0-9_$\u0080-\uFFFF]/.test(sqlText[i - 2]!));
      current.push(ch);
      i += 1;
      let closed = false;
      while (i < sqlText.length) {
        const inner = sqlText[i]!;
        current.push(inner);
        i += 1;
        if (inner === "\\") {
          if (escapeString && i < sqlText.length) {
            current.push(sqlText[i]!);
            i += 1;
            continue;
          }
          // Ordinary backslash-quote can depend on session string settings. Use E'...' instead.
          if (sqlText[i] === "'") {
            throw validationError();
          }
        }
        if (inner === "'") {
          if (sqlText[i] === "'") {
            current.push("'");
            i += 1;
          } else {
            closed = true;
            break;
          }
        }
      }
      if (!closed) {
        throw validationError();
      }
      continue;
    }

    // Double-quoted identifier (including "" escapes).
    if (ch === '"') {
      current.push(ch);
      i += 1;
      let closed = false;
      while (i < sqlText.length) {
        const inner = sqlText[i]!;
        current.push(inner);
        i += 1;
        if (inner === '"') {
          if (sqlText[i] === '"') {
            current.push('"');
            i += 1;
          } else {
            closed = true;
            break;
          }
        }
      }
      if (!closed) {
        throw validationError();
      }
      continue;
    }

    // Dollar-quoted body (e.g. PL/pgSQL $$ BEGIN ... END; $$).
    if (ch === "$") {
      const tag = matchDollarQuoteTag(sqlText, i);
      if (tag !== undefined) {
        const endTagPos = sqlText.indexOf(tag, i + tag.length);
        if (endTagPos < 0) {
          throw validationError();
        }
        current.push(sqlText.slice(i, endTagPos + tag.length));
        i = endTagPos + tag.length;
        continue;
      }
    }

    if (ch === ";") {
      const segment = current.join("").replace(/\s+/g, " ").trim();
      if (segment.length > 0) {
        statements.push(segment);
      }
      current = [];
      i += 1;
      continue;
    }

    current.push(ch);
    i += 1;
  }

  const tail = current.join("").replace(/\s+/g, " ").trim();
  if (tail.length > 0) {
    statements.push(tail);
  }
  return statements;
}

function isDisallowedTopLevelStatement(normalizedStatement: string): boolean {
  const upper = normalizedStatement.toUpperCase();
  // Leading SQL keywords can end immediately before a quote, not just whitespace.
  const leading = /^([A-Z_][A-Z0-9_$\u0080-\uFFFF]*)(?:\s+([A-Z_][A-Z0-9_$\u0080-\uFFFF]*))?/.exec(upper);
  const first = leading?.[1] ?? "";
  const second = leading?.[2] ?? "";

  // Reject every top-level transaction-control keyword unconditionally (covers END AND [NO] CHAIN,
  // COMMIT AND [NO] CHAIN, ROLLBACK AND [NO] CHAIN, ABORT AND [NO] CHAIN, SAVEPOINT, RELEASE).
  if (
    first === "BEGIN" ||
    first === "COMMIT" ||
    first === "END" ||
    first === "ROLLBACK" ||
    first === "ABORT" ||
    first === "SAVEPOINT" ||
    first === "RELEASE" ||
    first === "VACUUM" ||
    first === "DISCARD" ||
    first === "PREPARE" ||
    first === "RESET"
  ) {
    return true;
  }

  if (first === "START" && second === "TRANSACTION") {
    return true;
  }
  // SET LOCAL cannot undo a session-wide SET after commit; only local changes are allowed.
  if (first === "SET" && second !== "LOCAL") {
    return true;
  }
  if (
    (first === "CREATE" || first === "DROP") &&
    (second === "DATABASE" || second === "TABLESPACE")
  ) {
    return true;
  }
  if (first === "ALTER" && second === "SYSTEM") {
    return true;
  }

  // Reject nontransactional CONCURRENTLY variants only on the leading DDL clause (outside string bodies).
  if (
    /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/.test(upper) ||
    /^DROP\s+INDEX\s+CONCURRENTLY\b/.test(upper) ||
    /^REINDEX\s+(?:\([^)]*\)\s+)?(?:INDEX|TABLE|SCHEMA|DATABASE|SYSTEM)\s+CONCURRENTLY\b/.test(
      upper
    ) ||
    /^REFRESH\s+MATERIALIZED\s+VIEW\s+CONCURRENTLY\b/.test(upper)
  ) {
    return true;
  }

  return false;
}

/**
 * Validates that `statementSql` is non-empty, syntactically balanced, within size limits, and
 * contains exactly one statement eligible to run inside the migration runner's pinned transaction.
 *
 * Rejects all top-level transaction-control statements (`BEGIN`, `COMMIT`, `END`, `END AND [NO] CHAIN`,
 * `ROLLBACK`, `ABORT`, `START TRANSACTION`, `SAVEPOINT`, `RELEASE`, `SET TRANSACTION`) and
 * PostgreSQL nontransactional DDL (`CREATE/DROP INDEX CONCURRENTLY`, `REINDEX ... CONCURRENTLY`,
 * `VACUUM`, `ALTER SYSTEM`, `CREATE/DROP DATABASE|TABLESPACE`) with `RooqxError("UNSUPPORTED_CAPABILITY")`.
 * Rejects top-level PREPARE, RESET and non-local SET. Permits SET LOCAL and dollar-quoted
 * function bodies. Trusted authors must avoid session effects, including set_config(..., false);
 * this lexical guard cannot inspect arbitrary function behavior.
 */
export function assertTransactionalMigrationSql(statementSql: string): void {
  const valid = validateSqlStringBounds(statementSql);
  const topLevel = extractTopLevelNormalizedStatements(valid);
  if (topLevel.length === 0) {
    throw validationError();
  }
  if (topLevel.length !== 1 || isDisallowedTopLevelStatement(topLevel[0]!)) {
    throw unsupportedError();
  }
}

/**
 * Computes a deterministic lowercase SHA-256 checksum over a migration's version, name, and the
 * **exact UTF-8 bytes** of every executable step SQL template using length-prefixed framing.
 *
 * Line endings (`\r\n` vs `\n`) are intentionally preserved verbatim so distinct bytes inside
 * quoted multiline SQL literals always produce distinct checksums matching what the runner executes.
 */
export function computeMigrationChecksum(input: ComputeMigrationChecksumInput): string {
  if (!isPlainNonProxyObject(input)) {
    throw validationError();
  }
  assertSafeOwnDataProperties(input);

  const version = validateVersion(input.version);
  const name = validateMigrationName(input.name);
  if (
    !Array.isArray(input.steps) ||
    nodeTypes.isProxy(input.steps) ||
    input.steps.length === 0
  ) {
    throw validationError();
  }

  const frames: Buffer[] = [
    encodeLengthPrefixedUtf8(MIGRATION_CHECKSUM_DOMAIN),
    encodeLengthPrefixedUtf8(String(version)),
    encodeLengthPrefixedUtf8(name),
    encodeLengthPrefixedUtf8(String(input.steps.length))
  ];

  for (let i = 0; i < input.steps.length; i += 1) {
    const desc = Object.getOwnPropertyDescriptor(input.steps, i);
    if (desc === undefined || !("value" in desc)) {
      throw validationError();
    }
    const rawSql = validateSqlStringBounds(desc.value);
    frames.push(encodeLengthPrefixedUtf8(rawSql));
  }

  return createHash("sha256").update(Buffer.concat(frames)).digest("hex");
}

function normalizeMigrationStep(raw: unknown): InternalMigrationStep {
  if (typeof raw === "string") {
    const validSql = validateSqlStringBounds(raw);
    assertTransactionalMigrationSql(validSql.replaceAll(MIGRATION_SCHEMA_PLACEHOLDER, '"rooqx_pay"'));
    return Object.freeze({ sql: validSql });
  }

  if (!isPlainNonProxyObject(raw)) {
    throw validationError();
  }
  assertSafeOwnDataProperties(raw);

  const validSql = validateSqlStringBounds(raw.sql);
  assertTransactionalMigrationSql(validSql.replaceAll(MIGRATION_SCHEMA_PLACEHOLDER, '"rooqx_pay"'));

  if (raw.parameters === undefined) {
    return Object.freeze({ sql: validSql });
  }
  if (typeof raw.parameters !== "function") {
    throw validationError();
  }
  return Object.freeze({
    sql: validSql,
    parameters: raw.parameters as NonNullable<InternalMigrationStep["parameters"]>
  });
}

/**
 * Defines and brands a trusted internal migration plan driven by one immutable ordered list of
 * executable SQL steps. Both execution and checksum derivation read the exact same step SQL strings.
 *
 * Caller obligation:
 * - Supply static, reviewed migration definitions only—never untrusted configuration strings.
 * - Use `{{schema}}` for schema overrides and step `parameters(ctx)` for runtime bound values
 *   (such as generated UUIDv7 seed IDs) so checksums remain stable across schemas and installs.
 */
export function defineMigration(input: DefineMigrationInput): MigrationDefinition {
  if (!isPlainNonProxyObject(input)) {
    throw validationError();
  }
  assertSafeOwnDataProperties(input);

  const version = validateVersion(input.version);
  const name = validateMigrationName(input.name);
  const description =
    input.description === undefined ? undefined : validateDescription(input.description);

  const rawSteps = input.steps;
  if (!Array.isArray(rawSteps) || nodeTypes.isProxy(rawSteps) || rawSteps.length === 0) {
    throw validationError();
  }

  const normalizedSteps: InternalMigrationStep[] = [];
  const stepSqlList: string[] = [];

  for (let i = 0; i < rawSteps.length; i += 1) {
    const desc = Object.getOwnPropertyDescriptor(rawSteps, i);
    if (desc === undefined || !("value" in desc)) {
      throw validationError();
    }
    const step = normalizeMigrationStep(desc.value);
    normalizedSteps.push(step);
    stepSqlList.push(step.sql);
  }

  const checksum = computeMigrationChecksum({
    version,
    name,
    steps: stepSqlList
  });

  const spec: InternalMigrationSpec = Object.freeze({
    version,
    name,
    checksum,
    steps: Object.freeze(normalizedSteps)
  });

  const handle: MigrationDefinition = Object.freeze({
    version: spec.version,
    name: spec.name,
    checksum: spec.checksum,
    ...(description !== undefined ? { description } : {})
  });
  trustedMigrationSpecs.set(handle, spec);
  return handle;
}

/**
 * Validates that `migrations` is a non-empty, strictly ordered (`1..N`, no gaps or duplicates)
 * list of genuine definitions minted by {@link defineMigration}.
 */
export function validateMigrationSequence(
  migrations: readonly MigrationDefinition[]
): readonly InternalMigrationSpec[] {
  if (!Array.isArray(migrations) || nodeTypes.isProxy(migrations) || migrations.length === 0) {
    throw validationError();
  }

  const specs: InternalMigrationSpec[] = [];
  const seenNames = new Set<string>();

  for (let i = 0; i < migrations.length; i += 1) {
    const desc = Object.getOwnPropertyDescriptor(migrations, i);
    if (desc === undefined || !("value" in desc)) {
      throw validationError();
    }
    const item = desc.value;
    if (typeof item !== "object" || item === null || nodeTypes.isProxy(item)) {
      throw validationError();
    }
    const spec = trustedMigrationSpecs.get(item);
    if (spec === undefined) {
      throw validationError();
    }
    // Enforce contiguous 1-based ordering (refuses gaps, duplicates, and out-of-order inputs).
    if (spec.version !== i + 1) {
      throw validationError();
    }
    if (seenNames.has(spec.name)) {
      throw validationError();
    }
    seenNames.add(spec.name);
    specs.push(spec);
  }

  return Object.freeze(specs);
}

function readStrictBoolean(target: unknown, key: string): boolean {
  const value = readOwnSafeDescriptor(target, key);
  if (typeof value !== "boolean") {
    throw validationError();
  }
  return value;
}

interface ProtectedMigrationObjects {
  readonly schemaOid: number;
  readonly historyOid: number;
}

function readCatalogOid(row: unknown): number {
  const oid = readOwnSafeDescriptor(row, "oid");
  if (typeof oid !== "number" || !Number.isInteger(oid) || oid <= 0 || oid > 0xffff_ffff) {
    throw validationError();
  }
  return oid;
}

/**
 * Under the advisory lock, bootstraps or verifies schema/history ownership, shape and ACLs.
 * With protected object identities supplied, only verifies; never creates or repairs objects.
 * Explicit read-only grants are permitted, non-owner writes are not.
 */
export async function ensureSchemaAndHistory(
  tx: DatabaseTransaction<Record<string, never>>,
  schema: string,
  quotedSchema: string,
  currentUser: string,
  expectedOwner?: string,
  protectedObjects?: ProtectedMigrationObjects
): Promise<ProtectedMigrationObjects> {
  const validSchema = validateDatabaseSchema(schema);
  const validUser = validatePgRoleName(currentUser);
  const requiredOwner =
    expectedOwner === undefined ? validUser : validatePgRoleName(expectedOwner);
  const verifyOnly = protectedObjects !== undefined;

  const nsQuery = CompiledQuery.raw(
    `SELECT
       n.oid,
       r.rolname AS owner_name,
       pg_catalog.has_schema_privilege('public', n.oid, 'USAGE, CREATE') AS public_has_priv
     FROM pg_catalog.pg_namespace n
     INNER JOIN pg_catalog.pg_roles r ON r.oid = n.nspowner
     WHERE n.nspname = $1`,
    [validSchema]
  );
  let nsResult = await tx.db.executeQuery(nsQuery);
  const schemaCreated = nsResult.rows.length === 0;
  if (schemaCreated) {
    if (verifyOnly || requiredOwner !== validUser) {
      throw validationError();
    }
    await tx.db.executeQuery(CompiledQuery.raw(`CREATE SCHEMA ${quotedSchema}`));
    await tx.db.executeQuery(CompiledQuery.raw(`REVOKE ALL ON SCHEMA ${quotedSchema} FROM PUBLIC`));
    nsResult = await tx.db.executeQuery(nsQuery);
  }
  if (nsResult.rows.length !== 1) {
    throw verifyOnly ? validationError() : new RooqxError("INTERNAL_ERROR");
  }
  if (readOwnSafeDescriptor(nsResult.rows[0], "owner_name") !== requiredOwner) {
    throw validationError();
  }
  if (readStrictBoolean(nsResult.rows[0], "public_has_priv")) {
    if (verifyOnly || schemaCreated) {
      throw validationError();
    }
    // Repair stale PUBLIC grants on entry, without disturbing explicit role grants.
    await tx.db.executeQuery(CompiledQuery.raw(`REVOKE ALL ON SCHEMA ${quotedSchema} FROM PUBLIC`));
    nsResult = await tx.db.executeQuery(nsQuery);
    if (nsResult.rows.length !== 1) {
      throw new RooqxError("INTERNAL_ERROR");
    }
    if (readOwnSafeDescriptor(nsResult.rows[0], "owner_name") !== requiredOwner ||
        readStrictBoolean(nsResult.rows[0], "public_has_priv")) {
      throw validationError();
    }
  }
  const schemaOid = readCatalogOid(nsResult.rows[0]);
  if (verifyOnly && schemaOid !== protectedObjects.schemaOid) {
    throw validationError();
  }

  const historyLookupQuery = CompiledQuery.raw(
    `SELECT
       c.oid,
       c.relkind,
       r.rolname AS owner_name,
       pg_catalog.has_table_privilege(
         'public',
         c.oid,
         'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'
       ) AS public_has_priv,
       EXISTS (
         SELECT 1
         FROM pg_catalog.aclexplode(COALESCE(c.relacl, ARRAY[]::aclitem[])) AS acl
         WHERE acl.grantee <> 0
           AND acl.grantee <> c.relowner
           AND acl.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER')
       ) AS non_owner_has_write,
       EXISTS (
         SELECT 1
         FROM pg_catalog.pg_attribute a
         CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) AS acl
         WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
           AND acl.grantee = 0
       ) AS public_column_grant,
       EXISTS (
         SELECT 1
         FROM pg_catalog.pg_attribute a
         CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) AS acl
         WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
           AND acl.grantee <> 0 AND acl.grantee <> c.relowner
           AND acl.privilege_type IN ('INSERT', 'UPDATE', 'REFERENCES')
       ) AS non_owner_column_write
     FROM pg_catalog.pg_class c
     INNER JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     INNER JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
     WHERE n.nspname = $1 AND c.relname = $2`,
    [validSchema, MIGRATION_HISTORY_TABLE]
  );

  let historyLookup = await tx.db.executeQuery(historyLookupQuery);

  const historyCreated = historyLookup.rows.length === 0;
  if (historyCreated) {
    if (verifyOnly) {
      throw validationError();
    }
    // Refuse bootstrapping a fresh history table into a schema that already contains unmanaged tables or views.
    const existingObjects = await tx.db.executeQuery<{ rel_count?: unknown }>(
      CompiledQuery.raw(
        `SELECT COUNT(*)::text AS rel_count
         FROM pg_catalog.pg_class c
         INNER JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f')`,
        [validSchema]
      )
    );
    if (existingObjects.rows.length !== 1) {
      throw new RooqxError("INTERNAL_ERROR");
    }
    const relCount = readOwnSafeDescriptor(existingObjects.rows[0], "rel_count");
    if (relCount !== "0") {
      throw validationError();
    }

    await tx.db.executeQuery(
      CompiledQuery.raw(
        `CREATE TABLE ${quotedSchema}.${QUOTED_HISTORY_TABLE} (
          version integer PRIMARY KEY CHECK (version > 0),
          name text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9_-]{0,127}$'),
          checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
          applied_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
        )`
      )
    );
    await tx.db.executeQuery(
      CompiledQuery.raw(`REVOKE ALL ON TABLE ${quotedSchema}.${QUOTED_HISTORY_TABLE} FROM PUBLIC`)
    );

    historyLookup = await tx.db.executeQuery(historyLookupQuery);
  }

  if (historyLookup.rows.length !== 1) {
    throw verifyOnly ? validationError() : new RooqxError("INTERNAL_ERROR");
  }

  let historyRow = historyLookup.rows[0];
  if (readOwnSafeDescriptor(historyRow, "relkind") !== "r" ||
      readOwnSafeDescriptor(historyRow, "owner_name") !== requiredOwner) {
    throw validationError();
  }
  if (readStrictBoolean(historyRow, "public_has_priv")) {
    if (verifyOnly || historyCreated) {
      throw validationError();
    }
    await tx.db.executeQuery(
      CompiledQuery.raw(`REVOKE ALL ON TABLE ${quotedSchema}.${QUOTED_HISTORY_TABLE} FROM PUBLIC`)
    );
    historyLookup = await tx.db.executeQuery(historyLookupQuery);
    if (historyLookup.rows.length !== 1) {
      throw new RooqxError("INTERNAL_ERROR");
    }
    historyRow = historyLookup.rows[0];
    if (readOwnSafeDescriptor(historyRow, "relkind") !== "r" ||
        readOwnSafeDescriptor(historyRow, "owner_name") !== requiredOwner) {
      throw validationError();
    }
  }

  // Table REVOKE does not suffice to establish column ACL safety.
  if (readStrictBoolean(historyRow, "public_has_priv") ||
      readStrictBoolean(historyRow, "non_owner_has_write") ||
      readStrictBoolean(historyRow, "public_column_grant") ||
      readStrictBoolean(historyRow, "non_owner_column_write")) {
    throw validationError();
  }
  const historyOid = readCatalogOid(historyRow);
  if (verifyOnly && historyOid !== protectedObjects.historyOid) {
    throw validationError();
  }

  const colsResult = await tx.db.executeQuery<{
    attname?: unknown;
    data_type?: unknown;
    attnotnull?: unknown;
    is_single_pk?: unknown;
  }>(
    CompiledQuery.raw(
      `SELECT
        a.attname,
        pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
        a.attnotnull,
        EXISTS (
          SELECT 1
          FROM pg_catalog.pg_constraint con
          WHERE con.conrelid = a.attrelid
            AND con.contype = 'p'
            AND con.conkey = ARRAY[a.attnum]
        ) AS is_single_pk
       FROM pg_catalog.pg_attribute a
       INNER JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
       INNER JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1
         AND c.relname = $2
         AND a.attnum > 0
         AND NOT a.attisdropped
       ORDER BY a.attnum ASC`,
      [validSchema, MIGRATION_HISTORY_TABLE]
    )
  );

  if (colsResult.rows.length !== EXPECTED_HISTORY_COLUMNS.length) {
    throw validationError();
  }

  for (let i = 0; i < EXPECTED_HISTORY_COLUMNS.length; i += 1) {
    const expected = EXPECTED_HISTORY_COLUMNS[i]!;
    const actual = colsResult.rows[i];
    if (
      readOwnSafeDescriptor(actual, "attname") !== expected.name ||
      readOwnSafeDescriptor(actual, "data_type") !== expected.dataType ||
      readOwnSafeDescriptor(actual, "attnotnull") !== expected.notNull ||
      readOwnSafeDescriptor(actual, "is_single_pk") !== expected.isSinglePk
    ) {
      throw validationError();
    }
  }
  return { schemaOid, historyOid };
}

function parseAppliedMigrationRow(row: unknown): AppliedMigrationRecord {
  const version = readOwnSafeDescriptor(row, "version");
  const name = readOwnSafeDescriptor(row, "name");
  const checksum = readOwnSafeDescriptor(row, "checksum");
  const appliedAt = readOwnSafeDescriptor(row, "applied_at");

  if (
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    version > MAX_PG_INT32 ||
    typeof name !== "string" ||
    !MIGRATION_NAME_PATTERN.test(name) ||
    typeof checksum !== "string" ||
    !MIGRATION_CHECKSUM_PATTERN.test(checksum) ||
    typeof appliedAt !== "object" ||
    appliedAt === null ||
    nodeTypes.isProxy(appliedAt) ||
    !nodeTypes.isDate(appliedAt)
  ) {
    throw validationError();
  }

  const timestampMs = appliedAt.getTime();
  if (!Number.isFinite(timestampMs)) {
    throw validationError();
  }

  return Object.freeze({
    version,
    name,
    checksum,
    appliedAt: new Date(timestampMs)
  });
}

/**
 * Reads the complete applied migration history and validates the entire prefix against `specs`
 * before any new migration executes. Refuses drift, gaps, duplicates, and unknown versions.
 */
export async function readAndValidateAppliedHistory(
  tx: DatabaseTransaction<Record<string, never>>,
  quotedSchema: string,
  specs: readonly InternalMigrationSpec[]
): Promise<readonly AppliedMigrationRecord[]> {
  const historyRes = await tx.db.executeQuery(
    CompiledQuery.raw(
      `SELECT version, name, checksum, applied_at
       FROM ${quotedSchema}.${QUOTED_HISTORY_TABLE}
       ORDER BY version ASC`
    )
  );

  if (historyRes.rows.length > specs.length) {
    throw validationError();
  }

  const validated: AppliedMigrationRecord[] = [];
  for (let i = 0; i < historyRes.rows.length; i += 1) {
    const record = parseAppliedMigrationRow(historyRes.rows[i]);
    const expected = specs[i];
    if (
      expected === undefined ||
      record.version !== expected.version ||
      record.name !== expected.name ||
      record.checksum !== expected.checksum
    ) {
      throw validationError();
    }
    validated.push(record);
  }

  return Object.freeze(validated);
}

/**
 * Records an applied migration inside the same locked transaction after its DDL/seed succeeds,
 * and verifies that the returned row matches the exact expected version, name, and checksum
 * before advancing or committing.
 */
export async function recordAppliedMigration(
  tx: DatabaseTransaction<Record<string, never>>,
  quotedSchema: string,
  spec: InternalMigrationSpec
): Promise<AppliedMigrationRecord> {
  const insertRes = await tx.db.executeQuery(
    CompiledQuery.raw(
      `INSERT INTO ${quotedSchema}.${QUOTED_HISTORY_TABLE} (version, name, checksum)
       VALUES ($1, $2, $3)
       RETURNING version, name, checksum, applied_at`,
      [spec.version, spec.name, spec.checksum]
    )
  );

  if (insertRes.rows.length !== 1) {
    throw new RooqxError("INTERNAL_ERROR");
  }

  const recorded = parseAppliedMigrationRow(insertRes.rows[0]);
  // Fail inside the transaction if a trigger or rule altered the recorded migration identity or checksum.
  if (
    recorded.version !== spec.version ||
    recorded.name !== spec.name ||
    recorded.checksum !== spec.checksum
  ) {
    throw new RooqxError("INTERNAL_ERROR");
  }

  return recorded;
}
