import { createHash } from "node:crypto";
import { MAX_PROVIDER_BYTES, type ProviderAdapter } from "../../../infra/providers/contract";
import type { MerchantBinding } from "../../../infra/vault/eligibility";
import { normalize, type InboxEnvelope } from "../../../orchestration/webhooks/evidence";

/** Trusted endpoint configuration. Mount before any body parser; admit must enforce host rate limits. */
export interface WebhookEndpoint {
  binding: MerchantBinding;
  adapter: Pick<ProviderAdapter, "scope" | "parseAndVerifyWebhook">;
  admit(request: Request): Promise<boolean>;
  /** Resolves only after confirmed database commit, including a durable duplicate. */
  persist(binding: MerchantBinding, digest: string, envelope: InboxEnvelope): Promise<void>;
}

function response(status: number): Response {
  return new Response(null, { status, headers: { "Cache-Control": "no-store", ...(status === 405 ? { Allow: "POST" } : {}) } });
}

async function readRaw(request: Request): Promise<Uint8Array | 413 | 400> {
  if (request.bodyUsed || !request.body || request.body.locked) return 400;
  const length = request.headers.get("content-length");
  if (length !== null && !/^\d+$/.test(length)) return 400;
  if (length !== null && Number(length) > MAX_PROVIDER_BYTES) return 413;
  const reader = request.body.getReader();
  const buffer = new Uint8Array(MAX_PROVIDER_BYTES);
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  let size = 0;
  let chunks = 0;
  try {
    while (true) {
      if (signal.aborted) return 400;
      const item = await reader.read();
      if (signal.aborted) return 400;
      if (item.done) break;
      if (++chunks > MAX_PROVIDER_BYTES + 1024) { abort(); return 413; }
      size += item.value.byteLength;
      if (size > MAX_PROVIDER_BYTES) {
        // Do not wait for an untrusted producer to finish cancelling.
        void reader.cancel().catch(() => {});
        return 413;
      }
      buffer.set(item.value, size - item.value.byteLength);
    }
    if (length !== null && size !== Number(length)) return 400;
    return buffer.subarray(0, size);
  } catch { return 400; }
  finally { signal.removeEventListener("abort", abort); reader.releaseLock(); }
}

/** Creates a POST handler for one server-resolved account, never a payload-selected tenant. */
export function webhookHandler(endpoint: WebhookEndpoint): (request: Request) => Promise<Response> {
  const binding = { ...endpoint.binding };
  const scope = { ...endpoint.adapter.scope };
  return async request => {
    if (request.method !== "POST") return response(405);
    if (request.bodyUsed || !request.body || request.body.locked) return new Response("Raw webhook body unavailable; mount before body parsers.", { status: 400, headers: { "Cache-Control": "no-store" } });
    if (request.headers.has("content-encoding") && request.headers.get("content-encoding") !== "identity") return response(400);
    if (binding.provider !== scope.provider || binding.environment !== scope.environment || binding.merchantRef !== scope.merchantRef) return response(503);
    try { if (!await endpoint.admit(request)) return response(429); } catch { return response(503); }
    const raw = await readRaw(request);
    if (typeof raw === "number") return response(raw);
    const digest = createHash("sha256").update(raw).digest("hex");
    let result;
    try { result = await endpoint.adapter.parseAndVerifyWebhook(raw, request.headers); }
    catch { return response(401); }
    let envelope;
    try { envelope = normalize(binding, scope, result); }
    catch { return response(400); }
    if (!envelope) return response(400);
    try { await endpoint.persist(binding, digest, envelope); }
    catch { return response(503); }
    return response(200);
  };
}
