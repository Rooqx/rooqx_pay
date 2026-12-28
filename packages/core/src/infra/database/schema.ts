import type { ColumnType, Generated } from "kysely";

/** JSON reads use pg's JSON parser. Writes must be JSON.stringify output, including arrays. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type Json = ColumnType<JsonValue, string, string>;
/** int8 reads stay exact strings. Encode bigint writes with encodePgInt8; never use a JS number. */
type Int8 = ColumnType<string, string, string>;
type Timestamp = ColumnType<Date, Date, Date>;
type DefaultTimestamp = ColumnType<Date, Date | undefined, Date>;

/** Internal row contract for projects; database constraints remain authoritative. */
export interface ProjectsTable {
  id: string;
  slug: "default";
}

/** Internal row contract for merchant_provider_accounts; database constraints remain authoritative. */
export interface MerchantProviderAccountsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  provider: "stripe" | "paystack" | "flutterwave";
  merchant_ref: string;
  verified_at: Timestamp | null;
  disabled_at: Timestamp | null;
}

/** Internal row contract for credential_versions; database constraints remain authoritative. */
export interface CredentialVersionsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  account_id: string;
  purpose: string;
  version: number;
  source: "environment" | "vault";
  activated_at: Timestamp | null;
  valid_until: Timestamp | null;
  revoked_at: Timestamp | null;
}

/** Internal row contract for encrypted_secrets; database constraints remain authoritative. */
export interface EncryptedSecretsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  account_id: string;
  purpose: string;
  secret_ref: string;
  version: number;
  key_version: number;
  nonce: Buffer;
  ciphertext: Buffer;
  tag: Buffer;
  hint: string | null;
  state: "staged" | "current" | "retiring" | "revoked";
  valid_until: Timestamp | null;
  revoked_at: Timestamp | null;
}

/** Internal row contract for customers; database constraints remain authoritative. */
export interface CustomersTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  external_id: string;
  contact_ciphertext: Buffer | null;
  scrubbed_at: Timestamp | null;
}

/** Internal row contract for customer_provider_links; database constraints remain authoritative. */
export interface CustomerProviderLinksTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  customer_id: string;
  account_id: string;
  remote_id: string;
}

/** Internal row contract for provider_plans; database constraints remain authoritative. */
export interface ProviderPlansTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  account_id: string;
  amount_minor: Int8;
  currency: string;
  plan_key: string;
  revision: number;
  billing_interval: string;
  features: Json;
  provider_plan_id: string;
  terms_hash: string;
}

/** Immutable local approved material. Generated scope columns are not caller-writable. */
export interface PlanPreparationsTable {
  id: string;
  command_id: string;
  project_id: string;
  environment: "test" | "live";
  account_id: string;
  command_owner_scope: ColumnType<string, never, never>;
  operation_kind: ColumnType<string, never, never>;
  installation_id: string;
  provider: "stripe" | "paystack" | "flutterwave";
  plan_key: string;
  revision: number;
  predecessor_id: string | null;
  predecessor_revision: number | null;
  amount_minor: Int8;
  currency: string;
  billing_interval: string;
  product_revision: Json;
  features: Json;
  format_version: number;
  hash_version: number;
  request_hash: string;
  created_at: DefaultTimestamp;
}

/** Immutable local binding, not provider admission. */
export interface PlanBindingsTable {
  command_id: string;
  preparation_id: string;
  project_id: string;
  environment: "test" | "live";
  account_id: string;
  installation_id: string;
  provider: "stripe" | "paystack" | "flutterwave";
  plan_key: string;
  revision: number;
  format_version: number;
  hash_version: number;
  request_hash: string;
  actor_ref: string;
  generation: Int8;
  lease_owner: string;
  verified_at: ColumnType<Date, string, never>;
  approval_digest: string;
  bound_at: DefaultTimestamp;
}

