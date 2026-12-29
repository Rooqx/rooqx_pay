import { AsyncLocalStorage } from "node:async_hooks";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createPay } from "@rooqx-pay/core";
import type { AuthorityRequest, CheckoutInput, Pay, PayConfig, RefundInput } from "@rooqx-pay/core/types";
import { Store, type Order } from "./store.ts";

type Guest = NonNullable<ReturnType<Store["principal"]>>;
type Installation = {
  /** Installation owner supplies a verified TEST customer allocated exclusively to this guest. */
  provisionGuest(guestId: string): Promise<string>;
  /** Independent merchant approval: e.g. verified physical return or explicit
   * digital return policy. No request body decides eligibility. */
  approveReturn?(intent: Readonly<RefundInput>, order: Readonly<Order>): Promise<boolean>;
  config: Omit<PayConfig, "authorize" | "hooks" | "environment" | "deployment" | "allowedDestinations" | "appOrigin">;
};
type Context = { guest: Guest; order?: Order; refund?: RefundInput };
const authorityGlobal = globalThis as typeof globalThis & { rqxp042Authority?: AsyncLocalStorage<Context> };
const authority = authorityGlobal.rqxp042Authority ??= new AsyncLocalStorage<Context>();
const normalize = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const same = (a: unknown, b: unknown) => isDeepStrictEqual(normalize(a), normalize(b));

/** Request authorization is scoped to the authenticated server context.
 * Never accept an actor, amount, payment ID or authority DTO from the browser. */
function authorize(store: Store, request: AuthorityRequest) {
  const ctx = authority.getStore(), scope = store.scope;
  if (!ctx || !scope || request.projectId !== scope.projectId || request.environment !== "test" || !ctx.guest.customer || ctx.guest.expires <= Date.now() ||
      !same(request.identity, { customerId: ctx.guest.customer })) return null;
  const o = ctx.order ? store.authorizedOrder(ctx.guest,ctx.order.id) : undefined;
  let approved = false;
  if (request.operation === "checkout.create" && o && o.guest === ctx.guest.id && o.state === "reserved" && o.expires > Date.now()) {
    approved = same(request.intent, store.effective(o));
    if (!approved) console.error("rqxp042 checkout authorization mismatch");
  } else if (request.operation === "checkout.getSession" && o?.session && o.guest === ctx.guest.id) {
    approved = same(request.intent, { customerId: ctx.guest.customer, sessionId: o.session, orderReference: o.id, orderRevision: o.revision });
  } else if (request.operation === "refunds.create" && ctx.refund && o?.guest === ctx.guest.id) {
    approved = same(request.intent, ctx.refund);
  } else if (request.operation === "refunds.get" && o?.guest === ctx.guest.id && o.payment) {
    const i = request.intent as { customerId?: string; paymentId?: string; refundId?: string };
    approved = i.customerId === ctx.guest.customer && i.paymentId === o.payment &&
      store.returns(o.id).some(r => r.refund_id === i.refundId);
  } else if (request.operation === "entitlements.check") {
    const i = request.intent as {featureKey?:string};
    approved = ["field-notes","studio-atlas","studio-library"].includes(i.featureKey??"");
  } else if (request.operation === "entitlements.list") {
    approved = same(request.intent, { customerId: ctx.guest.customer });
  }
  return approved ? { actorId: ctx.guest.id, projectId: scope.projectId, environment: "test" as const, identity: request.identity } : null;
}

type Runtime = { store: Store; pay: Pay | null; installation: Installation | null; origin: string; presentations: string[]; checkoutOrigins: readonly string[] };
const globalRuntime = globalThis as typeof globalThis & { rqxp042Runtime?: Promise<Runtime> };
/** The local demo never provisions the engine or uses a live provider. An
 * installation must independently supply its restricted database and transport. */
