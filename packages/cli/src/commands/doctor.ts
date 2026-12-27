import { guidanceCheck } from "./guidance";
import type { Result } from "./shared";
type Status = "pass" | "fail" | "unavailable";
type Check = {check:string;status:Status;detail:string};
const envValid = (value: string | undefined) => Boolean(value && !/[\x00-\x20\x7f]/.test(value) && value.length <= 512 && Buffer.byteLength(value) >= 32 && new Set(value).size >= 8);
const canonical32 = (value: string) => {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) return false;
  const key = Buffer.from(value,"base64");
  try { return key.length === 32 && key.toString("base64") === value && key.some(b => b !== 0); }
  finally { key.fill(0); }
};
/** Validate the documented keyring syntax only; this does not prove actual ciphertext decryptability. */
export function keyring(env: NodeJS.ProcessEnv): Status {
  const single = env.ENCRYPTION_KEY, list = env.ENCRYPTION_KEYS;
  if (env.ENCRYPTION_KEY_PREVIOUS !== undefined || (single !== undefined && list !== undefined)) return "fail";
  if (single !== undefined) return canonical32(single) ? "pass" : "fail";
  if (list === undefined) return "unavailable";
  if (!list || list.length > 8192) return "fail";
  const entries = list.split(",");
  if (entries.length > 64) return "fail";
  const versions = new Set<number>(), keys = new Set<string>();
  for (const entry of entries) {
    const match = /^([1-9][0-9]*):([A-Za-z0-9+/]{43}=)$/.exec(entry);
    if (!match || !canonical32(match[2]!)) return "fail";
    const v = Number(match[1]);
    if (!Number.isSafeInteger(v) || v > 2147483647 || versions.has(v) || keys.has(match[2]!)) return "fail";
    versions.add(v); keys.add(match[2]!);
  }
  return "pass";
}
function urlShape(value: string | undefined): Status {
  if (!value) return "unavailable";
  try {
    const u = new URL(value);
    // Syntactic posture only. F26's actual driver/TLS checks remain core authority.
    if (!["postgres:","postgresql:"].includes(u.protocol) || !u.hostname || !u.pathname || u.hash) return "fail";
    const loopback = ["localhost","127.0.0.1","[::1]"].includes(u.hostname);
    return loopback || u.searchParams.getAll("sslmode").length === 1 && u.searchParams.get("sslmode") === "verify-full" ? "pass" : "fail";
  } catch { return "fail"; }
}
export function doctor(cliRoot: string, env = process.env): Result {
  const checks: Check[] = [];
  const add = (check:string,status:Status,detail:string) => checks.push({check,status,detail});
  const [major,minor] = process.versions.node.split(".").map(Number);
  add("runtime",major! > 22 || major === 22 && minor! >= 14 ? "pass":"fail","Node package engine; full host matrix is pending Task 043.");
  add("database_configuration",urlShape(env.DATABASE_URL),"URL syntax and explicit remote verify-full posture only.");
  const schema = env.RQXP_SCHEMA ?? "rooqx_pay";
  add("schema_configuration",/^[a-z][a-z0-9_]{0,62}$/.test(schema) && !["public","information_schema"].includes(schema) && !schema.startsWith("pg_")?"pass":"fail","Schema identifier syntax only.");
  add("connectivity","unavailable","No exported read-only installation probe.");
  add("schema","unavailable","Installed migration history and checksum authority not exported.");
  add("privileges","unavailable","Actual restricted role and grants not verified.");
  const mode = env.RQXP_ENVIRONMENT;
  add("mode",mode===undefined?"unavailable":mode==="test"||mode==="live"?"pass":"fail","Declared environment only, not proof of account scope.");
  add("account","unavailable","Verified installed account and readiness require public probe.");
  const providerKeys = ["STRIPE","PAYSTACK","FLUTTERWAVE"].flatMap(p=>[p+"_SECRET_KEY",p+"_WEBHOOK_SECRET",p+"_SECRET_KEY_PREVIOUS",p+"_WEBHOOK_SECRET_PREVIOUS"]);
  const configured = providerKeys.some(k=>env[k]!==undefined);
  add("provider_configuration",configured?"fail":"unavailable","Unbound provider environment keys are not accepted by the public SDK.");
  add("signing","unavailable","No installed signing-version eligibility evidence.");
  add("plan_drift","unavailable","Immutable revision and remote verification authority not exported.");
  add("admin_posture","unavailable","Generated scaffold disables admin; installed host policy cannot be inferred.");
  const operatorSecrets = [env.RQXP_CRON_SECRET,env.CRON_SECRET,env.ROOQX_ADMIN_SECRET].filter((s):s is string=>s!==undefined);
  add("operator_secret_configuration",operatorSecrets.length===0?"unavailable":operatorSecrets.every(envValid)&&new Set(operatorSecrets).size===operatorSecrets.length?"pass":"fail","Format and distinct values only; no authentication attempted.");
  add("scheduler_authentication","unavailable","Installed trusted recovery binding and authenticated routes not verified.");
  add("last_successful_run","unavailable","No exported scoped health probe for CLI.");
  add("keyring",keyring(env),"Syntax, canonical 32-byte material and distinct versions/keys only.");
  add("guidance",guidanceCheck(cliRoot),"Installed asset version and integrity.");
  const status = checks.some(c=>c.status==="fail")?"CONFIG_INVALID":checks.some(c=>c.status==="unavailable")?"UNAVAILABLE":"OK";
  return {message:status==="OK"?"Checks passed.":"Some checks failed or could not be verified.",code:status,data:{checks}};
}
