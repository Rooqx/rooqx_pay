CREATE TABLE {{schema}}.projects (id uuid PRIMARY KEY, slug text UNIQUE NOT NULL CHECK (slug = 'default'));

-- rqxp:step
CREATE TABLE {{schema}}.merchant_provider_accounts (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  provider text NOT NULL CHECK (provider IN ('stripe', 'paystack', 'flutterwave')),
  merchant_ref text NOT NULL,
  verified_at timestamptz,
  disabled_at timestamptz,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, provider, merchant_ref)
);

-- rqxp:step
CREATE TABLE {{schema}}.credential_versions (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  account_id uuid NOT NULL,
  purpose text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  source text NOT NULL CHECK (source IN ('environment','vault')),
  activated_at timestamptz,
  valid_until timestamptz,
  revoked_at timestamptz,
  UNIQUE (project_id, environment, account_id, purpose, version),
  FOREIGN KEY (project_id, environment, account_id)
    REFERENCES {{schema}}.merchant_provider_accounts (project_id, environment, id) ON DELETE RESTRICT
);

-- rqxp:step
CREATE TABLE {{schema}}.encrypted_secrets (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  account_id uuid NOT NULL,
  purpose text NOT NULL,
  secret_ref uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  key_version integer NOT NULL,
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
  ciphertext bytea NOT NULL,
  tag bytea NOT NULL CHECK (octet_length(tag) = 16),
  hint text,
  state text NOT NULL CHECK (state IN ('staged', 'current', 'retiring', 'revoked')),
  valid_until timestamptz,
  revoked_at timestamptz,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, account_id, purpose, version),
  UNIQUE (project_id, environment, key_version, nonce),
  FOREIGN KEY (project_id, environment, account_id, purpose, version)
    REFERENCES {{schema}}.credential_versions (project_id, environment, account_id, purpose, version) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, environment, account_id)
    REFERENCES {{schema}}.merchant_provider_accounts (project_id, environment, id) ON DELETE RESTRICT
);

-- rqxp:step
CREATE UNIQUE INDEX current_credential ON {{schema}}.encrypted_secrets (project_id, environment, account_id, purpose) WHERE state = 'current';

-- rqxp:step
CREATE TABLE {{schema}}.customers (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  external_id text NOT NULL,
  contact_ciphertext bytea,
  scrubbed_at timestamptz,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, external_id)
);

-- rqxp:step
CREATE TABLE {{schema}}.customer_provider_links (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  customer_id uuid NOT NULL,
  account_id uuid NOT NULL,
  remote_id text NOT NULL,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, customer_id, account_id),
  UNIQUE (project_id, environment, account_id, remote_id),
  FOREIGN KEY (project_id, environment, customer_id)
    REFERENCES {{schema}}.customers (project_id, environment, id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, environment, account_id)
    REFERENCES {{schema}}.merchant_provider_accounts (project_id, environment, id) ON DELETE RESTRICT
);

-- rqxp:step
CREATE TABLE {{schema}}.provider_plans (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  account_id uuid NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  plan_key text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  billing_interval text NOT NULL,
  features jsonb NOT NULL,
  provider_plan_id text NOT NULL,
  terms_hash text NOT NULL,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, id, account_id, plan_key),
  UNIQUE (project_id, environment, account_id, plan_key, revision),
  UNIQUE (project_id, environment, account_id, provider_plan_id),
  FOREIGN KEY (project_id, environment, account_id)
    REFERENCES {{schema}}.merchant_provider_accounts (project_id, environment, id) ON DELETE RESTRICT
);

-- rqxp:step
CREATE TABLE {{schema}}.idempotency_keys (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  owner_scope text NOT NULL,
  operation_kind text NOT NULL,
  business_key text NOT NULL,
  hash_version integer NOT NULL,
  request_hash text NOT NULL,
  resource_id uuid,
  outcome text,
  cache_until timestamptz,
  safe_response jsonb,
  state text NOT NULL CHECK (state IN ('claimed', 'pending', 'completed', 'rejected', 'review')),
  generation bigint NOT NULL DEFAULT 0 CHECK (generation >= 0),
  lease_owner uuid,
  lease_until timestamptz,
  next_reconcile_at timestamptz,
  last_admitted_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error_code text,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, owner_scope, operation_kind, business_key)
);

