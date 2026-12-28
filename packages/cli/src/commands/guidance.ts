import { readFileSync, readdirSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { safePath, hash, plan, apply, summary } from "./files";
import type { Change } from "./files";
import { exists, fail, version } from "./shared";
import { parseStringObject } from "./string-object";
import type { Result } from "./shared";

const manifestName = "manifest.json";
const stateName = ".rqxp-guidance.json";
type Manifest = { coreVersion: string; files: Record<string, string> };
function assetName(name: string): boolean {
  return name === "SKILL.md" || /^references\/[A-Za-z0-9][A-Za-z0-9_.-]*\.md$/.test(name);
}
function manifest(file: string): Manifest {
  const stat=lstatSync(file);
  if (!stat.isFile() || stat.size > 256_000) return fail("ASSET_INVALID", "Guidance manifest is not a bounded regular file.");
  let value:Record<string,unknown>;
  try {
    const raw=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(readFileSync(file));
    value=parseStringObject(raw,256_000);
  } catch {return fail("ASSET_INVALID","Invalid or ambiguous guidance metadata.");}
  if (Object.keys(value).length !== 2 || typeof value.coreVersion !== "string" || !value.files ||
      typeof value.files !== "object" || Array.isArray(value.files)) return fail("ASSET_INVALID", "Invalid guidance metadata.");
  const files: Record<string, string> = {};
  for (const [name, digest] of Object.entries(value.files)) {
    if (!assetName(name) || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) return fail("ASSET_INVALID", "Invalid guidance inventory.");
    files[name] = digest;
  }
  if (!Object.hasOwn(files, "SKILL.md") || Object.keys(files).length > 100) return fail("ASSET_INVALID", "Invalid guidance inventory.");
  return { coreVersion: value.coreVersion, files };
}
function assets(cliRoot: string) {
  const source = join(cliRoot, "skill");
  const meta = safePath(cliRoot, "skill/" + manifestName);
  if (!exists(meta)) return fail("UNAVAILABLE", "Versioned merchant guidance is not installed (Task 041).");
  const m = manifest(meta);
  if (m.coreVersion !== version) return fail("VERSION_MISMATCH", "Installed guidance does not match the core version.");
  const entries: Record<string, string> = {};
  for (const [name, digest] of Object.entries(m.files)) {
    const path = safePath(source, name);
    if (!exists(path) || lstatSync(path).size > 1_000_000) return fail("ASSET_INVALID", "A declared guidance asset is missing or too large.");
    const bytes = readFileSync(path);
    const text = new TextDecoder("utf-8", {fatal:true}).decode(bytes);
    if (hash(bytes) !== digest || hash(text) !== digest) return fail("ASSET_INVALID", "Guidance integrity check failed.");
    entries[name] = text;
  }
  const refs = join(source, "references");
  if (exists(refs)) {
    // Only declared Markdown references are copied; the base's empty .gitkeep is harmless.
    if (!lstatSync(refs).isDirectory() || lstatSync(refs).isSymbolicLink()) return fail("ASSET_INVALID", "Invalid guidance reference directory.");
    for (const name of readdirSync(refs)) if (name !== ".gitkeep" && !Object.hasOwn(entries, "references/" + name)) return fail("ASSET_INVALID", "Undeclared guidance reference.");
  }
  return {m, entries};
}
export function guidanceCheck(cliRoot: string): "pass" | "fail" | "unavailable" {
  try { assets(cliRoot); return "pass"; } catch (e) {
    return e instanceof Error && "code" in e && e.code === "UNAVAILABLE" ? "unavailable" : "fail";
  }
}
/** Materialize only versioned installed guidance, with an inventory of untouched previous copies. */
export function guidancePlan(root: string, cliRoot: string, mirror: boolean) {
  const {m, entries} = assets(cliRoot);
  const changes: Change[] = [];
  for (const prefix of [".agents/skills/rooqx-pay", ...(mirror ? [".claude/skills/rooqx-pay"] : [])]) {
    const statePath = prefix + "/" + stateName;
    const state = safePath(root, statePath);
    const old = exists(state) ? manifest(state) : undefined;
    // Never delete removed reference files implicitly. Surface the change for manual reconciliation.
    if (old && Object.keys(old.files).some(name => !Object.hasOwn(m.files, name))) return fail("LOCAL_CONFLICT", "Previously installed guidance contains removed references; review them manually.");
    for (const [name, content] of Object.entries(entries)) {
      const previous = old?.files[name];
      changes.push({ path: prefix + "/" + name, content, ...(previous ? {previous} : {}) });
    }
    changes.push({path: statePath, content: JSON.stringify(m, null, 2) + "\n", ...(old ? {previous:hash(readFileSync(state))} : {})});
  }
  return plan(root, changes);
}
export function syncGuidance(root: string, cliRoot: string, preview: boolean, mirror: boolean): Result {
  const planned = guidancePlan(root, cliRoot, mirror);
  if (!preview) apply(root, planned);
  return { message: preview ? "Guidance preview. No files written." : "Guidance synchronized.", data: {preview, changes:summary(planned)} };
}
