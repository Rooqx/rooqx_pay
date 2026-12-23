import { RooqxError } from "../../foundation/errors";
import type { RepairScope } from "../reconciliation/leases";

/** Installation is host-bound, in addition to the database project and environment. */
export interface SubjectScope extends RepairScope {
  installationId:string;
  customerId:string;
}
export type RightsAction="access"|"correct"|"erase"|"hold"|"release";
/** Trusted verifier output, never constructed from the request body. */
export interface VerifiedRequester extends SubjectScope {
  requesterId:string;
  operatorId:string;
  permissions:readonly RightsAction[];
}
export type RightsVerifier=()=>Promise<VerifiedRequester|null>;
/** Verify exact subject and action before opening storage or revealing existence. */
export async function authorizeRights(verify:RightsVerifier,scope:SubjectScope,action:RightsAction):Promise<VerifiedRequester> {
  const expected={...scope};
  try {
    const actor=await verify();
    if(actor && actor.installationId===expected.installationId && actor.projectId===expected.projectId &&
      actor.environment===expected.environment && ["test","live"].includes(expected.environment) &&
      actor.customerId===expected.customerId && actor.requesterId && actor.operatorId &&
      actor.permissions.includes(action)) return {...actor,permissions:[...actor.permissions]};
  } catch { /* A verifier error is denial, never an alternate authentication path. */ }
  throw new RooqxError("VALIDATION_ERROR");
}

/** Metadata uses internal opaque references; free-text evidence stays in the protected host store. */
export interface RightsRequest {
  id:string;
  jurisdiction:string;
  dueAt:Date;
  reviewerId:string;
  copyRefs:readonly string[];
  recipientRefs:readonly string[];
  exceptionRefs:readonly string[];
}
