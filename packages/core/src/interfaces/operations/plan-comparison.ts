import { comparePlan, snapshotComparisonRequest, type ComparePlanRequest,
  type PlanComparisonContext, type PlanComparisonResult } from "../../orchestration/plans/compare";

/**
 * Installed server composition only. An operator's request does not provide its
 * scope, permit, database or reader. The installed resolver authenticates the
 * operator and supplies the current scoped comparison context; comparePlan
 * independently rechecks that context and approval at every wait boundary.
 */
export interface InstalledPlanComparison {
  resolveComparison(request: ComparePlanRequest): Promise<PlanComparisonContext | null>;
}

export type InstalledPlanComparisonResult = PlanComparisonResult |
  { readonly status: "denied"; readonly differences: readonly []; readonly reason: "not_authorized" } |
  { readonly status: "unavailable"; readonly differences: readonly []; readonly reason: "installed_authority_unavailable" };

const missing = (): InstalledPlanComparisonResult =>
  ({status:"unavailable",differences:[],reason:"installed_authority_unavailable"});
const denied = (): InstalledPlanComparisonResult =>
  ({status:"denied",differences:[],reason:"not_authorized"});

/**
 * Read only: a match is never approval to create a plan. No default resolver,
 * environment-variable authority, provider dispatch, caller-selected database
 * or fallback reader exists. An absent installed service is unavailable.
 */
export async function compareInstalledPlan(input: unknown,
  installed?: InstalledPlanComparison): Promise<InstalledPlanComparisonResult> {
  let request: ComparePlanRequest;
  try { request = snapshotComparisonRequest(input); }
  catch { return {status:"unavailable",differences:[],reason:"invalid_request"}; }
  if (!installed) return missing();
  try {
    const context = await installed.resolveComparison(request);
    if (!context) return denied();
    const result = await comparePlan(context, request);
    return result.status==="unavailable" && result.reason==="not_authorized" ? denied() : result;
  } catch { return denied(); }
}
