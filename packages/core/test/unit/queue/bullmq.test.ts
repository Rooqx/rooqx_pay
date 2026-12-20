import { expect, test, vi } from "vitest";
import { bullmq } from "../../../src/infra/queue/bullmq";
import { createBullmq, type BullmqPeer } from "../../../src/infra/queue/bullmq/runtime";
import { signalCommittedHook } from "../../../src/orchestration/hooks";
import { generateUuidV7 } from "../../../src/infra/database/uuid";
import { RooqxError } from "../../../src/foundation/errors";

const identity = () => ({projectId: generateUuidV7(), environment: "test" as const, deliveryKey: generateUuidV7()});

test("F17 defaults to disabled without loading an optional peer", async () => {
  const adapter = bullmq();
  expect(await adapter.enqueue(identity())).toBe("disabled");
  await adapter.close();
});

test("F17 only confirmed commit outcomes can publish a scoped identity", async () => {
  const data = identity();
  const enqueue = vi.fn(async () => "queued" as const);
  expect(await signalCommittedHook({status: "outcome_unknown", error: new RooqxError("OUTCOME_UNKNOWN"), attempts: 1},
    enqueue)).toBe("not_committed");
  expect(enqueue).not.toHaveBeenCalled();
  expect(await signalCommittedHook({status: "committed", value: data, attempts: 1, cleanupFailed: false}, enqueue)).toBe("queued");
  expect(enqueue).toHaveBeenCalledExactlyOnceWith(data);
});

test("F17 lost producer reply does not change the durable outcome", async () => {
  const data = identity();
  expect(await signalCommittedHook({status: "committed", value: data, attempts: 1, cleanupFailed: false},
    async () => { throw new Error("synthetic sensitive reply"); })).toBe("unavailable");
});


test("only the scoped identity is published and valid jobs reach the injected dispatcher", async () => {
  const data = identity(), dispatch = vi.fn(async () => {});
  const add = vi.fn(async () => {}), close = vi.fn(async () => {}), disconnect = vi.fn(async () => {});
  let processor!: (job: {name: string; data: unknown}) => Promise<void>;
  class Queue {
    add = add; close = close; disconnect = disconnect; on = vi.fn();
  }
  class Worker {
    constructor(_name: string, run: typeof processor) { processor = run; }
    close = close; disconnect = disconnect; on = vi.fn();
  }
  const load = vi.fn(async (): Promise<BullmqPeer> => ({Queue, Worker}));
  const adapter = createBullmq({enabled: true, projectId: data.projectId, environment: data.environment,
    redisUrl: "redis://127.0.0.1:6379", dispatch}, load);
  try {
    expect(load).not.toHaveBeenCalled();
    await expect(adapter.enqueue({...data, providerPayload: "synthetic secret"})).rejects.toThrow();
    await expect(adapter.enqueue({...data, environment: "live"})).rejects.toThrow();
    expect(load).not.toHaveBeenCalled();
    expect(await adapter.enqueue(data)).toBe("queued");
    expect(add).toHaveBeenCalledExactlyOnceWith("hook", data, {attempts: 1, removeOnComplete: true, removeOnFail: true});
    expect(await adapter.start()).toBe("started");
    expect(await adapter.start()).toBe("started");
    for (const job of [{name: "other", data}, {name: "hook", data: {...data, environment: "live"}},
      {name: "hook", data: {...data, deliveryKey: "bad"}}, {name: "hook", data: {...data, extra: true}}])
      await processor(job);
    expect(dispatch).not.toHaveBeenCalled();
    await processor({name: "hook", data});
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(data, expect.any(Number), expect.any(AbortSignal));
  } finally { await adapter.close(); }
  await adapter.close();
  expect(close).toHaveBeenCalledTimes(2);
  expect(await adapter.enqueue(data)).toBe("unavailable");
  expect(await adapter.start()).toBe("unavailable");
});

test("lost Redis reply is bounded and a new producer can recover", async () => {
  const data = identity();
  let instances = 0;
  const close = vi.fn(async () => {}), disconnect = vi.fn(async () => {});
  class Queue {
    instance = ++instances;
    add = async () => { if (this.instance === 1) await new Promise(() => {}); };
    close = close; disconnect = disconnect; on = vi.fn();
  }
  const adapter = createBullmq({enabled: true, projectId: data.projectId, environment: data.environment,
    redisUrl: "redis://127.0.0.1:6379"}, async () => ({Queue, Worker: Queue} as BullmqPeer));
  try {
    expect(await adapter.enqueue(data)).toBe("unavailable");
    // A failed producer is retired before a replacement can connect.
    await new Promise(resolve => setImmediate(resolve));
    expect(await adapter.enqueue(data)).toBe("queued");
    expect(instances).toBe(2);
  } finally { await adapter.close(); }
  expect(disconnect).toHaveBeenCalledTimes(2);
});

test("a missing peer is sanitized and never prevents polling", async () => {
  const data = identity();
  const adapter = createBullmq({enabled: true, projectId: data.projectId, environment: data.environment,
    redisUrl: "redis://127.0.0.1:6379", dispatch: async () => {}}, async () => {throw new Error("sensitive import error");});
  expect(await adapter.enqueue(data)).toBe("unavailable");
  expect(await adapter.start()).toBe("unavailable");
  await adapter.close();
});

test("shutdown waits for a retired producer instead of abandoning an owned Redis connection", async () => {
  const data = identity();
  let release!: () => void;
  const disconnecting = new Promise<void>(resolve => {release = resolve;});
  const close = vi.fn(async () => {});
  class Queue {
    add = async () => {throw new Error("lost reply");};
    disconnect = () => disconnecting;
    close = close; on = vi.fn();
  }
  const adapter = createBullmq({enabled: true, projectId: data.projectId, environment: data.environment,
    redisUrl: "redis://127.0.0.1:6379"}, async () => ({Queue, Worker: Queue} as BullmqPeer));
  expect(await adapter.enqueue(data)).toBe("unavailable");
  let finished = false;
  const shutdown = adapter.close().then(() => {finished = true;});
  try {
    await new Promise(resolve => setImmediate(resolve));
    expect(finished).toBe(false);
  } finally {release(); await shutdown;}
  expect(close).toHaveBeenCalledOnce();
});

test("an injected producer that never replies cannot delay the committed result indefinitely", async () => {
  const data = identity();
  vi.useFakeTimers();
  try {
    const result = signalCommittedHook({status: "committed", value: data, attempts: 1, cleanupFailed: false},
      () => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(1500);
    // Race against a synchronous sentinel so a broken implementation fails without hanging the suite.
    expect(await Promise.race([result, Promise.resolve("still_waiting")])).toBe("unavailable");
  } finally {vi.useRealTimers();}
});

test("invalid committed hint is unavailable without calling the producer", async () => {
  const enqueue = vi.fn(async () => "queued" as const);
  expect(await signalCommittedHook({status: "committed", value: {...identity(), deliveryKey: "invalid"},
    attempts: 1, cleanupFailed: false}, enqueue)).toBe("unavailable");
  expect(enqueue).not.toHaveBeenCalled();
});
