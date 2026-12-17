import type { Client } from "pg";

/** Minimal container interface owned by a PostgresHarness instance. */
export interface ManagedContainer {
  getConnectionUri(): string;
  stop(): Promise<unknown>;
}

/** Minimal PostgreSQL session interface tracked by PostgresHarness. */
export interface ManagedClient {
  connect(): Promise<unknown>;
  end(): Promise<unknown>;
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

/**
 * Owns a disposable PostgreSQL container handle and every client session opened through it.
 * Use close() to release an individual session early, and call stop() during teardown.
 */
export interface PostgresHarness<TClient extends ManagedClient = Client> {
  /** Primary session owned by this harness; closed when stop() runs. */
  readonly client: TClient;
  /** Connection URI assigned to this disposable container; never log or expose in errors. */
  readonly databaseUrl: string;
  /** Opens and tracks an independent session against this container. */
  connect(): Promise<TClient>;
  /** Closes a tracked session once and removes it from teardown tracking. */
  close(client: TClient): Promise<void>;
  /**
   * Closes remaining tracked sessions and stops the container once.
   * Concurrent or repeated calls await the same teardown promise.
   */
  stop(): Promise<void>;
}

/** Dependencies injected into createPostgresHarness() for real or double-backed lifecycle tests. */
export interface PostgresHarnessDeps<TClient extends ManagedClient = Client> {
  startContainer: () => Promise<ManagedContainer>;
  createClient: (connectionString: string) => TClient;
}

function throwCombinedCleanupErrors(errors: unknown[], message: string): never {
  if (errors.length === 1) {
    throw errors[0];
  }
  throw new AggregateError(errors, message);
}

/**
 * Acquires a PostgreSQL container and primary client.
 * If setup fails, attempt to release every acquired resource and report cleanup errors alongside the original failure.
 * Exposed alongside startPostgres() so lifecycle error paths stay deterministically testable.
 */
export async function createPostgresHarness<TClient extends ManagedClient = Client>(
  deps: PostgresHarnessDeps<TClient>
): Promise<PostgresHarness<TClient>> {
  const container = await deps.startContainer();
  const trackedClients = new Set<TClient>();
  let stopPromise: Promise<void> | undefined;

  async function closeTrackedClient(client: TClient): Promise<void> {
    if (!trackedClients.has(client)) {
      return;
    }
    trackedClients.delete(client);
    await client.end();
  }

  function shutdown(): Promise<void> {
    if (stopPromise !== undefined) {
      return stopPromise;
    }

    // Record the teardown promise synchronously so concurrent stop() calls share one shutdown.
    stopPromise = (async () => {
      const clientsToClose = [...trackedClients];
      trackedClients.clear();
      const cleanupErrors: unknown[] = [];

      const closeResults = await Promise.allSettled(
        // Wrap in an async callback so a synchronous throw from end() becomes a rejection and never skips container.stop().
        clientsToClose.map(async (trackedClient) => trackedClient.end())
      );
      for (const result of closeResults) {
        if (result.status === "rejected") {
          cleanupErrors.push(result.reason);
        }
      }

      try {
        await container.stop();
      } catch (stopError) {
        cleanupErrors.push(stopError);
      }

      if (cleanupErrors.length > 0) {
        throwCombinedCleanupErrors(
          cleanupErrors,
          "PostgreSQL harness teardown failed across multiple resources."
        );
      }
    })();

    return stopPromise;
  }

  let databaseUrl: string;
  let primaryClient: TClient;

  // Setup can fail before afterAll receives the harness, so release acquired resources here.
  try {
    databaseUrl = container.getConnectionUri();
    primaryClient = deps.createClient(databaseUrl);
    trackedClients.add(primaryClient);
    await primaryClient.connect();
  } catch (setupError) {
    try {
      await shutdown();
    } catch (cleanupError) {
      throw new AggregateError(
        [setupError, cleanupError],
        "PostgreSQL harness startup failed and cleanup also failed.",
        { cause: setupError }
      );
    }
    throw setupError;
  }

  return {
    client: primaryClient,
    databaseUrl,
    async connect() {
      if (stopPromise !== undefined) {
        throw new Error("Cannot open a client after PostgresHarness.stop() has been called.");
      }
      const extraClient = deps.createClient(databaseUrl);
      trackedClients.add(extraClient);
      try {
        await extraClient.connect();
        return extraClient;
      } catch (connectError) {
        try {
          await closeTrackedClient(extraClient);
        } catch (cleanupError) {
          throw new AggregateError(
            [connectError, cleanupError],
            "PostgreSQL client connection failed and cleanup also failed.",
            { cause: connectError }
          );
        }
        throw connectError;
      }
    },
    close: closeTrackedClient,
    stop: shutdown
  };
}

/**
 * Starts an isolated PostgreSQL 16 container and primary client for integration tests.
 * Real PostgreSQL 16 only; never fall back to a mock or app database.
 * Callers must invoke stop() in afterAll even when a test fails.
 */
export async function startPostgres(): Promise<PostgresHarness<Client>> {
  // Load Testcontainers and pg lazily so unit tests importing lifecycle helpers never pull in Docker/undici runtime deps.
  const [{ PostgreSqlContainer }, { Client: PgClient }] = await Promise.all([
    import("@testcontainers/postgresql"),
    import("pg")
  ]);

  return createPostgresHarness({
    startContainer: () => new PostgreSqlContainer("postgres:16").start(),
    createClient: (connectionString) => new PgClient({ connectionString })
  });
}

/**
 * Verifies in one ordered flow that uncommitted writes stay hidden from an independent
 * session until commit. Awaits rollback before closing sessions if any step fails.
 */
export async function verifyTransactionVisibility<TClient extends ManagedClient>(
  harness: Pick<PostgresHarness<TClient>, "connect" | "close">,
  rowId: string,
  expectedValue: string
): Promise<void> {
  let writer: TClient | undefined;
  let reader: TClient | undefined;
  let inTransaction = false;
  let primaryError: unknown;
  const cleanupErrors: unknown[] = [];

  try {
    writer = await harness.connect();
    reader = await harness.connect();

    await writer.query("BEGIN");
    inTransaction = true;

    await writer.query(
      "INSERT INTO harness_tx_visibility (id, value) VALUES ($1, $2)",
      [rowId, expectedValue]
    );

    // The writer can see its own insert. A separate reader must see it only after commit.
    const beforeCommit = await reader.query<{ value: string }>(
      "SELECT value FROM harness_tx_visibility WHERE id = $1",
      [rowId]
    );
    if (beforeCommit.rows.length !== 0) {
      throw new Error(`Expected uncommitted row "${rowId}" to stay hidden before commit.`);
    }

    await writer.query("COMMIT");
    inTransaction = false;

    const afterCommit = await reader.query<{ value: string }>(
      "SELECT value FROM harness_tx_visibility WHERE id = $1",
      [rowId]
    );
    if (afterCommit.rows.length !== 1 || afterCommit.rows[0]?.value !== expectedValue) {
      throw new Error(`Expected committed row "${rowId}" to be visible after commit.`);
    }
  } catch (error) {
    primaryError = error;
    if (inTransaction && writer !== undefined) {
      try {
        await writer.query("ROLLBACK");
      } catch (rollbackError) {
        cleanupErrors.push(rollbackError);
      } finally {
        inTransaction = false;
      }
    }
  } finally {
    // Rollback has already settled before sessions begin closing.
    for (const session of [writer, reader]) {
      if (session !== undefined) {
        try {
          await harness.close(session);
        } catch (closeError) {
          cleanupErrors.push(closeError);
        }
      }
    }
  }

  if (primaryError !== undefined) {
    if (cleanupErrors.length === 0) {
      throw primaryError;
    }
    throw new AggregateError(
      [primaryError, ...cleanupErrors],
      "Transaction visibility check failed and teardown also failed.",
      { cause: primaryError }
    );
  }

  if (cleanupErrors.length > 0) {
    throwCombinedCleanupErrors(cleanupErrors, "Transaction visibility teardown failed.");
  }
}
