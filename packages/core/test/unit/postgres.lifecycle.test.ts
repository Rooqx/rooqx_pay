import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  createPostgresHarness,
  verifyTransactionVisibility,
  type ManagedClient,
  type ManagedContainer
} from "../integration/postgres";

// These tests use controlled JavaScript test doubles to verify harness error handling,
// rollback-before-teardown ordering, and cleanup ownership only. They do NOT establish
// PostgreSQL behavior (which test/integration/postgres.test.ts proves against real postgres:16).

function createSignal() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const nextEventLoopTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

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

  function makeGatedRollbackSetup(options: {
    onInsert?: () => Promise<never>;
    onBeforeCommitRead?: () => Promise<{ rows: Array<{ value: string }> }>;
    onClose?: (label: "writer" | "reader") => Promise<void>;
  }) {
    const events: string[] = [];
    const rollbackStarted = createSignal();
    const releaseRollback = createSignal();
    let sessionCount = 0;

    function createSession(label: "writer" | "reader"): ManagedClient {
      return {
        async connect() {},
        async end() {
          events.push(`close:${label}`);
          if (options.onClose) {
            await options.onClose(label);
          }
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
            rollbackStarted.resolve();
            await releaseRollback.promise;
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

    return { harness, events, rollbackStarted, releaseRollback };
  }

  test("awaits pending rollback before closing sessions when insert fails", async () => {
    const insertError = new Error("forced insert failure");
    const { harness, events, rollbackStarted, releaseRollback } = makeGatedRollbackSetup({
      onInsert: async () => {
        throw insertError;
      }
    });

    const outcome = verifyTransactionVisibility(harness, "row-1", "val-1").then(
      () => {
        throw new Error("expected visibility check to reject");
      },
      (error: unknown) => error
    );

    await rollbackStarted.promise;
    await nextEventLoopTurn();
    expect(events).not.toContain("close:writer");
    expect(events).not.toContain("close:reader");

    releaseRollback.resolve();
    expect(await outcome).toBe(insertError);
    await nextEventLoopTurn();

    expect(unhandledRejections).toEqual([]);
    const rollbackEndIdx = events.indexOf("rollback:end");
    expect(rollbackEndIdx).toBeGreaterThan(-1);
    expect(events.indexOf("close:writer")).toBeGreaterThan(rollbackEndIdx);
    expect(events.indexOf("close:reader")).toBeGreaterThan(rollbackEndIdx);
  });

  test("awaits pending rollback before closing sessions when first read fails", async () => {
    const readError = new Error("forced reader failure");
    const { harness, events, rollbackStarted, releaseRollback } = makeGatedRollbackSetup({
      onBeforeCommitRead: async () => {
        throw readError;
      }
    });

    const outcome = verifyTransactionVisibility(harness, "row-2", "val-2").then(
      () => {
        throw new Error("expected visibility check to reject");
      },
      (error: unknown) => error
    );

    await rollbackStarted.promise;
    await nextEventLoopTurn();
    expect(events).not.toContain("close:writer");
    expect(events).not.toContain("close:reader");

    releaseRollback.resolve();
    expect(await outcome).toBe(readError);
    await nextEventLoopTurn();

    expect(unhandledRejections).toEqual([]);
    const rollbackEndIdx = events.indexOf("rollback:end");
    expect(rollbackEndIdx).toBeGreaterThan(-1);
    expect(events.indexOf("close:writer")).toBeGreaterThan(rollbackEndIdx);
    expect(events.indexOf("close:reader")).toBeGreaterThan(rollbackEndIdx);
  });

  test("awaits pending rollback before closing sessions when an uncommitted row is visible", async () => {
    const { harness, events, rollbackStarted, releaseRollback } = makeGatedRollbackSetup({
      onBeforeCommitRead: async () => ({ rows: [{ value: "leaked-uncommitted" }] })
    });

    const outcome = verifyTransactionVisibility(harness, "row-3", "val-3").then(
      () => {
        throw new Error("expected visibility check to reject");
      },
      (error: unknown) => error
    );

    await rollbackStarted.promise;
    await nextEventLoopTurn();
    expect(events).not.toContain("close:writer");
    expect(events).not.toContain("close:reader");

    releaseRollback.resolve();
    const caught = await outcome;
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/stay hidden before commit/);
    await nextEventLoopTurn();

    expect(unhandledRejections).toEqual([]);
    const rollbackEndIdx = events.indexOf("rollback:end");
    expect(rollbackEndIdx).toBeGreaterThan(-1);
    expect(events.indexOf("close:writer")).toBeGreaterThan(rollbackEndIdx);
    expect(events.indexOf("close:reader")).toBeGreaterThan(rollbackEndIdx);
  });

  test("preserves original query error when session close also rejects after rollback", async () => {
    const readError = new Error("query failed");
    const closeError = new Error("reader close failed");
    const { harness, events, rollbackStarted, releaseRollback } = makeGatedRollbackSetup({
      onBeforeCommitRead: async () => {
        throw readError;
      },
      onClose: async (label) => {
        if (label === "reader") {
          throw closeError;
        }
      }
    });

    const outcome = verifyTransactionVisibility(harness, "row-4", "val-4").then(
      () => {
        throw new Error("expected visibility check to reject");
      },
      (error: unknown) => error
    );

    await rollbackStarted.promise;
    releaseRollback.resolve();
    const caught = await outcome;

    expect(unhandledRejections).toEqual([]);
    expect(caught).toBeInstanceOf(AggregateError);
    const agg = caught as AggregateError;
    expect(agg.cause).toBe(readError);
    expect(agg.errors).toEqual([readError, closeError]);
    expect(events.indexOf("close:reader")).toBeGreaterThan(events.indexOf("rollback:end"));
  });

  test("stops started container if getConnectionUri or createClient throws without logging URI", async () => {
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

  test("closes primary client and stops container once when primary connect fails", async () => {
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

  test("preserves primary setup error when primary close or container stop also fails", async () => {
    const connectError = new Error("primary handshake failed");
    const closeError = new Error("primary end failed");
    const stopError = new Error("container stop failed");
    let stopCount = 0;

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

  test("surfaces one or both rejected session closes during shutdown while closing all tracked clients", async () => {
    async function runWithCloseFailures(rejectLabels: string[]) {
      const labels = ["primary", "clientA", "clientB"] as const;
      const closeCounts: Record<string, number> = { primary: 0, clientA: 0, clientB: 0 };
      let stopCount = 0;
      let index = 0;

      const harness = await createPostgresHarness({
        startContainer: async (): Promise<ManagedContainer> => ({
          getConnectionUri: () => "postgres://test:test@127.0.0.1:54329/test",
          async stop() {
            stopCount += 1;
          }
        }),
        createClient: (): ManagedClient => {
          const label = labels[index] ?? "extra";
          index += 1;
          return {
            async connect() {},
            async end() {
              closeCounts[label] = (closeCounts[label] ?? 0) + 1;
              if (rejectLabels.includes(label)) {
                throw new Error(`close failed for ${label}`);
              }
            },
            async query() {
              return { rows: [] };
            }
          };
        }
      });

      await harness.connect();
      await harness.connect();
      return { harness, closeCounts, getStopCount: () => stopCount };
    }

    const single = await runWithCloseFailures(["clientA"]);
    await expect(single.harness.stop()).rejects.toThrowError("close failed for clientA");
    expect(single.closeCounts).toEqual({ primary: 1, clientA: 1, clientB: 1 });
    expect(single.getStopCount()).toBe(1);

    const both = await runWithCloseFailures(["clientA", "clientB"]);
    try {
      await both.harness.stop();
      throw new Error("expected stop() to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).errors.map((e) => (e as Error).message)).toEqual([
        "close failed for clientA",
        "close failed for clientB"
      ]);
    }
    expect(both.closeCounts).toEqual({ primary: 1, clientA: 1, clientB: 1 });
    expect(both.getStopCount()).toBe(1);
  });

  test("continues closing remaining clients and stops container when end() throws synchronously", async () => {
    const connectError = new Error("connect failed");
    const syncCloseError = new Error("sync end throw");
    let startupStopCount = 0;

    // Synchronous throw during failed startup still stops container and keeps connectError as cause.
    try {
      await createPostgresHarness({
        startContainer: async (): Promise<ManagedContainer> => ({
          getConnectionUri: () => "postgres://test:test@127.0.0.1:54329/test",
          async stop() {
            startupStopCount += 1;
          }
        }),
        createClient: (): ManagedClient => ({
          async connect() {
            throw connectError;
          },
          end() {
            throw syncCloseError;
          },
          async query() {
            return { rows: [] };
          }
        })
      });
      throw new Error("expected startup to fail");
    } catch (error) {
      expect(startupStopCount).toBe(1);
      expect(error).toBeInstanceOf(AggregateError);
      const agg = error as AggregateError;
      expect(agg.cause).toBe(connectError);
      expect(agg.errors).toEqual([connectError, syncCloseError]);
    }

    // Synchronous throw during shutdown with multiple clients still closes remaining clients and stops container once.
    const closeCounts = [0, 0, 0];
    let stopCount = 0;
    let index = 0;

    const harness = await createPostgresHarness({
      startContainer: async (): Promise<ManagedContainer> => ({
        getConnectionUri: () => "postgres://test:test@127.0.0.1:54329/test",
        async stop() {
          stopCount += 1;
        }
      }),
      createClient: (): ManagedClient => {
        const slot = index;
        index += 1;
        return {
          async connect() {},
          end() {
            closeCounts[slot] = (closeCounts[slot] ?? 0) + 1;
            if (slot === 0) {
              throw syncCloseError;
            }
            return Promise.resolve();
          },
          async query() {
            return { rows: [] };
          }
        };
      }
    });

    await harness.connect();
    await harness.connect();

    const [first, second] = await Promise.allSettled([harness.stop(), harness.stop()]);
    const repeated = await harness.stop().then(
      () => undefined,
      (err: unknown) => err
    );

    expect(first.status).toBe("rejected");
    expect(second.status).toBe("rejected");
    if (first.status === "rejected" && second.status === "rejected") {
      expect(first.reason).toBe(syncCloseError);
      expect(second.reason).toBe(syncCloseError);
    }
    expect(repeated).toBe(syncCloseError);
    expect(closeCounts).toEqual([1, 1, 1]);
    expect(stopCount).toBe(1);
  });

  test("concurrent and repeated stop() calls share one teardown and close each client once", async () => {
    const endCounts = { primary: 0, extra: 0 };
    const stopStarted = createSignal();
    const releaseStop = createSignal();
    let stopCount = 0;
    let clientIndex = 0;

    const harness = await createPostgresHarness({
      startContainer: async (): Promise<ManagedContainer> => ({
        getConnectionUri: () => "postgres://test:test@127.0.0.1:54329/test",
        async stop() {
          stopCount += 1;
          stopStarted.resolve();
          await releaseStop.promise;
        }
      }),
      createClient: (): ManagedClient => {
        clientIndex += 1;
        const key = clientIndex === 1 ? "primary" : "extra";
        return {
          async connect() {},
          async end() {
            endCounts[key] += 1;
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

    const stopA = harness.stop();
    const stopB = harness.stop();
    await stopStarted.promise;
    releaseStop.resolve();
    await Promise.all([stopA, stopB]);
    await harness.stop();

    expect(endCounts.primary).toBe(1);
    expect(endCounts.extra).toBe(2);
    expect(stopCount).toBe(1);
    await expect(harness.connect()).rejects.toThrowError(/after PostgresHarness\.stop/);
  });
});
