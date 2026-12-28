import type { DoctorInstallationResult } from "@rooqx-pay/core/operations";
import { guidanceCheck } from "./guidance";
import type { Result } from "./shared";
type Status = "pass" | "fail" | "unavailable" | "denied";
type Check = {check:string;status:Status;detail:string};
const cronSecretValid = (value: string) => Boolean(value && !/[\s\x00-\x1f\x7f]/.test(value) && value.length <= 512 && Buffer.byteLength(value) >= 32 && new Set(value).size >= 8);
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
/** Match the public standalone constructor's canonical encoding and decoded-byte rules.
 * This is syntax only; it does not prove random generation or installation authentication.
 */
function standaloneBytes(value: string): Buffer | undefined {
  if (!cronSecretValid(value)) return undefined;
  const encoding = /^(?:[a-f0-9]{2}){32,128}$/i.test(value)?"hex":
    /^[A-Za-z0-9_-]{43,171}$/.test(value)?"base64url":
    /^[A-Za-z0-9+/]{43,172}={0,2}$/.test(value)?"base64":undefined;
  if (!encoding) return undefined;
  const bytes = Buffer.from(value,encoding);
  if (bytes.length < 32 || bytes.length > 128 || new Set(bytes).size < 16 ||
      (encoding !== "hex" && bytes.toString(encoding) !== value)) {
    bytes.fill(0);
    return undefined;
  }
  return bytes;
}

function matchesKey(value: string, bytes: Buffer): boolean {
  const raw = Buffer.from(value,"utf8");
  try {
    return raw.equals(bytes) || value === bytes.toString("base64") ||
      value === bytes.toString("base64url") || value.toLowerCase() === bytes.toString("hex");
  } finally { raw.fill(0); }
}