/** Internal row contract for idempotency_keys; database constraints remain authoritative. */
export interface IdempotencyKeysTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  owner_scope: string;
  operation_kind: string;
  business_key: string;
  hash_version: number;
  request_hash: string;
  resource_id: string | null;
  outcome: string | null;
  cache_until: Timestamp | null;
  safe_response: Json | null;
  state: "claimed" | "pending" | "completed" | "rejected" | "review";
  generation: ColumnType<string, string | undefined, string>;
  lease_owner: string | null;
  lease_until: Timestamp | null;
  next_reconcile_at: Timestamp | null;
  last_admitted_at: Timestamp | null;
  attempts: Generated<number>;
  last_error_code: string | null;
}

/** Internal row contract for orders; database constraints remain authoritative. */
export interface OrdersTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  customer_id: string;
  external_ref: string;
  cancelled_at: Timestamp | null;
  hold_reason: string | null;
}

/** Internal row contract for order_revisions; database constraints remain authoritative. */
export interface OrderRevisionsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  customer_id: string;
  order_id: string;
  amount_minor: Int8;
  currency: string;
  revision: number;
  mode: "payment" | "credits" | "subscription";
  terms: Json;
  terms_hash: string;
  reservation_expires_at: Timestamp | null;
}

/** Internal row contract for checkout_sessions; database constraints remain authoritative. */
export interface CheckoutSessionsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  customer_id: string;
  order_id: string;
  revision_id: string;
  expires_at: Timestamp;
  state: "open" | "completed" | "expired" | "cancelled";
  closed_at: Timestamp | null;
  completed_at: Timestamp | null;
}

/** Internal row contract for checkout_tokens; database constraints remain authoritative. */
export interface CheckoutTokensTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  session_id: string;
  token_hash: Buffer;
  expires_at: Timestamp;
  revoked_at: Timestamp | null;
}

/** Internal row contract for subscriptions; database constraints remain authoritative. */
export interface SubscriptionsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  customer_id: string;
  account_id: string | null;
  plan_key: string;
  plan_revision_id: string | null;
  remote_id: string | null;
  trial_terms: Json | null;
  trial_start: Timestamp | null;
  trial_end: Timestamp | null;
  paid_from: Timestamp | null;
  paid_through: Timestamp | null;
  auto_renew: boolean;
  cancel_at: Timestamp | null;
  revoked_at: Timestamp | null;
  renewal_state: string | null;
  state: "incomplete" | "trialing" | "active" | "past_due" | "paused" | "canceled" | "expired";
  generation: ColumnType<string, string | undefined, string>;
  lease_owner: string | null;
  lease_until: Timestamp | null;
  next_reconcile_at: Timestamp | null;
  last_admitted_at: Timestamp | null;
  attempts: Generated<number>;
  last_error_code: string | null;
}

/** Internal row contract for trial_claims; database constraints remain authoritative. */
export interface TrialClaimsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  customer_id: string;
  plan_key: string;
  subscription_id: string;
}

/** Internal row contract for billing_occurrences; database constraints remain authoritative. */
export interface BillingOccurrencesTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  customer_id: string;
  order_id: string;
  revision_id: string;
  account_id: string;
  subscription_id: string;
  plan_key: string;
  plan_revision_id: string;
  invoice_ref: string;
  period_start: Timestamp;
  period_end: Timestamp;
  collection_state: string;
}

