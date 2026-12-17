import { afterEach, describe, expect, test, vi } from "vitest";
import { RooqxError } from "../../../src/foundation/errors";
import { emitLog, logIdFromTrustedUuid } from "../../../src/foundation/logger";
import type { LogDestination, LogOptions } from "../../../src/foundation/logger";

const success = { action: "settle", result: "ok" } as const;
const failure = { action: "settle", result: "error" } as const;
const timestamp = "2026-12-17T12:00:00.000Z";

function recordLogs() {
  const calls: unknown[][] = [];
  const bytes: Buffer[] = [];
  return {
    calls,
    bytes,
    destination: {
      info(...args: unknown[]) {
        calls.push(args);
        bytes.push(Buffer.from(JSON.stringify(args), "utf8"));
      }
    }
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("foundation logger", () => {
  test("emits exact operational fields and drops a secret under a misleading key", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(timestamp));
    const { destination, calls, bytes } = recordLogs();
    const marker = "synthetic-misleading-diagnostic-secret";
    const input = {
      action: "settle",
      result: "ok",
      mode: "test",
      resourceType: "payment",
      latencyMs: 18.5,
      attempt: 1,
      ownerGeneration: 2,
      diagnosticHint: marker
    } as const;
    const expected = {
      time: timestamp,
      action: "settle",
      resultCode: "OK",
      mode: "test",
      resourceType: "payment",
      latencyMs: 18.5,
      attempt: 1,
      ownerGeneration: 2
    };

    emitLog(destination, input);

    expect(calls).toEqual([[expected]]);
    expect(Reflect.ownKeys(calls[0]?.[0] as object).sort()).toEqual(Object.keys(expected).sort());
    expect(bytes).toHaveLength(1);
    expect(JSON.parse(bytes[0]!.toString("utf8"))).toEqual([expected]);
    expect(bytes.every((entry) => !entry.includes(marker))).toBe(true);
  });

  test("keeps verified operational UUIDs and ignores raw strings and forged handles", () => {
    const { destination, calls } = recordLogs();
    const correlationUuid = "11111111-1111-4111-8111-111111111111";
    const resourceUuid = "22222222-2222-7222-8222-222222222222";
    const rawUuid = "33333333-3333-4333-8333-333333333333";
    const correlationId = logIdFromTrustedUuid(correlationUuid);
    const resourceId = logIdFromTrustedUuid(resourceUuid);

    emitLog(destination, { ...success, correlationId, resourceType: "payment", resourceId });
    emitLog(destination, { ...success, resourceId });
    emitLog(destination, {
      ...success,
      resourceType: "payment",
      correlationId: rawUuid,
      resourceId: { value: resourceUuid }
    } as unknown as LogOptions);

    expect(calls).toEqual([
      [{ time: expect.any(String), action: "settle", resultCode: "OK",
        correlationId: correlationUuid, resourceType: "payment", resourceId: resourceUuid }],
      [{ time: expect.any(String), action: "settle", resultCode: "OK" }],
      [{ time: expect.any(String), action: "settle", resultCode: "OK", resourceType: "payment" }]
    ]);

    for (const invalid of [rawUuid + "\n", "1".repeat(100_000), 123, { id: rawUuid },
      "33333333-3333-1333-8333-333333333333", "33333333-3333-4333-7333-333333333333"]) {
      expect(logIdFromTrustedUuid(invalid)).toBeUndefined();
    }
  });

  test("keeps only a library error code and excludes secrets from every sink argument", () => {
    const { destination, calls, bytes } = recordLogs();
    const markers = {
      email: "synthetic-person@example.invalid",
      phone: "+1-202-555-0142",
      accountNumber: "synthetic-account-01",
      pan: "synthetic-pan-02",
      cvv: "synthetic-cvv-03",
      ip: "192.0.2.46",
      authorization: "Bearer synthetic-header-04",
      cookie: "synthetic-cookie-05",
      credential: "synthetic-provider-key-06",
      connection: "postgres://synthetic-user:synthetic-pass@example.invalid/demo",
      link: "https://checkout.example.invalid/synthetic-checkout-07",
      nested: "synthetic-nested-08",
      cause: "synthetic-cause-09",
      stack: "synthetic-stack-10",
      message: "synthetic-message-11",
      mode: "synthetic-mode-12",
      resourceType: "synthetic-resource-13",
      control: "synthetic-control-14",
      hook: "synthetic-serialization-15"
    };
    const error = new Error(markers.message, { cause: new Error(markers.cause) });
    error.stack = markers.stack;
    let hooks = 0;
    const nested = {
      toJSON() {
        hooks += 1;
        throw new Error(markers.hook);
      }
    };
    const input = {
      ...failure,
      error,
      headers: { authorization: markers.authorization, cookie: markers.cookie },
      request: { remoteAddress: markers.ip, checkoutUrl: markers.link },
      customer: { email: markers.email, phone: markers.phone },
      bank: { accountNumber: markers.accountNumber, pan: markers.pan, cvv: markers.cvv },
      providerKey: markers.credential,
      connection: markers.connection,
      data: [nested, [markers.nested]],
      mode: markers.mode,
      resourceType: markers.resourceType,
      resourceId: markers.link,
      correlationId: markers.control + "\r\n",
      latencyMs: Infinity,
      attempt: -1,
      ownerGeneration: "synthetic-generation-16",
      toJSON: nested.toJSON
    };

    expect(emitLog(destination, input as unknown as LogOptions)).toBe("submitted");

    expect(calls).toEqual([[{
      time: expect.any(String), action: "settle", resultCode: "INTERNAL_ERROR"
    }]]);
    expect(Reflect.ownKeys(calls[0]?.[0] as object).sort()).toEqual(["action", "resultCode", "time"]);
    expect(bytes).toHaveLength(1);
    for (const marker of [...Object.values(markers), input.ownerGeneration]) {
      expect(bytes.every((entry) => !entry.includes(marker))).toBe(true);
    }
    expect(hooks).toBe(0);
  });

  test("uses the stored code for genuine errors and fails closed for forged errors", () => {
    const { destination, calls } = recordLogs();
    const rollback = new RooqxError("TRANSACTION_ROLLBACK", { environment: "live" });
    const forged = Object.assign(Object.create(RooqxError.prototype) as object, {
      name: "RooqxError",
      code: "TRANSACTION_ROLLBACK",
      retryable: true
    });
    for (const error of [rollback, forged, { code: "TRANSACTION_ROLLBACK" }, undefined]) {
      emitLog(destination, { ...failure, error });
    }

    expect(calls).toEqual([
      [{ time: expect.any(String), action: "settle", resultCode: "TRANSACTION_ROLLBACK" }],
      ...Array.from({ length: 3 }, () => [
        { time: expect.any(String), action: "settle", resultCode: "INTERNAL_ERROR" }
      ])
    ]);
  });

  test("avoids getters, coercion, inherited fields and traversal of cyclic options", () => {
    const { destination, calls } = recordLogs();
    const get = vi.fn(() => { throw new Error("synthetic-accessor"); });
    const inherited = Object.create({
      action: "settle",
      correlationId: logIdFromTrustedUuid("11111111-1111-4111-8111-111111111111")
    }) as LogOptions;
    const input = Object.assign(Object.create(inherited) as object, failure, {
      latencyMs: { valueOf: get, [Symbol.toPrimitive]: get }
    });
    Object.defineProperties(input, {
      error: { get, enumerable: true },
      mode: { get, enumerable: true },
      toJSON: { get, enumerable: true },
      context: { value: input, enumerable: true }
    });

    expect(emitLog(destination, input as unknown as LogOptions)).toBe("submitted");
    expect(emitLog(destination, inherited)).toBe("discarded");
    expect(emitLog(destination, Object.defineProperty({}, "action", { get }) as LogOptions))
      .toBe("discarded");
    expect(calls).toEqual([[{
      time: expect.any(String), action: "settle", resultCode: "INTERNAL_ERROR"
    }]]);
    expect(get).not.toHaveBeenCalled();
  });

  test("executes no proxy traps and still emits after a revoked options object", () => {
    const { destination, calls } = recordLogs();
    const trap = vi.fn(() => { throw new Error("synthetic-trap"); });
    const active = new Proxy(success, {
      get: trap, has: trap, getPrototypeOf: trap, ownKeys: trap, getOwnPropertyDescriptor: trap
    });
    const revoked = Proxy.revocable(success, {});
    revoked.revoke();

    expect(emitLog(destination, active)).toBe("discarded");
    expect(emitLog(destination, revoked.proxy)).toBe("discarded");
    expect(logIdFromTrustedUuid(active)).toBeUndefined();
    expect(emitLog(destination, {
      ...failure,
      error: active,
      correlationId: revoked.proxy
    } as unknown as LogOptions)).toBe("submitted");
    expect(emitLog(destination, { ...failure, error: revoked.proxy })).toBe("submitted");
    expect(emitLog(destination, success)).toBe("submitted");

    expect(trap).not.toHaveBeenCalled();
    expect(calls).toEqual([
      [{ time: expect.any(String), action: "settle", resultCode: "INTERNAL_ERROR" }],
      [{ time: expect.any(String), action: "settle", resultCode: "INTERNAL_ERROR" }],
      [{ time: expect.any(String), action: "settle", resultCode: "OK" }]
    ]);
  });

  test("validates closed fields and numeric ranges without coercion", () => {
    const { destination, calls } = recordLogs();
    const invalidInputs = [
      { ...success, action: "settle\nsynthetic-action" },
      { ...success, result: "synthetic-result" }, null, 14
    ];
    for (const invalid of invalidInputs) {
      expect(emitLog(destination, invalid as LogOptions)).toBe("discarded");
    }
    for (const value of [NaN, -1, 2_147_483_648, 2n, "1", -Infinity]) {
      expect(emitLog(destination, {
        ...success, latencyMs: value, attempt: value, ownerGeneration: value
      } as LogOptions)).toBe("submitted");
    }
    emitLog(destination, { ...success, latencyMs: -0, attempt: 0, ownerGeneration: 1.25 });
    emitLog(destination, {
      ...success, mode: "live", latencyMs: 86_400_000, attempt: 2_147_483_647, ownerGeneration: 1
    });

    const expected = { time: expect.any(String), action: "settle", resultCode: "OK" };
    expect(calls).toEqual([
      ...Array.from({ length: 6 }, () => [expected]),
      [{ ...expected, latencyMs: 0 }],
      [{ ...expected, mode: "live", latencyMs: 86_400_000, attempt: 2_147_483_647, ownerGeneration: 1 }]
    ]);
  });

  test("emits a fresh flat snapshot on every call", () => {
    const { destination, calls, bytes } = recordLogs();
    const input: { action: "settle"; result: "ok"; attempt: number } = { ...success, attempt: 1 };

    emitLog(destination, input);
    input.attempt = 2;
    emitLog(destination, input);

    const first = calls[0]?.[0];
    const second = calls[1]?.[0];
    expect(first).not.toBe(input);
    expect(first).not.toBe(second);
    expect(first).toMatchObject({ attempt: 1 });
    expect(second).toMatchObject({ attempt: 2 });
    expect(JSON.stringify(calls[0])).toBe(bytes[0]?.toString("utf8"));
  });

  test("reports sink failure without fallback output or financial retry advice", () => {
    const { destination, calls, bytes } = recordLogs();
    const marker = "synthetic-destination-secret";
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const failures = [new Error(marker), new RooqxError("TRANSACTION_ROLLBACK")];
    const info = vi.fn((...args: Parameters<typeof destination.info>) => {
      destination.info(...args);
      const error = failures.shift();
      if (error) throw error;
    });

    expect(emitLog({ info }, success)).toBe("sink_failed");
    expect(emitLog({ info }, success)).toBe("sink_failed");
    expect(emitLog({ info }, success)).toBe("submitted");

    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
    expect(calls).toEqual(Array.from({ length: 3 }, () => [
      { time: expect.any(String), action: "settle", resultCode: "OK" }
    ]));
    expect(bytes).toHaveLength(3);
    expect(bytes.every((entry) => !entry.includes(marker))).toBe(true);
  });

  const asyncMarker = "synthetic-async-destination-secret";
  test.each([
    ["async throw after an await", async () => {
      await Promise.resolve();
      throw new Error(asyncMarker);
    }],
    ["returned rejection", () => Promise.reject(new Error(asyncMarker))],
    ["async typed rollback", async () => {
      await Promise.resolve();
      throw new RooqxError("TRANSACTION_ROLLBACK");
    }],
    ["fulfilled Promise", () => Promise.resolve()],
    ["fulfilled Promise with a late then getter", (getThen: () => never) => {
      const value = {};
      const completion = Promise.resolve(value);
      Object.defineProperty(value, "then", { get: getThen });
      return completion;
    }],
    ["fulfilled Promise with a subsequently revoked proxy", () => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      const completion = Promise.resolve(proxy);
      revoke();
      return completion;
    }]
  ] as const)("reports sink failure for %s and keeps later submission working", async (_, complete) => {
    const { destination, calls, bytes } = recordLogs();
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const getThen = vi.fn(() => { throw new Error(asyncMarker); });
    const adapter: LogDestination = {
      info(event) {
        destination.info(event);
        return complete(getThen);
      }
    };

    const status = emitLog(adapter, success);
    // Rejections must be observed before Node checks them at the end of the turn.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const nextStatus = emitLog(destination, success);

    expect(status).toBe("sink_failed");
    expect(nextStatus).toBe("submitted");
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
    expect(getThen).not.toHaveBeenCalled();
    expect(calls).toStrictEqual(Array.from({ length: 2 }, () => [
      { time: expect.any(String), action: "settle", resultCode: "OK" }
    ]));
    expect(bytes).toHaveLength(2);
    expect(bytes.every((entry) => !entry.includes(asyncMarker))).toBe(true);
  });

  test("ignores a foreign return value without reading its then getter", () => {
    const { destination, calls } = recordLogs();
    const getThen = vi.fn(() => { throw new Error("synthetic-then-getter"); });
    const foreign = Object.defineProperty({}, "then", { get: getThen });
    const adapter: LogDestination = {
      info(event) {
        destination.info(event);
        return foreign;
      }
    };

    expect(emitLog(adapter, success)).toBe("submitted");
    expect(calls).toHaveLength(1);
    expect(getThen).not.toHaveBeenCalled();
  });
});