-- rqxp:step
CREATE TABLE {{schema}}.orders (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  customer_id uuid NOT NULL,
  external_ref text NOT NULL,
  cancelled_at timestamptz,
  hold_reason text,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, external_ref),
  UNIQUE (project_id, environment, id, customer_id),
  FOREIGN KEY (project_id, environment, customer_id)
    REFERENCES {{schema}}.customers (project_id, environment, id) ON DELETE RESTRICT
);

-- rqxp:step
CREATE TABLE {{schema}}.order_revisions (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  customer_id uuid NOT NULL,
  order_id uuid NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  revision integer NOT NULL CHECK (revision > 0),
  mode text NOT NULL CHECK (mode IN ('payment', 'credits', 'subscription')),
  terms jsonb NOT NULL,
  terms_hash text NOT NULL,
  reservation_expires_at timestamptz,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, id, order_id, customer_id),
  UNIQUE (project_id, environment, order_id, revision),
  FOREIGN KEY (project_id, environment, order_id, customer_id)
    REFERENCES {{schema}}.orders (project_id, environment, id, customer_id) ON DELETE RESTRICT
);

-- rqxp:step
CREATE TABLE {{schema}}.checkout_sessions (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  customer_id uuid NOT NULL,
  order_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('open', 'completed', 'expired', 'cancelled')),
  closed_at timestamptz,
  completed_at timestamptz,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, id, revision_id, order_id, customer_id),
  FOREIGN KEY (project_id, environment, revision_id, order_id, customer_id)
    REFERENCES {{schema}}.order_revisions (project_id, environment, id, order_id, customer_id) ON DELETE RESTRICT
);

-- rqxp:step
CREATE TABLE {{schema}}.checkout_tokens (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  session_id uuid NOT NULL,
  token_hash bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, token_hash),
  FOREIGN KEY (project_id, environment, session_id)
    REFERENCES {{schema}}.checkout_sessions (project_id, environment, id) ON DELETE RESTRICT
);

-- rqxp:step
CREATE TABLE {{schema}}.subscriptions (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  customer_id uuid NOT NULL,
  account_id uuid,
  plan_key text NOT NULL,
  plan_revision_id uuid,
  remote_id text,
  trial_terms jsonb,
  trial_start timestamptz,
  trial_end timestamptz,
  paid_from timestamptz,
  paid_through timestamptz,
  auto_renew boolean NOT NULL,
  cancel_at timestamptz,
  revoked_at timestamptz,
  renewal_state text,
  state text NOT NULL CHECK (state IN ('incomplete', 'trialing', 'active', 'past_due', 'paused', 'canceled', 'expired')),
  generation bigint NOT NULL DEFAULT 0 CHECK (generation >= 0),
  lease_owner uuid,
  lease_until timestamptz,
  next_reconcile_at timestamptz,
  last_admitted_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error_code text,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, id, customer_id),
  UNIQUE (project_id, environment, id, customer_id, plan_key),
  UNIQUE (project_id, environment, id, customer_id, account_id, plan_key),
  UNIQUE (project_id, environment, account_id, remote_id),
  FOREIGN KEY (project_id, environment, customer_id)
    REFERENCES {{schema}}.customers (project_id, environment, id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, environment, account_id)
    REFERENCES {{schema}}.merchant_provider_accounts (project_id, environment, id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, environment, plan_revision_id, account_id, plan_key)
    REFERENCES {{schema}}.provider_plans (project_id, environment, id, account_id, plan_key) ON DELETE RESTRICT,
  CHECK ((account_id IS NULL AND plan_revision_id IS NULL AND remote_id IS NULL AND trial_terms IS NOT NULL) OR (account_id IS NOT NULL AND plan_revision_id IS NOT NULL)),
  CHECK (trial_end IS NULL OR trial_start < trial_end),
  CHECK (paid_through IS NULL OR paid_from < paid_through)
);

-- rqxp:step
CREATE UNIQUE INDEX one_subscription_slot ON {{schema}}.subscriptions (project_id, environment, customer_id, plan_key) WHERE state IN ('incomplete','trialing','active','past_due','paused');