/** Internal row contract for provider_transactions; database constraints remain authoritative. */
export interface ProviderTransactionsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  customer_id: string;
  order_id: string;
  revision_id: string;
  account_id: string;
  session_id: string | null;
  occurrence_id: string | null;
  plan_key: string | null;
  plan_revision_id: string | null;
  reference: string;
  request_hash: string;
  remote_session_id: string | null;
  remote_intent_id: string | null;
  remote_item_id: string | null;
  credential_version: number | null;
  credential_purpose: Generated<"api">;
  request_key: string | null;
  sent_at: Timestamp | null;
  redirect_ciphertext: Buffer | null;
  redirect_expires_at: Timestamp | null;
  // Nullable on all legacy attempts; v5 guards make conversion authority insert-only.
  conversion_trial_claim_id: ColumnType<string | null, string | null | undefined, never>;
  conversion_command_id: ColumnType<string | null, string | null | undefined, never>;
  conversion_remote_customer_id: ColumnType<string | null, string | null | undefined, never>;
  conversion_authorized_at: ColumnType<Date | null, Date | null | undefined, never>;
  conversion_trial_end: ColumnType<Date | null, Date | null | undefined, never>;
  conversion_policy: ColumnType<"bounded_preexpiry_v1" | null, "bounded_preexpiry_v1" | null | undefined, never>;
  conversion_capture_by: ColumnType<Date | null, Date | null | undefined, never>;
  conversion_activation_ceiling: ColumnType<Date | null, Date | null | undefined, never>;
  conversion_remote_subscription_id: string | null;
  conversion_first_invoice_id: string | null;
  state: "prepared" | "sending" | "usable" | "uncertain" | "review" | "succeeded" | "unpayable" | "superseded";
  generation: ColumnType<string, string | undefined, string>;
  lease_owner: string | null;
  lease_until: Timestamp | null;
  next_reconcile_at: Timestamp | null;
  last_admitted_at: Timestamp | null;
  attempts: Generated<number>;
  last_error_code: string | null;
}

/** Internal row contract for payments; database constraints remain authoritative. */
export interface PaymentsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  customer_id: string;
  order_id: string;
  revision_id: string;
  account_id: string;
  amount_minor: Int8;
  currency: string;
  attempt_id: string;
  capture_id: string | null;
  captured_at: Timestamp | null;
  fee_minor: Int8 | null;
  fee_currency: string | null;
  refund_status: "none" | "pending" | "partial" | "full";
  dispute_status: "none" | "open" | "won" | "lost";
  status: "pending" | "processing" | "uncertain" | "failed" | "cancelled" | "quarantined" | "succeeded";
  generation: ColumnType<string, string | undefined, string>;
  lease_owner: string | null;
  lease_until: Timestamp | null;
  next_reconcile_at: Timestamp | null;
  last_admitted_at: Timestamp | null;
  attempts: Generated<number>;
  last_error_code: string | null;
}

/** Internal row contract for purchase_receipts; database constraints remain authoritative. */
export interface PurchaseReceiptsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  customer_id: string;
  order_id: string;
  payment_id: string;
  issued_at: Timestamp;
}

/** Internal row contract for entitlement_grants; database constraints remain authoritative. */
export interface EntitlementGrantsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  customer_id: string;
  receipt_id: string;
  payment_id: string;
  feature_key: string;
  valid_from: Timestamp;
  valid_until: Timestamp | null;
  revoked_at: Timestamp | null;
}

/** Internal row contract for refunds; database constraints remain authoritative. */
export interface RefundsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  customer_id: string;
  account_id: string;
  payment_id: string;
  amount_minor: Int8;
  currency: string;
  business_key: string;
  provider_ref: string;
  remote_id: string | null;
  reverse_units: boolean;
  allocation: Json | null;
  sent_at: Timestamp | null;
  status: "pending" | "sending" | "processing" | "uncertain" | "needs_attention" | "succeeded" | "failed" | "reversed";
  generation: ColumnType<string, string | undefined, string>;
  lease_owner: string | null;
  lease_until: Timestamp | null;
  next_reconcile_at: Timestamp | null;
  last_admitted_at: Timestamp | null;
  attempts: Generated<number>;
  last_error_code: string | null;
}

/** Internal row contract for adjustment_cases; database constraints remain authoritative. */
export interface AdjustmentCasesTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  customer_id: string;
  account_id: string;
  payment_id: string;
  case_ref: string;
  kind: string;
  amount_minor: Int8 | null;
  currency: string | null;
  state: string;
  assigned_to: string;
  deadline: Timestamp;
  resolution: string | null;
  generation: ColumnType<string, string | undefined, string>;
  lease_owner: string | null;
  lease_until: Timestamp | null;
  next_reconcile_at: Timestamp | null;
  last_admitted_at: Timestamp | null;
  attempts: Generated<number>;
  last_error_code: string | null;
}

/** Internal row contract for payment_events; database constraints remain authoritative. */
export interface PaymentEventsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  customer_id: string;
  account_id: string;
  payment_id: string;
  refund_id: string | null;
  case_id: string | null;
  fact_key: string;
  kind: string;
  source: string;
  correlation_id: string;
  observed_at: Timestamp;
  facts: Json;
}