/** Check visible independent configuration only. Hidden host keys cannot be verified here. */
function operatorSecretConfiguration(env: NodeJS.ProcessEnv): Status {
  const cron = [env.RQXP_CRON_SECRET,env.CRON_SECRET].filter((s):s is string=>s!==undefined);
  const admin = env.ROOQX_ADMIN_SECRET;
  if (cron.length === 0 && admin === undefined) return "unavailable";
  if (!cron.every(cronSecretValid) || new Set(cron).size !== cron.length) return "fail";
  const bytes = admin === undefined?undefined:standaloneBytes(admin);
  if (admin !== undefined && !bytes) return "fail";
  try {
    if (bytes && cron.some(value=>value===admin || matchesKey(value,bytes))) return "fail";
    // Do not confuse differently encoded copies of the same admin/vault key with independent material.
    // Invalid keyrings are reported by their own check rather than decoded here.
    if (keyring(env)==="pass") {
      const keys = env.ENCRYPTION_KEY !== undefined?[env.ENCRYPTION_KEY]:env.ENCRYPTION_KEYS!.split(",").map(entry=>entry.split(":")[1]!);
      for (const key of keys) {
        const vault = Buffer.from(key,"base64");
        try {
          if (bytes?.equals(vault) || cron.some(value=>matchesKey(value,vault))) return "fail";
        } finally { vault.fill(0); }
      }
    }
    return "pass";
  } finally { bytes?.fill(0); }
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
export function doctor(cliRoot: string, env = process.env, observed?:DoctorInstallationResult, installed=false): Result {
  const checks: Check[] = [];
  const add = (check:string,status:Status,detail:string) => checks.push({check,status,detail});
  const [major,minor] = process.versions.node.split(".").map(Number);
  add("runtime",major! > 22 || major === 22 && minor! >= 14 ? "pass":"fail","Node package engine; full host matrix is pending Task 043.");
  add("database_configuration",urlShape(env.DATABASE_URL),"URL syntax and explicit remote verify-full posture only.");
  const schema = env.RQXP_SCHEMA ?? "rooqx_pay";
  add("schema_configuration",/^[a-z][a-z0-9_]{0,62}$/.test(schema) && !["public","information_schema"].includes(schema) && !schema.startsWith("pg_")?"pass":"fail","Schema identifier syntax only.");
  if (installed) {
    const checks=observed?.checks;
    const byName=(name:string)=>checks?.find(c=>c.check===name);
    for (const name of ["connectivity","runtime_identity","schema_owner","runtime_permissions","migration_history"] as const) {
      const result=byName(name);
      add(name,result?.status??"unavailable",result?.reason??"Explicit target and runtime credential required.");
    }
    add("schema",byName("schema_owner")?.status??"unavailable","Schema ownership only; see migration_history separately.");
    add("privileges",byName("runtime_permissions")?.status??"unavailable","Bounded role, schema and protected history checks only.");
  } else {
    add("connectivity","unavailable","Use doctor --installed for explicit read-only database checks.");
    add("schema","unavailable","Installed schema and checksum authority not inspected offline.");
    add("privileges","unavailable","Actual restricted role and grants not verified.");
  }
  const mode = env.RQXP_ENVIRONMENT;
  const declaredMode = mode===undefined?"unavailable":mode==="test"||mode==="live"?"pass":"fail";
  if (installed) {
    add("mode_configuration",declaredMode,"Declared environment syntax only.");
    add("mode",declaredMode==="fail"?"fail":"unavailable","Installed mode requires independent account and environment authority.");
    add("diagnostics_authority","unavailable","No installed scoped diagnostics authority; the database catalog checks do not authorize account, scheduler or recovery reads.");
  } else add("mode",declaredMode,"Declared environment only, not proof of account scope.");
  add("account","unavailable","Verified installed account and readiness require public probe.");
  const providerKeys = ["STRIPE","PAYSTACK","FLUTTERWAVE"].flatMap(p=>[p+"_SECRET_KEY",p+"_WEBHOOK_SECRET",p+"_SECRET_KEY_PREVIOUS",p+"_WEBHOOK_SECRET_PREVIOUS"]);
  const configured = providerKeys.some(k=>env[k]!==undefined);
  add("provider_configuration",configured?"fail":"unavailable","Unbound provider environment keys are not accepted by the public SDK.");
  add("signing","unavailable","No installed signing-version eligibility evidence.");
  add("plan_drift","unavailable","Immutable revision and remote verification authority not exported.");
  add("admin_posture","unavailable","Generated scaffold disables admin; installed host policy cannot be inferred.");
  add("operator_secret_configuration",operatorSecretConfiguration(env),"Cron text and standalone decoded-key formats; visible operator/vault independence only. No authentication attempted.");
  add("scheduler_authentication","unavailable","Installed trusted recovery binding and authenticated routes not verified.");
  const sweep=installed?observed?.sweep:undefined;
  if(sweep?.status==="denied")add("last_successful_run","denied","Scoped sweep observation denied.");
  else add("last_successful_run",sweep?.status??"unavailable",sweep?.reason??"No independently installed scoped sweep authority, qualified clock, restore lineage and transport. No scheduler health inference.");
  const localKeyring=keyring(env);
  if(installed){
    add("keyring_configuration",localKeyring,"Syntax, canonical 32-byte material and distinct versions/keys only.");
    add("keyring",localKeyring==="fail"?"fail":"unavailable","Installed eligibility, independent key versions and restore authority are not verified by syntax.");
  }else add("keyring",localKeyring,"Syntax, canonical 32-byte material and distinct versions/keys only.");
  add("guidance",guidanceCheck(cliRoot),"Installed asset version and integrity.");
  const status = checks.some(c=>c.status==="fail")?"CONFIG_INVALID":checks.some(c=>c.status==="denied")?"FAILED":checks.some(c=>c.status==="unavailable")?"UNAVAILABLE":"OK";
  return {message:status==="OK"?"Checks passed.":"Some checks failed or could not be verified.",code:status,data:{checks}};
}
