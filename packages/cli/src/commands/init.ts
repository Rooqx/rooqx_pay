import { join } from "node:path";
import { exists, fail, readObject, frameworks, providers, version } from "./shared";
import type { Framework, Provider, Result } from "./shared";
import { plan, apply, summary } from "./files";
import { guidanceCheck, guidancePlan } from "./guidance";
import { assertNextRouteOwnership } from "./next-routes";

function detect(root: string, requested: Framework | undefined): {framework: Framework; prefix:string} {
  const pkg = readObject(join(root, "package.json"));
  const dependencies = {...(typeof pkg.dependencies === "object" ? pkg.dependencies : {}), ...(typeof pkg.devDependencies === "object" ? pkg.devDependencies : {})};
  const known = [ ...(Object.hasOwn(dependencies, "next") ? ["next" as const] : []), ...(Object.hasOwn(dependencies, "hono") ? ["hono" as const] : [])];
  if (!requested && known.length !== 1) return fail("INVALID_ARGUMENT", "Choose --framework node, next or hono explicitly.");
  const framework = requested ?? known[0]!;
  if (!frameworks.includes(framework)) return fail("INVALID_ARGUMENT", "Unsupported framework.");
  if (framework !== "node" && !known.includes(framework)) return fail("INVALID_ARGUMENT", "Install the chosen framework in the target project first.");
  const app = exists(join(root, "app")), srcApp = exists(join(root, "src/app"));
  if (framework === "next" && app === srcApp) return fail("INVALID_ARGUMENT", "Next must have exactly one App Router directory: app or src/app.");
  return {framework, prefix: framework === "next" && srcApp ? "src/" : ""};
}
const server = (provider: Provider) => `// Server only. Generated for @rooqx-pay/core ${version}.
import { createPay, type Pay, type PayConfig, type RecoveryBinding } from "@rooqx-pay/core";
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error("Missing server installation configuration.");
  return value;
}
// Host must replace the deny-by-default callback with authenticated persisted intent checks.
// Provider account fields identify an already verified registration; they do not qualify credentials.
export function buildPay(authorize: PayConfig["authorize"], recovery?: RecoveryBinding): Pay {
  const environment = required("RQXP_ENVIRONMENT");
  if (environment !== "test") throw new Error("Generated example supports test mode only.");
  const config: PayConfig = {
    environment, deployment: "local", database: required("DATABASE_URL"),
    schema: process.env.RQXP_SCHEMA || "rooqx_pay",
    projectId: required("RQXP_PROJECT_ID"),
    privacy: { installationId: required("RQXP_INSTALLATION_ID"), readinessNonce: required("RQXP_READINESS_NONCE") },
    appOrigin: required("RQXP_APP_ORIGIN"), allowedDestinations: ["/receipt", "/cart"],
    providers: [{ provider: "${provider}", accountId: required("RQXP_PROVIDER_ACCOUNT_ID"), merchantRef: required("RQXP_PROVIDER_MERCHANT_REF") }],
    routing: { fallback: "${provider}" }, authorize,
    admin: { mode: "disabled" },
    ...(recovery ? { recovery, cron: {enabled:true}, vercelCron: {enabled:true} } : {})
  };
  return createPay(config);
}
let pay: Pay | undefined;
export function getPay(): Pay {
  // No authenticated host binding is generated or assumed. All business calls deny.
  return pay ??= buildPay(() => null);
}
`;
const environment = (provider: Provider) => `# Placeholders only. Put actual material in private server configuration, never client variables.
RQXP_ENVIRONMENT=test
RQXP_SCHEMA=rooqx_pay
RQXP_APP_ORIGIN=http://127.0.0.1:3000
# DATABASE_URL=
# For the separate migration operator only (never configure an owner login in the running host):
# RQXP_INSTALLATION_TARGET=
# RQXP_MIGRATION_DATABASE_URL=
# Separately provisioned operator CLI only, never a source of server authority:
# RQXP_OPERATIONS_SOCKET=
# RQXP_OPERATIONS_CA_FILE=
# RQXP_OPERATIONS_CERT_FILE=
# RQXP_OPERATIONS_KEY_FILE=
# RQXP_OPERATIONS_SERVER_PIN=
# RQXP_PROJECT_ID=
# RQXP_INSTALLATION_ID=
# RQXP_READINESS_NONCE=
# RQXP_PROVIDER_ACCOUNT_ID=
# RQXP_PROVIDER_MERCHANT_REF=
# Selected provider: ${provider === "flutterwave" ? "Flutterwave v3" : provider}
# ${provider.toUpperCase()}_SECRET_KEY=
# ${provider.toUpperCase()}_WEBHOOK_SECRET=
# Do not set unbound provider keys in this SDK. A qualified installation adapter is required.
# ENCRYPTION_KEYS=
# ENCRYPTION_KEY= (version 1 shorthand; never combine formats)
# RQXP_CRON_SECRET=
# CRON_SECRET=
# ROOQX_ADMIN_SECRET=
`;
export function init(root: string, cliRoot: string, opts: { framework?: Framework; provider: Provider; preview: boolean }): Result {
  if (!providers.includes(opts.provider)) return fail("INVALID_ARGUMENT", "Choose a supported provider.");
  const {framework,prefix}=detect(root,opts.framework);
  const changes = [
    {path:prefix+"rqxp.server.ts",content:server(opts.provider)},
    {path:".env.rqxp.example",content:environment(opts.provider)},
    {path:prefix+"rqxp.scheduler.ts",content:`// Mount exact scheduled GET separately. Disabled until a trusted installed RecoveryBinding is supplied.
import type { Pay } from "@rooqx-pay/core";
export const schedulerExample = (pay: Pay) => pay.scheduledHandler();
// POST /api/pay/cron/reconcile uses RQXP_CRON_SECRET.
// GET /api/pay/scheduled/reconcile uses CRON_SECRET. Never reuse either secret.
`}
  ];
  if (framework === "next") {
    changes.push({path:prefix+"app/api/pay/[...rqxp]/route.ts",content:`import { getPay } from "../../../../rqxp.server";
export const runtime = "nodejs";
export const GET = (request: Request) => getPay().nextHandler().GET(request);
export const POST = (request: Request) => getPay().nextHandler().POST(request);
export const PATCH = (request: Request) => getPay().nextHandler().PATCH(request);
export const DELETE = (request: Request) => getPay().nextHandler().DELETE(request);
`});
    changes.push({path:prefix+"app/api/pay/scheduled/reconcile/route.ts",content:`import { getPay } from "../../../../../rqxp.server";
export const runtime = "nodejs";
export const GET = (request: Request) => getPay().scheduledHandler()(request);
`});
  } else if (framework === "hono") {
    changes.push({path:"rqxp.hono.ts",content:`import { Hono } from "hono";
import type { Pay } from "@rooqx-pay/core";
export function mountPay(app: Hono, pay: Pay): void {
  // Mount before any body parsing middleware; no implicit provider or admin access.
  app.get("/api/pay/scheduled/reconcile", c => pay.scheduledHandler()(c.req.raw));
  app.route("/api/pay", pay.honoHandler(new Hono()));
}
`});
  } else {
    changes.push({path:"rqxp.node.ts",content:`import type { IncomingMessage, ServerResponse } from "node:http";
import type { Pay } from "@rooqx-pay/core";
// Invoke before body parsing; host retains auth, socket and shutdown ownership.
export async function mountPay(pay: Pay, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.url === "/api/pay/scheduled/reconcile" && req.method === "GET") {
    // Do not turn duplicated input headers into an authenticated header.
    const count = req.rawHeaders.filter((v,i) => i % 2 === 0 && v.toLowerCase() === "authorization").length;
    const headers = new Headers();
    if (count === 1 && req.headers.authorization) headers.set("authorization", req.headers.authorization);
    const response = await pay.scheduledHandler()(new Request("http://127.0.0.1/api/pay/scheduled/reconcile", {headers}));
    res.statusCode = response.status;
    response.headers.forEach((value,name) => res.setHeader(name,value));
    res.end(Buffer.from(await response.arrayBuffer())); return;
  }
  if (!req.url?.startsWith("/api/pay/")) { res.statusCode=404; res.end(); return; }
  pay.nodeHandler()(req,res);
}
`});
  }
  if (framework === "next") assertNextRouteOwnership(root,prefix+"app",changes.filter(change=>change.path.startsWith(prefix+"app/")).map(change=>change.path));
  const guidance = guidanceCheck(cliRoot);
  if (guidance === "fail") return fail("ASSET_INVALID", "Installed guidance is invalid or incompatible. No files written.");
  const planned = [...plan(root, changes), ...(guidance === "pass" ? guidancePlan(root, cliRoot, false) : [])];
  if (!opts.preview) apply(root, planned);
  return {message:opts.preview?"Scaffold preview. No files written.":"Safe server scaffold created. No migration or provider call.",
    data:{framework,provider:opts.provider,preview:opts.preview,changes:summary(planned),guidance,installation:"unqualified",migration:"not_run"}};
}
