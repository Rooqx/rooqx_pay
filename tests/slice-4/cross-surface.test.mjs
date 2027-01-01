import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

const root = resolve(import.meta.dirname, "../..");
const env = { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "production" };

/** Reserve only a free loopback port within each application's admitted range. */
async function freePort(first, last) {
  for (let port = first; port <= last; port++) {
    const server = createServer();
    const ok = await new Promise(resolve => {
      server.once("error", () => resolve(false));
      server.listen(port, "127.0.0.1", () => resolve(true));
    });
    if (ok) {
      await new Promise(resolve => server.close(resolve));
      return port;
    }
  }
  throw Error("No free test port");
}

async function start(entry, args, cwd, origin, options, readyPath) {
  const child = spawn(process.execPath, [entry, ...args], {
    cwd, env: { ...env, ...options }, stdio: ["ignore", "pipe", "pipe"]
  });
  let log = "";
  child.stdout.on("data", data => log += String(data));
  child.stderr.on("data", data => log += String(data));
  const closed = once(child, "close");
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const [code, signal] = await closed;
    assert(code === 0 || signal === "SIGTERM", "owned application did not stop cleanly");
  };
  try {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      assert.equal(child.exitCode, null, "application startup refused");
      try {
        const result = await fetch(origin + readyPath, { signal: AbortSignal.timeout(1000) });
        if (result.ok) return { stop, log: () => log };
      } catch { /* readiness polling only; not a concurrency barrier */ }
      await delay(100);
    }
    throw Error("application did not become ready");
  } catch (error) {
    await stop();
    throw error;
  }
}

/** Inspect outputs without printing a canary or reusable guest capability. */
function assertPrivate(sinks, markers) {
  for (const [name, bytes] of Object.entries(sinks)) {
    for (const marker of markers) {
      assert(!Buffer.from(bytes).includes(marker), name + " contains forbidden plaintext");
    }
  }
}

test("T27/T28/T29 ECO-01/02: two installed production HTTP surfaces refuse fabricated receipt and ambiguous guest authority", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rqxp042_slice4_"));
  const marker = "SYNTHETIC_PRIVATE_" + randomBytes(12).toString("hex");
  const markers = [marker];
  const transcript = [];
  const processes = [];
  let counters;
  try {
    const shopPort = await freePort(30420, 30429);
    const adminPort = await freePort(30400, 30409);
    const shop = "http://127.0.0.1:" + shopPort;
    const admin = "http://127.0.0.1:" + adminPort;
    processes.push(await start(
      join(root, "apps/playground/node_modules/next/dist/bin/next"),
      ["start", "--hostname", "127.0.0.1", "--port", String(shopPort)],
      join(root, "apps/playground"), shop,
      { RQXP042_ORIGIN: shop, RQXP042_STORE_DIR: dir, UNRELATED_PRIVATE: marker }, "/api/shop"
    ));
    processes.push(await start(
      join(root, "apps/standalone/dist/index.js"), [],
      join(root, "apps/standalone"), admin,
      { PORT: String(adminPort), RQXP_APP_ORIGIN: admin, UNRELATED_PRIVATE: marker }, "/healthz"
    ));
    async function call(origin, path, options, status) {
      const result = await fetch(origin + path, { redirect: "manual", signal: AbortSignal.timeout(10_000), ...options });
      assert.equal(result.status, status, "unexpected HTTP status");
      const body = await result.text();
      transcript.push(body);
      return { result, body };
    }
    const post = (cookie, body, status, headers = {}) => call(shop, "/api/shop", {
      method: "POST", headers: { "Content-Type": "application/json", Origin: shop, "Sec-Fetch-Site": "same-origin", ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body)
    }, status);
    const guest = async () => {
      const { result } = await post("", { action: "guest" }, 201);
      const cookie = result.headers.get("set-cookie").split(";")[0];
      markers.push(cookie.split("=")[1]);
      return cookie;
    };
    const a = await guest(), b = await guest();
    const command = randomUUID(), approval = { action: "approve", basket: [{ sku: "field-notes", quantity: 3 }], command, presentation: "hosted_page" };
    const order = JSON.parse((await post(a, approval, 200)).body).order;
    assert.equal(order.quote.totalMinor, 4838);
    assert.equal(order.receipt, null);
    assert.equal(JSON.parse((await post(a, approval, 200)).body).order.id, order.id);
    await post(b, { action: "refresh", orderId: order.id }, 404);
    // Two guest capabilities in one request are ambiguous, even when one is valid.
    await post(a + "; " + b, { action: "refresh", orderId: order.id }, 404);
    await post(a, { action: "refresh", orderId: order.id, receipt: marker, payment: "paid" }, 400);
    await post(a, { ...approval, basket: [{ sku: "field-notes", quantity: 3, price: 1 }] }, 409);
    await post(a, { action: "checkout", orderId: order.id }, 503);
    await post(a, '{"action":"refresh","orderId":' + JSON.stringify(order.id) + ',"malformed":' + marker, 503);
    const status = JSON.parse((await call(shop, "/api/shop?state=paid&receipt=" + marker, { headers: { Cookie: a } }, 200)).body);
    assert.deepEqual(status.features, []);
    assert.equal(status.access, "unavailable");
    assert.equal(status.orders.length, 1);
    assert.equal(status.orders[0].receipt, null);
    assert.equal(status.orders[0].returnBook.rows.length, 0);
    for (const sku of ["field-notes", "studio-atlas"]) await call(shop, "/api/download/" + sku, { headers: { Cookie: a } }, 404);
    for (const action of ["refunds", "credits/adjust", "credentials/rotate", "sessions/revoke"]) {
      await call(admin, "/api/pay/admin/" + action, { method: "POST", headers: {
        Origin: admin, "Sec-Fetch-Site": "same-origin", "X-RQXP-Admin": "1", "Content-Type": "application/json", "X-RQXP-CSRF": marker
      }, body: JSON.stringify({ reason: marker }) }, 403);
    }
    for (const path of ["/healthz", "/config.json", "/assets/client.js"]) await call(admin, path, {}, 200);
    const db = new DatabaseSync(join(dir, "merchant.sqlite"), { readOnly: true });
    try {
      counters = Object.fromEntries(["orders", "receipts", "delivery", "resolution", "returns"].map(t => [t, db.prepare("SELECT count(*) AS n FROM " + t).get().n]));
      assert.deepEqual(counters, { orders: 1, receipts: 0, delivery: 0, resolution: 0, returns: 0 });
    } finally { db.close(); }
    const sinks = { http: transcript.join("\n"), merchant: readFileSync(join(dir, "merchant.sqlite")) };
    // Negative control corrupts the captured evidence only, never app code or database.
    if (process.env.RQXP045_NEGATIVE === "plaintext") sinks.control = marker;
    assertPrivate(sinks, markers);
    console.log("SLICE4_CROSS_SURFACE_COUNTS", JSON.stringify(counters));
  } finally {
    const cleanup = await Promise.allSettled(processes.map(p => p.stop()));
    try {
      assert(cleanup.every(p => p.status === "fulfilled"), "owned child cleanup failed");
      assertPrivate(Object.fromEntries(processes.map((p, i) => ["application-" + i, p.log()])), markers);
    } finally { rmSync(dir, { recursive: true, force: true }); }
    console.log("SLICE4_CROSS_SURFACE_CLEANUP_OK");
  }
});
