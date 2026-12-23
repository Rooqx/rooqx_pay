-- Fixture proposal only: application-side tables in the isolated installation schema.
CREATE TABLE privacy_scopes (
  project_id uuid NOT NULL, environment text NOT NULL CHECK(environment IN ('test','live')),
  installation_id text NOT NULL, mutex boolean NOT NULL DEFAULT false CHECK(mutex=false), PRIMARY KEY(project_id,environment)
);
CREATE TABLE privacy_requests (
  id uuid PRIMARY KEY, project_id uuid NOT NULL, environment text NOT NULL, customer_id uuid NOT NULL,
  action text NOT NULL CHECK(action IN ('access','correct','erase','hold','release')),
  requester_id uuid NOT NULL, operator_id uuid NOT NULL, jurisdiction text NOT NULL,
  due_at timestamptz NOT NULL, reviewer_id uuid NOT NULL,
  copy_refs jsonb NOT NULL, recipient_refs jsonb NOT NULL, exception_refs jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  export_facts jsonb,
  outcome text NOT NULL CHECK(outcome IN ('pending','handed_off','corrected','appended','held','scrubbed','released')),
  FOREIGN KEY(project_id,environment,customer_id) REFERENCES customers(project_id,environment,id)
);
CREATE TABLE privacy_holds (
  id uuid PRIMARY KEY, project_id uuid NOT NULL, environment text NOT NULL,
  record_kind text NOT NULL CHECK(record_kind IN ('capability','session','network','cache','diagnostic','contact')),
  record_id uuid NOT NULL, owner_id uuid NOT NULL, reason_ref uuid NOT NULL,
  review_at timestamptz NOT NULL, released_at timestamptz, released_by uuid,
  CHECK((released_at IS NULL)=(released_by IS NULL)),
  FOREIGN KEY(project_id,environment) REFERENCES privacy_scopes(project_id,environment)
);
CREATE TABLE privacy_retries (
  project_id uuid NOT NULL, environment text NOT NULL, record_kind text NOT NULL, record_id uuid NOT NULL,
  next_at timestamptz NOT NULL, failures integer NOT NULL CHECK(failures>0),
  PRIMARY KEY(project_id,environment,record_kind,record_id)
);
CREATE TABLE privacy_diagnostics (
  id uuid PRIMARY KEY, project_id uuid NOT NULL, environment text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), expires_at timestamptz NOT NULL,
  approval_ref uuid NOT NULL, ciphertext bytea NOT NULL,
  CHECK(expires_at<=created_at+interval '30 days'),
  FOREIGN KEY(project_id,environment) REFERENCES privacy_scopes(project_id,environment)
);
CREATE TABLE privacy_corrections (
  request_id uuid PRIMARY KEY REFERENCES privacy_requests(id), payment_id uuid NOT NULL, evidence_ref uuid NOT NULL
);
