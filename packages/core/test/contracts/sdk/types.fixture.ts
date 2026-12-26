import type { CheckoutInput,TrialStartInput } from "../../../src/types";
const common={customerId:"synthetic",order:{reference:"order",revision:1},successUrl:"/ok",cancelUrl:"/cart"};
const valid:CheckoutInput={...common,mode:"payment",amountMinor:100,currency:"USD"};
const pack:CheckoutInput={...common,mode:"credits",packId:"bundle"};
const subscription:CheckoutInput={...common,mode:"subscription",planId:"pro"};
// @ts-expect-error Pack and ad hoc terms are mutually exclusive.
const badPack:CheckoutInput={...common,mode:"credits",packId:"bundle",amountMinor:100,currency:"USD",creditAmount:2};
// @ts-expect-error Payment cannot carry subscription fields.
const badPayment:CheckoutInput={...common,mode:"payment",amountMinor:100,currency:"USD",planId:"pro"};
// @ts-expect-error Two customer identity sources are ambiguous.
const badIdentity:CheckoutInput={...common,mode:"payment",amountMinor:100,currency:"USD",customer:{externalId:"other",email:"other@example.test"}};
// @ts-expect-error Trial duration is exactly one source.
const badTrial:TrialStartInput={customerId:"synthetic",planId:"pro",days:1,end:new Date()};
void [valid,pack,subscription,badPack,badPayment,badIdentity,badTrial];
// @ts-expect-error Store basket fields are only supported for one-time payment.
const badBasket:CheckoutInput={...common,mode:"credits",packId:"bundle",order:{reference:"order",revision:1,lineItems:[],shippingMinor:0,shippingTaxMinor:0}};
void badBasket;