-- rqxp:step
CREATE TABLE {{schema}}.trial_claims (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  customer_id uuid NOT NULL,
  plan_key text NOT NULL,
  subscription_id uuid NOT NULL,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, customer_id, plan_key),
  FOREIGN KEY (project_id, environment, subscription_id, customer_id, plan_key)
    REFERENCES {{schema}}.subscriptions (project_id, environment, id, customer_id, plan_key) ON DELETE RESTRICT
);

-- rqxp:step
CREATE TABLE {{schema}}.billing_occurrences (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  customer_id uuid NOT NULL,
  order_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  account_id uuid NOT NULL,
  subscription_id uuid NOT NULL,
  plan_key text NOT NULL,
  plan_revision_id uuid NOT NULL,
  invoice_ref text NOT NULL,
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  collection_state text NOT NULL,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, id, revision_id, order_id, customer_id, account_id),
  UNIQUE (project_id, environment, account_id, invoice_ref),
  UNIQUE (project_id, environment, order_id),
  FOREIGN KEY (project_id, environment, revision_id, order_id, customer_id)
    REFERENCES {{schema}}.order_revisions (project_id, environment, id, order_id, customer_id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, environment, subscription_id, customer_id, account_id, plan_key)
    REFERENCES {{schema}}.subscriptions (project_id, environment, id, customer_id, account_id, plan_key) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, environment, plan_revision_id, account_id, plan_key)
    REFERENCES {{schema}}.provider_plans (project_id, environment, id, account_id, plan_key) ON DELETE RESTRICT,
  CHECK (period_start < period_end)
);

-- rqxp:step
CREATE TABLE {{schema}}.provider_transactions (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  customer_id uuid NOT NULL,
  order_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  account_id uuid NOT NULL,
  session_id uuid,
  occurrence_id uuid,
  plan_key text,
  plan_revision_id uuid,
  reference text NOT NULL,
  request_hash text NOT NULL,
  remote_session_id text,
  remote_intent_id text,
  remote_item_id text,
  credential_version integer,
  credential_purpose text NOT NULL DEFAULT 'api' CHECK (credential_purpose = 'api'),
  request_key text,
  sent_at timestamptz,
  redirect_ciphertext bytea,
  redirect_expires_at timestamptz,
  state text NOT NULL CHECK (state IN ('prepared', 'sending', 'usable', 'uncertain', 'review', 'succeeded', 'unpayable', 'superseded')),
  generation bigint NOT NULL DEFAULT 0 CHECK (generation >= 0),
  lease_owner uuid,
  lease_until timestamptz,
  next_reconcile_at timestamptz,
  last_admitted_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error_code text,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, id, revision_id, order_id, customer_id, account_id),
  UNIQUE (project_id, environment, account_id, reference),
  UNIQUE (project_id, environment, account_id, remote_session_id),
  CHECK (sent_at IS NULL OR credential_version IS NOT NULL),
  FOREIGN KEY (project_id, environment, account_id, credential_purpose, credential_version)
    REFERENCES {{schema}}.credential_versions (project_id, environment, account_id, purpose, version) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, environment, revision_id, order_id, customer_id)
    REFERENCES {{schema}}.order_revisions (project_id, environment, id, order_id, customer_id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, environment, account_id)
    REFERENCES {{schema}}.merchant_provider_accounts (project_id, environment, id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, environment, session_id, revision_id, order_id, customer_id)
    REFERENCES {{schema}}.checkout_sessions (project_id, environment, id, revision_id, order_id, customer_id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, environment, occurrence_id, revision_id, order_id, customer_id, account_id)
    REFERENCES {{schema}}.billing_occurrences (project_id, environment, id, revision_id, order_id, customer_id, account_id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, environment, plan_revision_id, account_id, plan_key)
    REFERENCES {{schema}}.provider_plans (project_id, environment, id, account_id, plan_key) ON DELETE RESTRICT,
  CHECK (session_id IS NOT NULL OR occurrence_id IS NOT NULL),
  CHECK ((plan_key IS NULL) = (plan_revision_id IS NULL))
);