export function runtime(): Promise<Runtime> {
  return globalRuntime.rqxp042Runtime ??= initialize().catch((error: unknown) => {
    delete globalRuntime.rqxp042Runtime;
    const candidate = (error as {code?:unknown})?.code;
    const code = typeof candidate === "string" && /^[A-Z_0-9]{1,50}$/.test(candidate) ? candidate : "INITIALIZATION_DENIED";
    console.error("rqxp042 startup",code);
    throw error;
  });
}
async function initialize(): Promise<Runtime> {
  const origin = process.env.RQXP042_ORIGIN ?? "http://127.0.0.1:30420";
  if (!/^http:\/\/127\.0\.0\.1:3042[0-9]$/.test(origin)) throw Error("invalid_local_origin");
  const dir = process.env.RQXP042_STORE_DIR ?? mkdtempSync(join(tmpdir(), "rqxp042_"));
  if (!isAbsolute(dir) || !/^rqxp042_[A-Za-z0-9_-]+$/.test(dir.split("/").at(-1) ?? "")) throw Error("invalid_store_directory");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o077) !== 0) throw Error("unsafe_store_directory");
  const file = join(dir, "merchant.sqlite");
  if (existsSync(file)) {
    const st = lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || (st.mode & 0o077) !== 0) throw Error("unsafe_store_file");
  }
  let installation: Installation | null = null;
  // Core explicitly rejects local synthetic checkout under NODE_ENV=production.
  // Preserve that protection: the built production storefront is browse/approval only.
  if (process.env.RQXP042_INSTALLATION_MODULE && process.env.NODE_ENV !== "production" && !process.env.VERCEL) {
    const path = process.env.RQXP042_INSTALLATION_MODULE;
    if (!isAbsolute(path) || !path.endsWith(".mjs")) throw Error("invalid_installation_path");
    const mod = await import(/* webpackIgnore: true */ pathToFileURL(path).href) as { installation?: Installation };
    if (!mod.installation || typeof mod.installation.provisionGuest !== "function") throw Error("invalid_installation");
    installation = mod.installation;
  }
  const config = installation?.config, account = config?.providers?.[0];
  if (config && (!account || config.providers?.length !== 1 || typeof config.database !== "string" ||
      !["127.0.0.1","localhost","[::1]"].includes(new URL(config.database).hostname) ||
      config.checkoutStart?.kind !== "synthetic-checkout-v1" || config.checkoutStart.environment !== "test")) throw Error("unqualified_test_installation");
  const store = new Store(file, config && account ? { projectId: config.projectId, account, origin, installationId:config.privacy.installationId, readinessNonce:config.privacy.readinessNonce } : undefined);
  chmodSync(file, 0o600);
  if (!config || !installation) return { store, pay: null, installation: null, origin, presentations: [], checkoutOrigins: [] };
  // Use the installed synthetic qualification and independent nonce authority,
  // but never let it replace the merchant's persisted approval fence.
  const pay = createPay({ ...config, environment: "test", deployment: "local", appOrigin: origin, allowedDestinations: [origin + "/"],
    checkoutStart: { ...config.checkoutStart!, withApproval: (lookup, use) => store.withApproval(lookup, use) },
    authorize: request => authorize(store, request), hooks: { onPaymentSucceeded: receipt => { store.recordReceipt(receipt); } } });
  return { store, pay, installation, origin, presentations: ["hosted_page", "redirect", "custom"], checkoutOrigins: [...config.checkoutStart!.qualification.origins] };
}
export const COOKIE = "rqxp042_guest";
export function tokenOf(request: Request) {
  const values = (request.headers.get("cookie") ?? "").split(";").map(s => s.trim()).filter(s => s.startsWith(COOKIE+"="));
  return values.length === 1 ? values[0]!.slice(COOKIE.length + 1) : "";
}
/** Bind to the configured loopback Host, not Next's internal localhost URL
 * normalization and never a user-supplied forwarded origin. */
export function hostAllowed(request: Request, expected: string) {
  const host = new URL(expected).host;
  return request.headers.get("host") === host &&
    (!request.headers.has("x-forwarded-host") || request.headers.get("x-forwarded-host") === host) &&
    (!request.headers.has("x-forwarded-proto") || request.headers.get("x-forwarded-proto") === "http");
}
export function originAllowed(request: Request, expected: string) {
  return hostAllowed(request,expected) && request.headers.get("origin") === expected &&
    (!request.headers.has("sec-fetch-site") || request.headers.get("sec-fetch-site") === "same-origin");
}
export const withGuest = <T>(guest: Guest, call: () => Promise<T>, order?: Order, refund?: RefundInput) =>
  authority.run({ guest, ...(order ? { order } : {}), ...(refund ? { refund } : {}) }, call);
export function safeOrder(rt: Runtime, o: Order) {
  return { id: o.id, revision: o.revision, expires: o.expires, state: o.state === "reserved" && o.expires <= Date.now() ? "released" : o.state,
    presentation: o.presentation, quote: o.quote, receipt: o.receipt, ready: !!rt.pay && !!o.customer, delivery: rt.store.delivery(o.id), returnBook: rt.store.returnBook(o) };
}
export async function checkout(rt: Runtime, guest: Guest, order: Order) {
  if (!rt.pay || !guest.customer || guest.customer !== order.customer || order.state !== "reserved" || order.expires <= Date.now()) throw Error("checkout_unavailable");
  const input: CheckoutInput = rt.store.input(order);
  const created = await withGuest(guest, () => rt.pay!.checkout.create(input), order);
  const u = new URL(created.checkoutUrl);
  const capability = u.origin === rt.origin && /^\/api\/pay\/checkout\/[A-Za-z0-9_-]{43}$/.test(u.pathname) ? u.pathname.split("/").at(-1) : undefined;
  rt.store.saveSession(order, created.sessionId, capability);
  if (order.presentation === "custom") {
    // Core issued the bearer link; do not accept an arbitrary browser URL.
    if (!capability) throw Error("checkout_unavailable");
    return { url: "/custom/"+capability, pending: false };
  }
  return { url: created.checkoutUrl, pending: created.start?.state === "pending" };
}
