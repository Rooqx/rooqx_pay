// Internal operations only; no new public SDK surface.
export { assertPeriodBoundaryChange, type PlanTerms } from "./terms";
export {
  persistPlanRevision,
  readPlanRevision,
  readSubscriberPlan,
  resolveEffectiveCoverage,
  type EffectiveCoverage,
  type PlanRevision,
} from "./plans";
export { bindBillingOccurrence, bindBillingAttempt, type BillingTarget, type VerifiedBillingFact, type BillingOccurrence } from "./billing";
export { reconcileBillingCollection, type CollectionResult } from "./collection";
export { settleBillingAttempt } from "./settle-bill";
export { startTrial, confirmCardFirstTrial, type TrialStart, type TrialDuration } from "./trials";
export { extendTrial, type TrialExtension, type NativeExtensionServices, type NativeExtensionTarget } from "./extend-trial";
export { recoverTrialFirstCollection, type TrialCollectionEvidence } from "./trial-collection";
export {
  RENEWAL_GRACE_MS,
  evaluateSubscriptionLifecycle,
  readSubscriptionLifecycle,
  listSubscriptionLifecycles,
  recordSubscriptionLifecycleState,
  expireSubscriptionAtBoundary,
  type SubscriptionLifecycleFacts,
  type LifecycleStateObservation,
} from "./lifecycle";
export {
  applyRenewalEvidence,
  verifyPaystackRenewalEvidence,
  type RenewalEvidence,
  type PaystackRenewalExpectation,
} from "./renewals";
export {
  cancelSubscription,
  protectCancellationToken,
  useCancellationToken,
  type CancellationMode,
  type CancellationStatus,
  type CancellationRequest,
  type CancellationTarget,
  type VerifiedCancellationOutcome,
  type CancellationServices,
  type CancellationTokenScope,
} from "./cancellations";
export {
  nextSubscriptionCheckpoint,
  claimSubscriptionRecovery,
  releaseSubscriptionRecovery,
  recoverPendingCancellation,
  recoverSubscription,
  recoverDueSubscriptions,
  type SubscriptionLease,
  type SubscriptionLookupOutcome,
  type SubscriptionRecoveryServices,
} from "./recovery";