-- rqxp:step
CREATE UNIQUE INDEX one_open_checkout_attempt ON {{schema}}.provider_transactions (project_id, environment, order_id) WHERE session_id IS NOT NULL AND state IN ('prepared','sending','usable','uncertain','review');

-- rqxp:step
CREATE TABLE {{schema}}.payments (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  customer_id uuid NOT NULL,
  order_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  account_id uuid NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  attempt_id uuid NOT NULL,
  capture_id text,
  captured_at timestamptz,
  fee_minor bigint,
  fee_currency text,
  refund_status text NOT NULL CHECK (refund_status IN ('none','pending','partial','full')),
  dispute_status text NOT NULL CHECK (dispute_status IN ('none','open','won','lost')),
  status text NOT NULL CHECK (status IN ('pending', 'processing', 'uncertain', 'failed', 'cancelled', 'quarantined', 'succeeded')),
  generation bigint NOT NULL DEFAULT 0 CHECK (generation >= 0),
  lease_owner uuid,
  lease_until timestamptz,
  next_reconcile_at timestamptz,
  last_admitted_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error_code text,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, id, customer_id),
  UNIQUE (project_id, environment, id, customer_id, account_id),
  UNIQUE (project_id, environment, id, order_id, customer_id),
  UNIQUE (project_id, environment, account_id, capture_id),
  FOREIGN KEY (project_id, environment, attempt_id, revision_id, order_id, customer_id, account_id)
    REFERENCES {{schema}}.provider_transactions (project_id, environment, id, revision_id, order_id, customer_id, account_id) ON DELETE RESTRICT,
  CHECK (status <> 'succeeded' OR (capture_id IS NOT NULL AND captured_at IS NOT NULL)),
  CHECK ((fee_minor IS NULL) = (fee_currency IS NULL))
);

-- rqxp:step
CREATE TABLE {{schema}}.purchase_receipts (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  customer_id uuid NOT NULL,
  order_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  issued_at timestamptz NOT NULL,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, id, payment_id, customer_id),
  UNIQUE (project_id, environment, order_id),
  UNIQUE (project_id, environment, payment_id),
  FOREIGN KEY (project_id, environment, payment_id, order_id, customer_id)
    REFERENCES {{schema}}.payments (project_id, environment, id, order_id, customer_id) ON DELETE RESTRICT
);

-- rqxp:step
CREATE TABLE {{schema}}.entitlement_grants (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  customer_id uuid NOT NULL,
  receipt_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  feature_key text NOT NULL,
  valid_from timestamptz NOT NULL,
  valid_until timestamptz,
  revoked_at timestamptz,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, receipt_id, feature_key),
  FOREIGN KEY (project_id, environment, receipt_id, payment_id, customer_id)
    REFERENCES {{schema}}.purchase_receipts (project_id, environment, id, payment_id, customer_id) ON DELETE RESTRICT,
  CHECK (valid_until IS NULL OR valid_from < valid_until)
);

-- rqxp:step
CREATE TABLE {{schema}}.refunds (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  customer_id uuid NOT NULL,
  account_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  business_key text NOT NULL,
  provider_ref text NOT NULL,
  remote_id text,
  reverse_units boolean NOT NULL,
  allocation jsonb,
  sent_at timestamptz,
  status text NOT NULL CHECK (status IN ('pending', 'sending', 'processing', 'uncertain', 'needs_attention', 'succeeded', 'failed', 'reversed')),
  generation bigint NOT NULL DEFAULT 0 CHECK (generation >= 0),
  lease_owner uuid,
  lease_until timestamptz,
  next_reconcile_at timestamptz,
  last_admitted_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error_code text,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, id, payment_id, customer_id),
  UNIQUE (project_id, environment, id, payment_id, account_id),
  UNIQUE (project_id, environment, payment_id, business_key),
  UNIQUE (project_id, environment, account_id, provider_ref),
  UNIQUE (project_id, environment, account_id, remote_id),
  FOREIGN KEY (project_id, environment, payment_id, customer_id, account_id)
    REFERENCES {{schema}}.payments (project_id, environment, id, customer_id, account_id) ON DELETE RESTRICT
);

