import { serve } from "@hono/node-server";
import { Hono } from "hono";
import type { Environment } from "@rooqx-pay/core/types";

const app = new Hono();
// Wiring points for createPay() and standaloneAdminUI() remain deferred until their slices.
const environment: Environment = "test";
app.get("/healthz", (c) => c.json({ status: "scaffold", environment }));
app.all("*", (c) => c.json({ error: "Payment and admin endpoints are unavailable in Slice 0." }, 503));
const port = Number(process.env.PORT ?? 3001);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");
serve({ fetch: app.fetch, port, hostname: "0.0.0.0" });
