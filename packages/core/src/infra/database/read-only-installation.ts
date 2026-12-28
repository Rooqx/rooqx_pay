import type { ManagedConnection } from "./client";

/** A read-only result is not sufficient evidence when transaction teardown is unconfirmed. */
export class InstallationCleanupError extends Error {
  constructor() { super("installation cleanup unconfirmed"); }
}

async function command(conn: ManagedConnection, text: string, tag: string): Promise<void> {
  const response = await conn.queryRaw(text);
  if (response.command !== tag || conn.isUnusable()) {
    conn.markUnusable();
    throw new Error("transaction acknowledgement unconfirmed");
  }
}

/**
 * Own one checkout from admission to rollback and release. A contradictory
 * BEGIN/SET/ROLLBACK, unusable connection or release failure is never a success.
 * The caller still owns and must close its dedicated pool.
 */
export async function readOnlyInstallation<T>(
  acquire: () => Promise<ManagedConnection>,
  run: (conn: ManagedConnection) => Promise<T>,
  close: () => Promise<void>
): Promise<T> {
  let conn: ManagedConnection | undefined;
  let began = false;
  try {
    conn = await acquire();
    await command(conn, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", "BEGIN");
    began = true;
    await command(conn, "SET LOCAL search_path = pg_catalog", "SET");
    await command(conn, "SET LOCAL statement_timeout = '5000ms'", "SET");
    await command(conn, "SET LOCAL lock_timeout = '3000ms'", "SET");
    return await run(conn);
  } finally {
    let failed = false;
    if (conn) {
      try {
        if (!began || conn.isUnusable()) {
          conn.markUnusable();
          failed = true;
        } else await command(conn, "ROLLBACK", "ROLLBACK");
      } catch {
        conn.markUnusable();
        failed = true;
      } finally {
        try { conn.releaseOnce(); } catch { failed = true; }
      }
    }
    try { await close(); } catch { failed = true; }
    if (failed) throw new InstallationCleanupError();
  }
}