-- rqxp:step
CREATE TABLE {{schema}}.adjustment_cases (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  customer_id uuid NOT NULL,
  account_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  case_ref text NOT NULL,
  kind text NOT NULL,
  amount_minor bigint CHECK (amount_minor > 0),
  currency text,
  state text NOT NULL,
  assigned_to text NOT NULL,
  deadline timestamptz NOT NULL,
  resolution text,
  generation bigint NOT NULL DEFAULT 0 CHECK (generation >= 0),
  lease_owner uuid,
  lease_until timestamptz,
  next_reconcile_at timestamptz,
  last_admitted_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error_code text,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, id, payment_id, account_id),
  UNIQUE (project_id, environment, account_id, kind, case_ref),
  FOREIGN KEY (project_id, environment, payment_id, customer_id, account_id)
    REFERENCES {{schema}}.payments (project_id, environment, id, customer_id, account_id) ON DELETE RESTRICT,
  CHECK ((amount_minor IS NULL) = (currency IS NULL)),
  CHECK (kind <> 'dispute' OR amount_minor IS NOT NULL)
);

-- rqxp:step
CREATE TABLE {{schema}}.payment_events (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  customer_id uuid NOT NULL,
  account_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  refund_id uuid,
  case_id uuid,
  fact_key text NOT NULL,
  kind text NOT NULL,
  source text NOT NULL,
  correlation_id uuid NOT NULL,
  observed_at timestamptz NOT NULL,
  facts jsonb NOT NULL,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, account_id, fact_key),
  FOREIGN KEY (project_id, environment, payment_id, customer_id, account_id)
    REFERENCES {{schema}}.payments (project_id, environment, id, customer_id, account_id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, environment, refund_id, payment_id, account_id)
    REFERENCES {{schema}}.refunds (project_id, environment, id, payment_id, account_id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, environment, case_id, payment_id, account_id)
    REFERENCES {{schema}}.adjustment_cases (project_id, environment, id, payment_id, account_id) ON DELETE RESTRICT
);

-- rqxp:step
CREATE TABLE {{schema}}.subscription_events (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  customer_id uuid NOT NULL,
  subscription_id uuid NOT NULL,
  fact_key text NOT NULL,
  kind text NOT NULL,
  source text NOT NULL,
  correlation_id uuid NOT NULL,
  observed_at timestamptz NOT NULL,
  facts jsonb NOT NULL,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, subscription_id, fact_key),
  FOREIGN KEY (project_id, environment, subscription_id, customer_id)
    REFERENCES {{schema}}.subscriptions (project_id, environment, id, customer_id) ON DELETE RESTRICT
);

-- rqxp:step
CREATE TABLE {{schema}}.credit_buckets (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  customer_id uuid NOT NULL,
  receipt_id uuid,
  payment_id uuid,
  original_units bigint NOT NULL CHECK (original_units > 0),
  remaining_units bigint NOT NULL,
  expires_at timestamptz,
  held_at timestamptz,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, id, customer_id),
  UNIQUE (project_id, environment, id, payment_id, customer_id),
  UNIQUE (project_id, environment, payment_id),
  FOREIGN KEY (project_id, environment, customer_id)
    REFERENCES {{schema}}.customers (project_id, environment, id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, environment, receipt_id, payment_id, customer_id)
    REFERENCES {{schema}}.purchase_receipts (project_id, environment, id, payment_id, customer_id) ON DELETE RESTRICT,
  CHECK (remaining_units BETWEEN 0 AND original_units),
  CHECK ((receipt_id IS NULL) = (payment_id IS NULL))
);

-- rqxp:step
CREATE TABLE {{schema}}.credit_ledger_entries (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  customer_id uuid NOT NULL,
  bucket_id uuid NOT NULL,
  group_id uuid NOT NULL,
  sequence_no bigint NOT NULL,
  effective_at timestamptz NOT NULL,
  delta bigint NOT NULL,
  reason_code text NOT NULL,
  kind text NOT NULL,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, customer_id, sequence_no),
  UNIQUE (project_id, environment, group_id, bucket_id),
  FOREIGN KEY (project_id, environment, bucket_id, customer_id)
    REFERENCES {{schema}}.credit_buckets (project_id, environment, id, customer_id) ON DELETE RESTRICT,
  CHECK ((delta > 0 AND kind IN ('grant','adjust_up')) OR (delta < 0 AND kind IN ('spend','clawback','adjust_down')))
);

