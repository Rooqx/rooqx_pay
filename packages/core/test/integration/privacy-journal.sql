-- Install only in the independent, protected journal database/schema.
CREATE TABLE privacy_journal_scopes (installation_id text NOT NULL, project_id uuid NOT NULL, environment text NOT NULL CHECK(environment IN ('test','live')), PRIMARY KEY(installation_id,project_id,environment));
CREATE TABLE privacy_suppressions (
  installation_id text NOT NULL, project_id uuid NOT NULL,
  environment text NOT NULL CHECK(environment IN ('test','live')), customer_id uuid NOT NULL,
  request_id uuid PRIMARY KEY, approval jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(installation_id,project_id,environment) REFERENCES privacy_journal_scopes,
  -- CHECK alone accepts UNKNOWN; IS TRUE rejects missing keys as well as JSON null and mismatches.
  CONSTRAINT privacy_suppression_identity CHECK ((
    jsonb_typeof(approval)='object'
    AND approval->'installationId'=to_jsonb(installation_id)
    AND approval->'projectId'=to_jsonb(project_id)
    AND approval->'environment'=to_jsonb(environment)
    AND approval->'customerId'=to_jsonb(customer_id)
    AND approval->'requestId'=to_jsonb(request_id)
  ) IS TRUE)
);
