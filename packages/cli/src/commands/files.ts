import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, mkdirSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { exists, fail } from "./shared";

export const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
/** Reject links (including dangling links) and non-regular destinations at every component. */
export function safePath(root: string, relative: string): string {
  if (!relative || relative.split("/").some(part => !part || part === "." || part === ".." || !/^[A-Za-z0-9_.\[\]-]+$/.test(part))) {
    fail("LOCAL_CONFLICT", "Unsafe project path.");
  }
  const parts = relative.split("/");
  let current = root;
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    if (!exists(current)) continue;
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory())) {
      fail("LOCAL_CONFLICT", "A destination or parent is not a regular project path.");
    }
  }
  return current;
}
export type Change = { path: string; content: string; previous?: string };
export type Planned = Change & { action: "create" | "unchanged" | "update" };
/** Preflight the entire batch; only hashes from previously installed assets may authorize updates. */
export function plan(root: string, changes: readonly Change[]): Planned[] {
  return changes.map(change => {
    const path = safePath(root, change.path);
    if (!exists(path)) return { ...change, action: "create" };
    const current = hash(readFileSync(path));
    if (current === hash(change.content)) return { ...change, action: "unchanged" };
    if (change.previous === current) return { ...change, action: "update" };
    return fail("LOCAL_CONFLICT", "Existing local files differ; preserve or move them before retrying.");
  });
}
/** Recheck each write; never replace an unrecognized file and never write through a symlink. */
export function apply(root: string, planned: readonly Planned[]): void {
  for (const change of planned) {
    if (change.action === "unchanged") continue;
    const path = safePath(root, change.path);
    mkdirSync(dirname(path), { recursive: true });
    safePath(root, change.path);
    if (change.action === "create") {
      writeFileSync(path, change.content, { flag: "wx", mode: 0o644 });
    } else {
      if (!exists(path) || hash(readFileSync(path)) !== change.previous) fail("LOCAL_CONFLICT", "A local file changed during sync.");
      const tmp = path + "." + randomUUID() + ".tmp";
      try {
        writeFileSync(tmp, change.content, { flag: "wx", mode: 0o644 });
        safePath(root, change.path);
        if (hash(readFileSync(path)) !== change.previous) fail("LOCAL_CONFLICT", "A local file changed during sync.");
        renameSync(tmp, path);
      } finally { if (exists(tmp)) unlinkSync(tmp); }
    }
  }
}
export const summary = (changes: readonly Planned[]) => changes.map(({path, action}) => ({path, action}));
