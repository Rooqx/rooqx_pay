import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { Client } from "pg";

/**
 * Starts an isolated PostgreSQL 16 database for this suite.
 * Call stop() during teardown even when a test fails.
 */
export interface PostgresHarness {
  /** Primary client opened by startPostgres(); closed automatically by stop(). */
  readonly client: Client;
  /** Dynamic connection URI assigned by Docker for this isolated container. */
  readonly databaseUrl: string;
  /** Opens an independent PostgreSQL session tracked for cleanup on stop(). */
  connect(): Promise<Client>;
  /** Closes all tracked clients and stops the container, even after partial errors. */
  stop(): Promise<void>;
}

/**
 * Explicit synchronization latch for multi-connection concurrency tests.
 * Prefer latches over setTimeout delays so interleavings stay deterministic.
 */
export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
}

/** Creates an externally settled promise barrier for coordinating concurrent clients. */
export function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Real PostgreSQL 16 only; never fall back to a mock or app database.
 * Cleans up partially initialized resources if startup fails.
 */
export async function startPostgres(): Promise<PostgresHarness> {
  const container = await new PostgreSqlContainer("postgres:16").start();
  const databaseUrl = container.getConnectionUri();
  const clients = new Set<Client>();
  const primaryClient = new Client({ connectionString: databaseUrl });
  clients.add(primaryClient);

  try {
    await primaryClient.connect();
  } catch (error) {
    // Stop the newly started container if the initial handshake fails.
    await container.stop();
    throw error;
  }

  let stopped = false;

  return {
    client: primaryClient,
    databaseUrl,
    async connect() {
      if (stopped) {
        throw new Error("Cannot open a client after PostgresHarness.stop() has been called.");
      }
      const extraClient = new Client({ connectionString: databaseUrl });
      clients.add(extraClient);
      try {
        await extraClient.connect();
        return extraClient;
      } catch (error) {
        clients.delete(extraClient);
        await extraClient.end().catch(() => undefined);
        throw error;
      }
    },
    async stop() {
      if (stopped) {
        return;
      }
      stopped = true;
      let firstClientCloseError: unknown;
      try {
        const results = await Promise.allSettled(
          [...clients].map((trackedClient) => trackedClient.end())
        );
        for (const result of results) {
          if (result.status === "rejected" && firstClientCloseError === undefined) {
            firstClientCloseError = result.reason;
          }
        }
      } finally {
        clients.clear();
        // Always stop the container even if closing a client failed.
        await container.stop();
      }
      if (firstClientCloseError !== undefined) {
        throw firstClientCloseError;
      }
    }
  };
}