/** Internal row contract for subscription_events; database constraints remain authoritative. */
export interface SubscriptionEventsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  customer_id: string;
  subscription_id: string;
  fact_key: string;
  kind: string;
  source: string;
  correlation_id: string;
  observed_at: Timestamp;
  facts: Json;
}

/** Internal row contract for credit_buckets; database constraints remain authoritative. */
export interface CreditBucketsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  customer_id: string;
  receipt_id: string | null;
  payment_id: string | null;
  original_units: Int8;
  remaining_units: Int8;
  expires_at: Timestamp | null;
  held_at: Timestamp | null;
}

/** Internal row contract for credit_ledger_entries; database constraints remain authoritative. */
export interface CreditLedgerEntriesTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  customer_id: string;
  bucket_id: string;
  group_id: string;
  sequence_no: Int8;
  effective_at: Timestamp;
  delta: Int8;
  reason_code: string;
  kind: string;
}

/** Internal row contract for refund_assessments; database constraints remain authoritative. */
export interface RefundAssessmentsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  customer_id: string;
  refund_id: string;
  payment_id: string;
  bucket_id: string;
  target_increment: Int8;
  removed: Int8;
  spent: Int8;
  expired: Int8;
}

/** Internal row contract for webhook_events; database constraints remain authoritative. */
export interface WebhookEventsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  account_id: string;
  event_id: string | null;
  resource_ref: string | null;
  kind: string;
  payload_digest: string;
  envelope: Json;
  ignore_reason: string | null;
  state: "pending" | "claimed" | "failed" | "processed" | "ignored" | "review";
  generation: ColumnType<string, string | undefined, string>;
  lease_owner: string | null;
  lease_until: Timestamp | null;
  next_reconcile_at: Timestamp | null;
  last_admitted_at: Timestamp | null;
  attempts: Generated<number>;
  last_error_code: string | null;
}

/** Internal row contract for hook_deliveries; database constraints remain authoritative. */
export interface HookDeliveriesTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  event_key: string;
  destination: string;
  delivery_key: string;
  receipt_id: string | null;
  envelope: Json;
  state: "pending" | "claimed" | "failed" | "delivered" | "dead_letter";
  generation: ColumnType<string, string | undefined, string>;
  lease_owner: string | null;
  lease_until: Timestamp | null;
  next_reconcile_at: Timestamp | null;
  last_admitted_at: Timestamp | null;
  attempts: Generated<number>;
  last_error_code: string | null;
}

/** Internal row contract for job_leases; database constraints remain authoritative. */
export interface JobLeasesTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  job_key: string;
  next_class: Generated<number>;
  started_at: Timestamp | null;
  last_success_at: Timestamp | null;
  last_error_code: string | null;
  generation: ColumnType<string, string | undefined, string>;
  backlog_measured_at: Timestamp | null;
  backlog_oldest_due_at: Timestamp | null;
  backlog_remaining: Int8 | null;
  lease_owner: string | null;
  lease_until: Timestamp | null;
}

/** Internal row contract for recovery_cursors; database constraints remain authoritative. */
export interface RecoveryCursorsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  account_id: string;
  stream: string;
  cursor_value: string | null;
  watermark: Timestamp | null;
}

/** Internal row contract for admin_sessions; database constraints remain authoritative. */
export interface AdminSessionsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  session_digest: Buffer;
  authenticated_at: Timestamp;
  expires_at: Timestamp;
  revoked_at: Timestamp | null;
}

/** Internal row contract for login_attempts; database constraints remain authoritative. */
export interface LoginAttemptsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  action: string;
  ip_hash: Buffer;
  created_at: DefaultTimestamp;
}

/** Internal row contract for audit_logs; database constraints remain authoritative. */
export interface AuditLogsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  action: string;
  actor_ref: string;
  resource_ref: string | null;
  command_ref: string | null;
  correlation_id: string;
  reason_code: string | null;
  outcome: string;
}

