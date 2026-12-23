-- Proposed owner-only change for existing Correction 01 journal storage.
-- NOT VALID checks all new writes, preserving inconsistent historical rows for investigation.
ALTER TABLE privacy_suppressions ADD CONSTRAINT privacy_suppression_identity CHECK ((
  jsonb_typeof(approval)='object'
  AND approval->'installationId'=to_jsonb(installation_id)
  AND approval->'projectId'=to_jsonb(project_id)
  AND approval->'environment'=to_jsonb(environment)
  AND approval->'customerId'=to_jsonb(customer_id)
  AND approval->'requestId'=to_jsonb(request_id)
) IS TRUE) NOT VALID;
