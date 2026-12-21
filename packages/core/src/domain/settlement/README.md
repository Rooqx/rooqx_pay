# domain/settlement

Slice 1: single settlement coordinator. Keep payment success and checkout fulfilment writes inside this directory; only index.ts is public to other modules.

`settleObservation` retains the checkout route. `settleOccurrenceObservation` is restricted to an existing sessionless subscription attempt with a verified invoice association and explicit local occurrence, subscription and plan revision IDs. Both routes use the customer/order, payment and attempt lock order and the same capture identity, fencing, facts and review logic. The billing owner invokes this operation through `settleBillingAttempt` and projects collection in the same caller-owned transaction. Neither route authorizes subscription dispatch or grants subscription coverage. No provider calls inside the transaction.
