import { expect, test, vi } from "vitest";
import { webhookHandler } from "../../../src/interfaces/http/webhooks";
import type { Observation } from "../../../src/infra/providers/contract";

const binding = { projectId: "project", accountId: "account", provider: "stripe", merchantRef: "acct_test", environment: "test" } as const;
const scope = { provider: binding.provider, merchantRef: binding.merchantRef, environment: binding.environment, apiVersion: "version" };
const observation: Observation = { ...scope, reference: "ref", resource: "payment", schemaVersion: 1, source: "verified_webhook",
  observedAt: 1, effectiveAt: 1, ids: { event: "evt_1", intent: "pi_1" }, outcome: "pending", nextAction: "verify", reason: "processing" };
const request = (body = " { \"synthetic\": true } ") => new Request("https://example.invalid/webhook", { method: "POST", body });

function fixture() {
  const parse = vi.fn(async (raw: Uint8Array, headers: Headers) => { void raw; void headers; return { observations: [observation] }; });
  const persist = vi.fn(async () => {});
  const handler = webhookHandler({ binding, adapter: { scope, parseAndVerifyWebhook: parse }, persist, admit: async () => true });
  return { handler, parse, persist };
}

test("F16: a database outage cannot acknowledge a verified delivery", async () => {
  const { handler, persist } = fixture();
  persist.mockRejectedValueOnce(new Error("storage unavailable"));
  expect((await handler(request())).status).toBe(503);
});

test("F16: success waits for durable insertion and authenticates unchanged bytes", async () => {
  const { handler, parse, persist } = fixture();
  let release!: () => void;
  persist.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  let complete = false;
  const response = handler(request()).then(r => { complete = true; return r; });
  await vi.waitFor(() => expect(persist).toHaveBeenCalledOnce());
  expect(complete).toBe(false);
  expect(Buffer.from(parse.mock.calls[0]![0]).toString()).toBe(" { \"synthetic\": true } ");
  release();
  expect((await response).status).toBe(200);
});

test("F16: chunked input above the actual byte limit is rejected before authentication", async () => {
  const { handler, parse, persist } = fixture();
  const stream = new ReadableStream({start(c) { c.enqueue(new Uint8Array(1_048_576)); c.enqueue(new Uint8Array(1)); c.close(); }});
  const req = new Request("https://example.invalid", { method: "POST", body: stream, duplex: "half" } as RequestInit);
  expect((await handler(req)).status).toBe(413);
  expect(parse).not.toHaveBeenCalled();
  expect(persist).not.toHaveBeenCalled();
});

test("T14: wrong account or mode cannot write the inbox", async () => {
  const { handler, parse, persist } = fixture();
  parse.mockResolvedValueOnce({ observations: [{ ...observation, environment: "live" }] });
  expect((await handler(request())).status).toBe(400);
  expect(persist).not.toHaveBeenCalled();
});

test("invalid authentication cannot write the inbox", async () => {
  const { handler, parse, persist } = fixture();
  parse.mockRejectedValueOnce(new Error("signature"));
  expect((await handler(request())).status).toBe(401);
  expect(persist).not.toHaveBeenCalled();
});

test("consumed or compressed raw bytes fail before parsing", async () => {
  const { handler, parse, persist } = fixture();
  const consumed = request();
  await consumed.text();
  expect((await handler(consumed)).status).toBe(400);
  expect((await handler(new Request("https://example.invalid", { method: "POST", body: "{}", headers: { "Content-Encoding": "gzip" } }))).status).toBe(400);
  expect(parse).not.toHaveBeenCalled();
  expect(persist).not.toHaveBeenCalled();
});

test("aborted streaming body cannot be admitted", async () => {
  const { handler, parse, persist } = fixture();
  const controller = new AbortController();
  const stream = new ReadableStream({start(c) { c.enqueue(new Uint8Array([1])); }});
  const req = new Request("https://example.invalid", { method: "POST", body: stream, signal: controller.signal, duplex: "half" } as RequestInit);
  const response = handler(req);
  controller.abort();
  expect((await response).status).toBe(400);
  expect(parse).not.toHaveBeenCalled();
  expect(persist).not.toHaveBeenCalled();
});
