import { rotationRequest,rotateVaultBatch,type InstalledVaultRotation,type VaultRotationResult,type VaultRotationRequest } from "../../infra/vault/rotation-batch";
export type { InstalledVaultRotation,ApprovedVaultBatch,VaultRotationJournal,VaultRotationResult,VaultRotationGrant } from "../../infra/vault/rotation-batch";
/** A CLI request cannot supply worker authority, keys, inventory or a fence. */
export async function rotateInstalledVault(input:unknown,installed?:InstalledVaultRotation):Promise<VaultRotationResult>{
  let request:VaultRotationRequest;
  try{request=rotationRequest(input);}catch{return {status:"unavailable",reason:"invalid_request"};}
  if(!installed)return {status:"unavailable",reason:"installed_worker_unavailable"};
  return rotateVaultBatch(request,installed);
}
