import { createRequire } from "node:module";
import { readFileSync, lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

declare const CLI_VERSION: string;
export const version = CLI_VERSION;
export type Code = "OK" | "INVALID_ARGUMENT" | "VERSION_MISMATCH" | "UNAVAILABLE" | "CONFIG_INVALID" | "LOCAL_CONFLICT" | "ASSET_INVALID" | "INTERRUPTED" | "FAILED";
export class CliError extends Error {
  constructor(readonly code: Code, message: string) { super(message); }
}
export function fail(code: Code, message: string): never { throw new CliError(code, message); }
export type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };
export type Result = { message: string; data?: Json; code?: Code };
export const providers = ["stripe", "paystack", "flutterwave"] as const;
export type Provider = typeof providers[number];
export const frameworks = ["node", "next", "hono"] as const;
export type Framework = typeof frameworks[number];

export function readObject(file: string): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error();
  return value as Record<string, unknown>;
}
export function packageRoot(name: string, from: string): string {
  const entry = createRequire(join(from, "package.json")).resolve(name);
  // The documented exports resolve to dist/index; package.json is metadata, not a deep code import.
  const root = dirname(dirname(entry));
  const metadata = readObject(join(root, "package.json"));
  if (metadata.name !== name || metadata.version !== version) fail("VERSION_MISMATCH", "Install an exactly aligned package set before proceeding.");
  return realpathSync(root);
}
/** Check dependency resolution from both the CLI and the target project, never install or upgrade. */
export function aligned(cwd: string, cliRoot: string): void {
  try {
    if (readObject(join(cliRoot, "package.json")).version !== version) fail("VERSION_MISMATCH", "CLI artifact and metadata versions differ.");
    if (!exists(join(cwd, "node_modules/@rooqx-pay/core"))) fail("VERSION_MISMATCH", "Install matching core directly in the target project.");
    packageRoot("@rooqx-pay/core", cliRoot);
    packageRoot("@rooqx-pay/core", cwd);
    const optional = (name: string) => {
      if (exists(join(cwd, "node_modules", name))) packageRoot(name, cwd);
    };
    optional("@rooqx-pay/cli"); optional("rqxp");
  } catch (e) {
    if (e instanceof CliError) throw e;
    fail("VERSION_MISMATCH", "The matching core package must be installed in the project and CLI dependency tree.");
  }
}
/** Check the installed public operations export from both package consumers before any database I/O. */
export function alignedOperations(cwd:string,cliRoot:string):void {
  try {
    for(const from of [cwd,cliRoot]){
      const root=packageRoot("@rooqx-pay/core",from);
      const entry=realpathSync(createRequire(join(from,"package.json")).resolve("@rooqx-pay/core/operations"));
      if(entry!==join(root,"dist/operations.cjs"))return fail("VERSION_MISMATCH","Install the matching core operations package.");
      // require.resolve only proves the CJS branch. The actual async CLI import
      // uses ESM, so partial/misdirected exports must fail before launching I/O.
      const metadata=readObject(join(root,"package.json"));
      const map=metadata.exports as Record<string,unknown>|undefined;
      const operation=map?.["./operations"] as Record<string,unknown>|undefined;
      for(const [condition,artifact,declaration] of [["import","operations.js","operations.d.ts"],["require","operations.cjs","operations.d.cts"]] as const){
        const branch=operation?.[condition] as Record<string,unknown>|undefined;
        if(branch?.default!=="./dist/"+artifact||branch?.types!=="./dist/"+declaration)
          return fail("VERSION_MISMATCH","Install the matching core operations package.");
        for(const filename of [artifact,declaration]){
          const file=join(root,"dist",filename);
          if(!lstatSync(file).isFile()||realpathSync(file)!==file)return fail("VERSION_MISMATCH","Install the matching core operations package.");
        }
      }
    }
  } catch {return fail("VERSION_MISMATCH","Install the matching core operations package.");}
}
export function exists(file: string): boolean {
  try { lstatSync(file); return true; } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}
export function rootDir(cwd: string): string {
  const root = resolve(cwd);
  if (realpathSync(root) !== root || !lstatSync(root).isDirectory()) fail("LOCAL_CONFLICT", "Use a real project directory without symbolic links.");
  return root;
}
