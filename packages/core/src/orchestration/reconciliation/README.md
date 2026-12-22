# orchestration/reconciliation

Slice 3: election, leases and reconciliation.

The internal runtime composes a host-qualified provider-only case-history reader
with Task 030's transaction-bound financial import and claim operations. A
qualified reader must verify current credential evidence and support a stable
bounded listing snapshot; the runtime stores its fixed boundary with the opaque
cursor, never forwards the internal envelope, and checks current scoped credential
metadata before/after reads. No real provider is enabled. Existing trusted fixture
importers remain for earlier regression coverage, not provider qualification.
Unclaimed existing transitions defer to case-specific reads; contrary evidence
for a terminal case records an assigned account gap rather than reopening it.
The scoped sweep stores successful measurements with the migration-002 store;
heartbeat success and measurement age/availability are distinct.
