import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { exists, fail } from "./shared";
import { safePath } from "./files";

const namespace = ["api", "pay"];
const catchAll = (segment: string) => /^\[\[?\.\.\.[^\]]+\]\]?$/.test(segment);
const dynamic = (segment: string) => /^\[[^\]]+\]$/.test(segment);

/** A dynamic or catch-all segment may own a URL even when its directory name differs. */
function couldReachNamespace(parts: readonly string[]): boolean {
  for (let i = 0; i < Math.min(parts.length, namespace.length); i++) {
    const segment = parts[i]!;
    if (catchAll(segment)) return true;
    if (segment !== namespace[i] && !dynamic(segment)) return false;
  }
  return true;
}

function overlaps(parts: readonly string[]): boolean {
  return couldReachNamespace(parts) && (parts.length >= namespace.length || parts.some(catchAll));
}

function conflict(): never {
  return fail("LOCAL_CONFLICT", "Existing Next.js routes may overlap /api/pay. Resolve route ownership before init. No files written.");
}

/**
 * Reserve the payment namespace before planning any writes. Next treats route
 * groups and parallel segments as invisible and gives more-specific routes
 * precedence over a catch-all. Do not silently shadow an existing handler or
 * let it bypass the generated one, even if its file extension or slug differs.
 * The only exceptions are our exact generated paths, whose bytes are checked
 * by the normal file planner.
 */
export function assertNextRouteOwnership(root: string, appRoot: string, ownPaths: readonly string[]): void {
  const owned = new Set(ownPaths);
  function scanApp(dir: string, relative: string, url: readonly string[]): void {
    for (const entry of readdirSync(dir,{withFileTypes:true})) {
      const name = entry.name;
      const target = relative + "/" + name;
      // Such files include the default JS/TS variants and conservative custom-extension candidates.
      if (/^(route|page)\..+$/.test(name) && overlaps(url) && !owned.has(target)) conflict();
      if (name.startsWith("_") || name.startsWith(".")) continue;
      // Intercepted routes are not qualified by the scaffold; do not resolve an ambiguous
      // interception in the candidate namespace by guessing how the host configured it.
      if (/^\(\.{1,3}\)/.test(name) && couldReachNamespace(url) && (entry.isDirectory() || entry.isSymbolicLink())) conflict();
      const invisible = (name.startsWith("(") && name.endsWith(")")) || name.startsWith("@");
      const next = invisible ? url : [...url,name];
      if (!couldReachNamespace(next)) continue;
      if (entry.isSymbolicLink()) conflict();
      if (entry.isDirectory()) scanApp(join(dir,name),target,next);
    }
  }
  const app = safePath(root,appRoot+"/.rqxp-route-probe");
  scanApp(dirname(app),appRoot,[]);

  // Existing Pages Router endpoints also have precedence/ownership implications in mixed Next apps.
  function scanPages(dir: string, url: readonly string[]): void {
    for (const entry of readdirSync(dir,{withFileTypes:true})) {
      if (entry.name.startsWith(".")) continue;
      const name = entry.name;
      // Strip extension(s), including a custom page extension; retain dots inside catch-all slugs.
      const stem = name.replace(/\.(?:[A-Za-z0-9_-]+\.)*[A-Za-z0-9_-]+$/,"");
      const pageUrl = stem === "index" ? url : [...url,stem];
      const next = [...url,name];
      if (entry.isSymbolicLink()) {
        if (couldReachNamespace(next) || stem !== name && overlaps(pageUrl)) conflict();
      } else if (entry.isDirectory()) {
        if (couldReachNamespace(next)) scanPages(join(dir,name),next);
      } else if (stem !== name && overlaps(pageUrl)) conflict();
    }
  }
  for (const pages of ["pages","src/pages"]) {
    if (!exists(join(root,pages))) continue;
    const path = safePath(root,pages+"/.rqxp-route-probe");
    scanPages(dirname(path),[]);
  }
}