-- rqxp:step
CREATE TABLE {{schema}}.refund_assessments (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  customer_id uuid NOT NULL,
  refund_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  bucket_id uuid NOT NULL,
  target_increment bigint NOT NULL CHECK (target_increment >= 0),
  removed bigint NOT NULL CHECK (removed >= 0),
  spent bigint NOT NULL CHECK (spent >= 0),
  expired bigint NOT NULL CHECK (expired >= 0),
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, refund_id),
  FOREIGN KEY (project_id, environment, refund_id, payment_id, customer_id)
    REFERENCES {{schema}}.refunds (project_id, environment, id, payment_id, customer_id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, environment, bucket_id, payment_id, customer_id)
    REFERENCES {{schema}}.credit_buckets (project_id, environment, id, payment_id, customer_id) ON DELETE RESTRICT,
  CHECK (target_increment = removed + spent + expired)
);

-- rqxp:step
CREATE TABLE {{schema}}.webhook_events (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  account_id uuid NOT NULL,
  event_id text,
  resource_ref text,
  kind text NOT NULL,
  payload_digest text NOT NULL,
  envelope jsonb NOT NULL,
  ignore_reason text,
  state text NOT NULL CHECK (state IN ('pending', 'claimed', 'failed', 'processed', 'ignored', 'review')),
  generation bigint NOT NULL DEFAULT 0 CHECK (generation >= 0),
  lease_owner uuid,
  lease_until timestamptz,
  next_reconcile_at timestamptz,
  last_admitted_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error_code text,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, account_id, event_id),
  FOREIGN KEY (project_id, environment, account_id)
    REFERENCES {{schema}}.merchant_provider_accounts (project_id, environment, id) ON DELETE RESTRICT
);

-- rqxp:step
CREATE TABLE {{schema}}.hook_deliveries (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  event_key text NOT NULL,
  destination text NOT NULL,
  delivery_key uuid NOT NULL,
  receipt_id uuid,
  envelope jsonb NOT NULL,
  state text NOT NULL CHECK (state IN ('pending', 'claimed', 'failed', 'delivered', 'dead_letter')),
  generation bigint NOT NULL DEFAULT 0 CHECK (generation >= 0),
  lease_owner uuid,
  lease_until timestamptz,
  next_reconcile_at timestamptz,
  last_admitted_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error_code text,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, event_key, destination),
  UNIQUE (project_id, environment, delivery_key),
  FOREIGN KEY (project_id, environment, receipt_id)
    REFERENCES {{schema}}.purchase_receipts (project_id, environment, id) ON DELETE RESTRICT
);

-- rqxp:step
CREATE TABLE {{schema}}.job_leases (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  job_key text NOT NULL,
  next_class integer NOT NULL DEFAULT 0,
  started_at timestamptz,
  last_success_at timestamptz,
  last_error_code text,
  generation bigint NOT NULL DEFAULT 0 CHECK (generation >= 0),
  lease_owner uuid,
  lease_until timestamptz,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, job_key)
);

-- rqxp:step
CREATE TABLE {{schema}}.recovery_cursors (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  account_id uuid NOT NULL,
  stream text NOT NULL,
  cursor_value text,
  watermark timestamptz,
  UNIQUE (project_id, environment, account_id, stream),
  FOREIGN KEY (project_id, environment, account_id)
    REFERENCES {{schema}}.merchant_provider_accounts (project_id, environment, id) ON DELETE RESTRICT
);

-- rqxp:step
CREATE TABLE {{schema}}.admin_sessions (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  session_digest bytea NOT NULL,
  authenticated_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  UNIQUE (project_id, environment, id),
  UNIQUE (project_id, environment, session_digest)
);