/** Owner-provisioned binding; ordinary runtime cannot approve readiness or retention windows. */
export interface PrivacyScopesTable {
  project_id: string;
  environment: "test" | "live";
  installation_id: string;
  mutex: Generated<boolean>;
  ready: Generated<boolean>;
  readiness_nonce: string | null;
  sweep_generation: Int8 | null;
  sweep_epoch: string | null;
  network_window_ms: number | null;
  cleanup_generation: Int8 | null;
  cleanup_count: Generated<number>;
}

/** Scoped rights evidence; identifiers are opaque protected references. */
export interface PrivacyRequestsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  customer_id: string;
  action: "access" | "correct" | "erase" | "hold" | "release";
  requester_id: string;
  operator_id: string;
  jurisdiction: string;
  due_at: Timestamp;
  reviewer_id: string;
  copy_refs: Json;
  recipient_refs: Json;
  exception_refs: Json;
  created_at: DefaultTimestamp;
  export_facts: Json | null;
  outcome: "pending" | "handed_off" | "corrected" | "appended" | "held" | "scrubbed" | "released";
}
export interface PrivacyHoldsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  record_kind: "capability" | "session" | "network" | "cache" | "diagnostic" | "contact";
  record_id: string;
  owner_id: string;
  reason_ref: string;
  review_at: Timestamp;
  released_at: Timestamp | null;
  released_by: string | null;
}
export interface PrivacyRetriesTable {
  project_id: string;
  environment: "test" | "live";
  record_kind: PrivacyHoldsTable["record_kind"];
  record_id: string;
  next_at: Timestamp;
  failures: number;
}
export interface PrivacyDiagnosticsTable {
  id: string;
  project_id: string;
  environment: "test" | "live";
  created_at: DefaultTimestamp;
  expires_at: Timestamp;
  approval_ref: string;
  ciphertext: Buffer;
}
export interface PrivacyCorrectionsTable {
  request_id: string;
  payment_id: string;
  evidence_ref: string;
}

/** Internal Kysely schema, with no SDK export or domain workflow capability. */
export interface DatabaseSchema {
  projects: ProjectsTable;
  privacy_scopes: PrivacyScopesTable;
  privacy_requests: PrivacyRequestsTable;
  privacy_holds: PrivacyHoldsTable;
  privacy_retries: PrivacyRetriesTable;
  privacy_diagnostics: PrivacyDiagnosticsTable;
  privacy_corrections: PrivacyCorrectionsTable;
  merchant_provider_accounts: MerchantProviderAccountsTable;
  credential_versions: CredentialVersionsTable;
  encrypted_secrets: EncryptedSecretsTable;
  customers: CustomersTable;
  customer_provider_links: CustomerProviderLinksTable;
  provider_plans: ProviderPlansTable;
  plan_preparations: PlanPreparationsTable;
  plan_bindings: PlanBindingsTable;
  idempotency_keys: IdempotencyKeysTable;
  orders: OrdersTable;
  order_revisions: OrderRevisionsTable;
  checkout_sessions: CheckoutSessionsTable;
  checkout_tokens: CheckoutTokensTable;
  subscriptions: SubscriptionsTable;
  trial_claims: TrialClaimsTable;
  billing_occurrences: BillingOccurrencesTable;
  provider_transactions: ProviderTransactionsTable;
  payments: PaymentsTable;
  purchase_receipts: PurchaseReceiptsTable;
  entitlement_grants: EntitlementGrantsTable;
  refunds: RefundsTable;
  adjustment_cases: AdjustmentCasesTable;
  payment_events: PaymentEventsTable;
  subscription_events: SubscriptionEventsTable;
  credit_buckets: CreditBucketsTable;
  credit_ledger_entries: CreditLedgerEntriesTable;
  refund_assessments: RefundAssessmentsTable;
  webhook_events: WebhookEventsTable;
  hook_deliveries: HookDeliveriesTable;
  job_leases: JobLeasesTable;
  recovery_cursors: RecoveryCursorsTable;
  admin_sessions: AdminSessionsTable;
  login_attempts: LoginAttemptsTable;
  audit_logs: AuditLogsTable;
}
