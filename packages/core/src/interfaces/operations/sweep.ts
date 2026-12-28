import { createSweepReadSurface, type QualifiedSweepTransport } from "../../infra/database/sweep-read";
import { SweepDiagnostics, type InstalledSweepAuthority, type SweepDiagnosticResult } from "../../orchestration/reconciliation/installed-sweep";

export type { InstalledSweepAuthority, SweepDiagnosticResult } from "../../orchestration/reconciliation/installed-sweep";
export type { QualifiedSweepTransport, QualifiedSweepConnection } from "../../infra/database/sweep-read";

export interface InstalledSweepDiagnostics { readonly inspect:()=>Promise<SweepDiagnosticResult> }
export type InstalledSweepResult = SweepDiagnosticResult |
  { readonly check:"last_successful_run"; readonly status:"unavailable"; readonly reason:"installed_authority_unavailable" };

const registered=new WeakSet<object>();

/**
 * Server-side composition only, with the installation owner's independently
 * qualified authority, clock, restore lineage and actual transport. Never
 * construct these dependencies from a CLI flag, caller DTO or the same rows.
 * No real installation authority service is bundled or implicitly selected.
 */
export function createInstalledSweepDiagnostics(authority:InstalledSweepAuthority,
  transport:QualifiedSweepTransport):InstalledSweepDiagnostics{
  const service=new SweepDiagnostics(authority,createSweepReadSurface(transport));
  const installed=Object.freeze({inspect:()=>service.inspect()});
  registered.add(installed);
  return installed;
}

/** A missing installed composition is unavailable; a forged object is denied. */
export async function inspectInstalledSweep(installed?:InstalledSweepDiagnostics):Promise<InstalledSweepResult>{
  if(installed===undefined)return {check:"last_successful_run",status:"unavailable",reason:"installed_authority_unavailable"};
  if(typeof installed!=="object"||installed===null||!registered.has(installed))return {status:"denied"};
  return installed.inspect();
}
