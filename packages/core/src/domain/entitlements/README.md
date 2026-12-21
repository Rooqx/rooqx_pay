# domain/entitlements

Internal local access decisions, not a public SDK. Call `check(db, owner, featureKey)`
or `list(db, owner)` only after authenticating and authorizing the exact
`CustomerRef` in the host. No identity is created by a read. A rejected operation
is not permission to use an earlier positive decision.

Both operations acquire their serializable snapshot with the initial
`clock_timestamp()::text` SELECT, before any customer row lock can wait.
Every eligibility comparison uses that attempt's database instant. A delayed
read cannot combine old subscription state with a later prepaid period; a
confirmed serialization retry takes a fresh snapshot and instant. The customer
lock still serializes repair scheduling. The union is per source, sorted and
deduplicated. One-time grants are bound to their original receipt and payment;
trials use their saved feature snapshot;
paid and grace coverage use the effective immutable plan revision. Credit units
are exact bigint and never imply a feature. No provider calls, receipts, grants,
or money movements occur. Missing required dates schedule the existing
subscription repair queue; an already scheduled repair is not reset on every
read.

The credit owner currently has no current-balance-at-existing-instant operation.
The scoped query uses the same F06 eligibility predicate and is regression
checked against the existing balance operation. A future credit-owner change
can extract that predicate into a reusable transaction helper without changing
the entitlement contract.
