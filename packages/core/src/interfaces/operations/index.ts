export * from "./installation";

// Narrow read-only plan comparison for an authenticated, independently installed
// resolver. The CLI does not fabricate one from flags or environment values.
export { compareInstalledPlan } from "./plan-comparison";
export type { InstalledPlanComparison, InstalledPlanComparisonResult } from "./plan-comparison";

// Narrow fixed sweep observation, separate from scheduler health. The host owns
// the independent installed transport, clock and authority; default is unavailable.
export { createInstalledSweepDiagnostics, inspectInstalledSweep } from "./sweep";
export type { InstalledSweepAuthority, InstalledSweepDiagnostics, InstalledSweepResult,
  QualifiedSweepConnection, QualifiedSweepTransport } from "./sweep";

// Local binding is a pending checkpoint, not remote plan creation. Only a
// trusted installed server resolver may invoke the durable preparation path.
export { prepareInstalledPlanBinding, recoverInstalledPlanBinding } from "./plan-binding";
export type { InstalledPlanBinding, InstalledPlanBindingResult } from "./plan-binding";

// Narrow worker-only rotation; no CLI/environment fallback or key retirement.
export { rotateInstalledVault } from "./vault-rotation";
export type { InstalledVaultRotation, ApprovedVaultBatch, VaultRotationJournal, VaultRotationResult, VaultRotationGrant } from "./vault-rotation";
// Server-owned authenticated installed operations and local mTLS client.
export { startInstalledOperationsHost } from "./installed-checkout-public.js";
export type { InstalledHostSources } from "./installed-host";
export { callInstalledOperations } from "./local-transport";
export type { OperationsEndpoint,OperationsClientEndpoint } from "./local-transport";
export type { LegacyIntent as Intent,LegacyPayload as Payload,CheckName,CheckState } from "../../infra/database/operations-protocol";
export type { AuthorityStorePaths,OperatorGrant } from "../../infra/database/operations-authority";
export type { QualifiedPlanApply } from "./installed-plan-apply";
export type { QualifiedPlanReader } from "./installed-plan-resolver";
export { createInstalledCredentialWorker } from "./installed-vault-worker";
export type { InstalledWorkerSource } from "./installed-vault-worker";

export type { InstalledCheckoutProvision } from "./installed-checkout-public.js";
export type { InstalledCheckoutSource } from "./installed-checkout-contract";
export type { CheckoutSocketAccess } from "./local-transport";