-- rqxp:step
CREATE TABLE {{schema}}.login_attempts (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  action text NOT NULL,
  ip_hash bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- rqxp:step
CREATE TABLE {{schema}}.audit_logs (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES {{schema}}.projects(id) ON DELETE RESTRICT,
  environment text NOT NULL CHECK (environment IN ('test','live')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  action text NOT NULL,
  actor_ref text NOT NULL,
  resource_ref text,
  command_ref text,
  correlation_id uuid NOT NULL,
  reason_code text,
  outcome text NOT NULL,
  UNIQUE (project_id, environment, id)
);

-- rqxp:step
CREATE FUNCTION {{schema}}.reject_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'protected history';
END;
$$;

-- rqxp:step
CREATE TRIGGER protect_history BEFORE UPDATE OR DELETE OR TRUNCATE ON {{schema}}.order_revisions
  FOR EACH STATEMENT EXECUTE FUNCTION {{schema}}.reject_change();

-- rqxp:step
CREATE TRIGGER protect_history BEFORE UPDATE OR DELETE OR TRUNCATE ON {{schema}}.provider_plans
  FOR EACH STATEMENT EXECUTE FUNCTION {{schema}}.reject_change();

-- rqxp:step
CREATE TRIGGER protect_history BEFORE UPDATE OR DELETE OR TRUNCATE ON {{schema}}.purchase_receipts
  FOR EACH STATEMENT EXECUTE FUNCTION {{schema}}.reject_change();

-- rqxp:step
CREATE TRIGGER protect_history BEFORE UPDATE OR DELETE OR TRUNCATE ON {{schema}}.trial_claims
  FOR EACH STATEMENT EXECUTE FUNCTION {{schema}}.reject_change();

-- rqxp:step
CREATE TRIGGER protect_history BEFORE UPDATE OR DELETE OR TRUNCATE ON {{schema}}.payment_events
  FOR EACH STATEMENT EXECUTE FUNCTION {{schema}}.reject_change();

-- rqxp:step
CREATE TRIGGER protect_history BEFORE UPDATE OR DELETE OR TRUNCATE ON {{schema}}.subscription_events
  FOR EACH STATEMENT EXECUTE FUNCTION {{schema}}.reject_change();

-- rqxp:step
CREATE TRIGGER protect_history BEFORE UPDATE OR DELETE OR TRUNCATE ON {{schema}}.credit_ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION {{schema}}.reject_change();

-- rqxp:step
CREATE TRIGGER protect_history BEFORE UPDATE OR DELETE OR TRUNCATE ON {{schema}}.refund_assessments
  FOR EACH STATEMENT EXECUTE FUNCTION {{schema}}.reject_change();

-- rqxp:step
CREATE TRIGGER protect_history BEFORE UPDATE OR DELETE OR TRUNCATE ON {{schema}}.audit_logs
  FOR EACH STATEMENT EXECUTE FUNCTION {{schema}}.reject_change();

-- rqxp:step
-- Binding guards supplement the reference DDL: nullable provider identities may bind once.
CREATE FUNCTION {{schema}}.protect_binding() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $binding$
DECLARE field_name text;
BEGIN
  FOREACH field_name IN ARRAY TG_ARGV LOOP
    IF pg_catalog.to_jsonb(OLD) -> field_name <> 'null'::jsonb
       AND (pg_catalog.to_jsonb(OLD) -> field_name) IS DISTINCT FROM (pg_catalog.to_jsonb(NEW) -> field_name) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'bound identity is immutable';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$binding$;

-- rqxp:step
CREATE TRIGGER protect_binding BEFORE UPDATE ON {{schema}}.subscriptions
  -- Preserve the verified trial origin while allowing later approved end extensions.
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.protect_binding('account_id', 'plan_revision_id', 'remote_id', 'trial_start');

-- rqxp:step
CREATE TRIGGER protect_binding BEFORE UPDATE ON {{schema}}.provider_transactions
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.protect_binding('remote_session_id', 'remote_intent_id', 'remote_item_id', 'credential_version', 'request_key', 'sent_at');

-- rqxp:step
CREATE TRIGGER protect_binding BEFORE UPDATE ON {{schema}}.payments
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.protect_binding('capture_id', 'captured_at', 'fee_minor', 'fee_currency');

-- rqxp:step
CREATE TRIGGER protect_binding BEFORE UPDATE ON {{schema}}.refunds
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.protect_binding('remote_id', 'sent_at');
