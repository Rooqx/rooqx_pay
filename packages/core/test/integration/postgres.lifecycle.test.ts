import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  createPostgresHarness,
  verifyTransactionVisibility,
  type ManagedClient,
  type ManagedContainer
} from "./postgres";

// These tests use controlled JavaScript test doubles to verify harness error handling,
// rollback-before-teardown ordering, and cleanup ownership only. They do NOT establish
// PostgreSQL behavior (which postgres.test.ts proves against real postgres:16).

describe("PostgresHarness lifecycle and visibility control flow", () => {
  let unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };

  beforeEach(() => {
    unhandledRejections = [];
    process.on("unhandledRejection", onUnhandledRejection);
  });

  afterEach(() => {
    process.off("unhandledRejection", onUnhandledRejection);
    vi.restoreAllMocks();
  });

  function makeDelayedRollbackSetup(options: {
    onInsert?: () => Promise<never>;
    onBeforeCommitRead?: () => Promise<{ rows: Array<{ value: string }> }>;
  }) {
    const events: string[] = [];
    let sessionCount = 0;

    function createSession(label: "writer" | "reader"): ManagedClient {
      return {
        async connect() {},
        async end() {
          events.push(`close:${label}`);
        },
        async query<T = Record<string, unknown>>(sql: string): Promise<{ rows: T[] }> {
          if (sql === "BEGIN") {
            events.push("begin");
            return { rows: [] };
          }
          if (sql.startsWith("INSERT")) {
            events.push("insert");
            if (options.onInsert) {
              return options.onInsert();
            }
            return { rows: [] };
          }
          if (sql === "ROLLBACK") {
            events.push("rollback:start");
            // Yield across a deterministic microtask/macrotask tick to catch premature teardown.
            await new Promise<void>((resolve) => setTimeout(resolve, 15));
            events.push("rollback:end");
            return { rows: [] };
          }
          if (sql.startsWith("SELECT")) {
            events.push("read:before-commit");
            if (options.onBeforeCommitRead) {
              return (await options.onBeforeCommitRead()) as { rows: T[] };
            }
            return { rows: [] };
          }
          throw new Error(`Unexpected SQL in lifecycle test double: ${sql}`);
        }
      };
    }

    const harness = {
      async connect(): Promise<ManagedClient> {
        sessionCount += 1;
        return createSession(sessionCount === 1 ? "writer" : "reader");
      },
      async close(client: ManagedClient): Promise<void> {
        await client.end();
      }
    };

    return { harness, events };
  }

  test("C1: insert failure awaits delayed rollback before closing sessions without unhandled rejections", async () => {
    const insertError = new Error("forced insert failure");
    const { harness, events } = makeDelayedRollbackSetup({
      onInsert: async () => {
        throw insertError;
      }
    });

    await expect(verifyTransactionVisibility(harness, "row-1", "val-1")).rejects.toBe(insertError);
    await new Promise<void>((resolve) => setTimeout(resolve, 25));

    expect(unhandledRejections).toEqual([]);
    const rollbackEndIdx = events.indexOf("rollback:end");
    expect(rollbackEndIdx).toBeGreaterThan(-1);
    expect(events.indexOf("close:writer")).toBeGreaterThan(rollbackEndIdx);
    expect(events.indexOf("close:reader")).toBeGreaterThan(rollbackEndIdx);
  });

  test("C1: first-read failure awaits delayed rollback before closing sessions without unhandled rejections", async () => {
    const readError = new Error("forced reader failure");
    const { harness, events } = makeDelayedRollbackSetup({
      onBeforeCommitRead: async () => {
        throw readError;
      }
    });

    await expect(verifyTransactionVisibility(harness, "row-2", "val-2")).rejects.toBe(readError);
    await new Promise<void>((resolve) => setTimeout(resolve, 25));

    expect(unhandledRejections).toEqual([]);
    const rollbackEndIdx = events.indexOf("rollback:end");
    expect(rollbackEndIdx).toBeGreaterThan(-1);
    expect(events.indexOf("close:writer")).toBeGreaterThan(rollbackEndIdx);
    expect(events.indexOf("close:reader")).toBeGreaterThan(rollbackEndIdx);
  });

  test("C1: unexpected pre-commit visible row awaits delayed rollback before closing sessions", async () => {
    const { harness, events } = makeDelayedRollbackSetup({
      onBeforeCommitRead: async () => ({ rows: [{ value: "leaked-uncommitted" }] })
    });

    await expect(verifyTransactionVisibility(harness, "row-3", "val-3")).rejects.toThrowError(
      /stay hidden before commit/
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 25));

    expect(unhandledRejections).toEqual([]);
    const rollbackEndIdx = events.indexOf("rollback:end");
    expect(rollbackEndIdx).toBeGreaterThan(-1);
    expect(events.indexOf("close:writer")).toBeGreaterThan(rollbackEndIdx);
    expect(events.indexOf("close:reader")).toBeGreaterThan(rollbackEndIdx);
  });

  test("C2: stops started container if getConnectionUri or createClient throws and avoids logging URI", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const secretUri = "postgres://secret-user:secret-pass@127.0.0.1:54329/secretdb";

    let stopCount = 0;
    const uriError = new Error("uri lookup failed");
    await expect(
      createPostgresHarness({
        startContainer: async (): Promise<ManagedContainer> => ({
          getConnectionUri() {
            throw uriError;
          },
          async stop() {
            stopCount += 1;
          }
        }),
        createClient: () => {
          throw new Error("should not construct client");
        }
      })
    ).rejects.toBe(uriError);
    expect(stopCount).toBe(1);

    stopCount = 0;
    const ctorError = new Error("client constructor failed");
    await expect(
      createPostgresHarness({
        startContainer: async (): Promise<ManagedContainer> => ({
          getConnectionUri: () => secretUri,
          async stop() {
            stopCount += 1;
          }
        }),
        createClient: () => {
          throw ctorError;
        }
      })
    ).rejects.toBe(ctorError);
    expect(stopCount).toBe(1);
    expect(logSpy).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();
  });

  test("C2: closes primary client and stops container once when primary connect fails", async () => {
    const connectError = new Error("primary connect failed");
    let endCount = 0;
    let stopCount = 0;

    await expect(
      createPostgresHarness({
        startContainer: async (): Promise<ManagedContainer> => ({
          getConnectionUri: () => "postgres://test:test@127.0.0.1:54329/test",
          async stop() {
            stopCount += 1;
          }
        }),
        createClient: (): ManagedClient => ({
          async connect() {
            throw connectError;
          },
          async end() {
            endCount += 1;
          },
          async query() {
            return { rows: [] };
          }
        })
      })
    ).rejects.toBe(connectError);

    expect(endCount).toBe(1);
    expect(stopCount).toBe(1);
  });

  test("C2: preserves primary setup error when primary client close or container stop also fails", async () => {
    const connectError = new Error("primary handshake failed");
    const closeError = new Error("primary end failed");
    const stopError = new Error("container stop failed");
    let stopCount = 0;

    // Case A: connect fails AND client.end() fails -> container.stop() still runs once.
    try {
      await createPostgresHarness({
        startContainer: async (): Promise<ManagedContainer> => ({
          getConnectionUri: () => "postgres://test:test@127.0.0.1:54329/test",
          async stop() {
            stopCount += 1;
          }
        }),
        createClient: (): ManagedClient => ({
          async connect() {
            throw connectError;
          },
          async end() {
            throw closeError;
          },
          async query() {
            return { rows: [] };
          }
        })
      });
      throw new Error("expected startup to fail");
    } catch (error) {
      expect(stopCount).toBe(1);
      expect(error).toBeInstanceOf(AggregateError);
      const agg = error as AggregateError;
      expect(agg.cause).toBe(connectError);
      expect(agg.errors).toEqual([connectError, closeError]);
    }

    // Case B: connect fails AND container.stop() fails -> client.end() ran and primary error stays identifiable.
    let endCount = 0;
    try {
      await createPostgresHarness({
        startContainer: async (): Promise<ManagedContainer> => ({
          getConnectionUri: () => "postgres://test:test@127.0.0.1:54329/test",
          async stop() {
            throw stopError;
          }
        }),
        createClient: (): ManagedClient => ({
          async connect() {
            throw connectError;
          },
          async end() {
            endCount += 1;
          },
          async query() {
            return { rows: [] };
          }
        })
      });
      throw new Error("expected startup to fail");
    } catch (error) {
      expect(endCount).toBe(1);
      expect(error).toBeInstanceOf(AggregateError);
      const agg = error as AggregateError;
      expect(agg.cause).toBe(connectError);
      expect(agg.errors).toEqual([connectError, stopError]);
    }
  });

  test("C2: concurrent and repeated stop() calls share one teardown and close each client once", async () => {
    const endCounts = { primary: 0, extra: 0 };
    let stopCount = 0;
    let clientIndex = 0;

    const harness = await createPostgresHarness({
      startContainer: async (): Promise<ManagedContainer> => ({
        getConnectionUri: () => "postgres://test:test@127.0.0.1:54329/test",
        async stop() {
          stopCount += 1;
          await new Promise<void>((resolve) => setTimeout(resolve, 15));
        }
      }),
      createClient: (): ManagedClient => {
        clientIndex += 1;
        const key = clientIndex === 1 ? "primary" : "extra";
        return {
          async connect() {},
          async end() {
            endCounts[key] += 1;
            await new Promise<void>((resolve) => setTimeout(resolve, 10));
          },
          async query() {
            return { rows: [] };
          }
        };
      }
    });

    const extra = await harness.connect();
    await harness.close(extra);
    // Closing via harness.close() removes the session so stop() does not close it again.
    expect(endCounts.extra).toBe(1);

    const extraTwo = await harness.connect();
    expect(extraTwo).toBeDefined();

    await Promise.all([harness.stop(), harness.stop()]);
    await harness.stop();

    expect(endCounts.primary).toBe(1);
    expect(endCounts.extra).toBe(2);
    expect(stopCount).toBe(1);
    await expect(harness.connect()).rejects.toThrowError(/after PostgresHarness\.stop/);
  });
});
