# domain/customers

Internal customer mirror. The host authenticates and authorizes a particular
customer identity and installation/mode **before** entering its transaction.
Pass the requested selector separately from the trusted authorization.
`resolveCustomer` returns a scoped UUID, not contact information. External
IDs are opaque, exact, scoped identifiers. No email lookup or merge is
performed. Contact collection, encryption and privacy holds remain with
the later authorized interface/privacy workflow.

Use the existing READ COMMITTED transaction helper. The scoped external-ID
unique index decides competing mirrors; a subsequent statement reads the
winner. Provider links lock the customer and check the verified account,
then insert once and compare the actual winner; different remote IDs or a
remote ID already linked to another customer fail. The provider proof is
server-owned and must bind the exact customer, mode, merchant and remote ID.
Obtain provider or independent operator proof outside the transaction; never
construct it from client metadata. No network or payment mutation here.

`historicalPaymentBinding` reads the original account from an authorized
customer's payment. The caller owns authorization of the operation and uses
the returned binding for credential selection; new routing cannot change it.
