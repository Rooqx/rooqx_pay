import { expect, test } from "vitest";
import { validateTerms, type ApprovedTerms } from "../../../../src/domain/checkout/orders";

test("approved amounts, currency, mode and canonical terms are bound to the revision hash", () => {
  const snapshot: ApprovedTerms = {mode: "payment", amountMinor: 100n, currency: "USD", terms: {features:["download"], productRef:"sku"}};
  expect(validateTerms(snapshot).hash).toBe(validateTerms({...snapshot, terms:{productRef:"sku", features:["download"]}}).hash);
  expect(validateTerms(snapshot).hash).not.toBe(validateTerms({...snapshot, amountMinor:101n}).hash);
  expect(validateTerms(snapshot).hash).not.toBe(validateTerms({...snapshot, currency:"EUR"}).hash);
  expect(() => validateTerms({...snapshot, amountMinor:0n})).toThrow();
  expect(() => validateTerms({...snapshot, terms:{features:["download","download"]}})).toThrow();
});
test("store quote is recomputed in exact integers and invalid allocations are rejected", () => {
  const snapshot: ApprovedTerms = {mode:"payment", currency:"USD", amountMinor:7400n, terms:{
    lineItems:[
      {lineId:"shirts", sku:"shirt", quantity:2, unitAmountMinor:"2500", discountMinor:"500", taxMinor:"450"},
      {lineId:"book", sku:"book", quantity:1, unitAmountMinor:"1500", discountMinor:"0", taxMinor:"150"}
    ],
    shippingMinor:"800", shippingTaxMinor:"0"
  }};
  expect(validateTerms(snapshot).hash).toMatch(/^[a-f0-9]{64}$/);
  expect(() => validateTerms({...snapshot, amountMinor:7399n})).toThrow();
  expect(() => validateTerms({...snapshot, terms:{...snapshot.terms, shippingMinor:"-1"}})).toThrow();
});
test("credit grants specify positive exact units and a UTC expiry if present", () => {
  const snapshot: ApprovedTerms = {mode:"credits", currency:"USD", amountMinor:100n, terms:{units:"9007199254740993"}};
  expect(validateTerms(snapshot).json).toContain("9007199254740993");
  expect(() => validateTerms({...snapshot, terms:{units:250}})).toThrow();
  expect(() => validateTerms({...snapshot, terms:{units:"0"}})).toThrow();
  expect(() => validateTerms({...snapshot, terms:{units:"250", expiresAt:"not a date"}})).toThrow();
});

test("C5: immutable terms admit only purpose-specific opaque keys and quote allocations", () => {
  const payment: ApprovedTerms = {mode:"payment",currency:"USD",amountMinor:100n,terms:{
    productRef:"sku",productRevision:2,quoteDigest:"digest-1",quoteVersion:1,reservationId:"stock-1",
    policyRef:"policy-2",fulfillmentPolicyRef:"policy-3",features:["download"],
    lineItems:[{lineId:"line-1",sku:"sku",quantity:1,unitAmountMinor:"100",discountMinor:"0",taxMinor:"0"}],
    allocationVersion:1,shippingMinor:"0",shippingTaxMinor:"0"
  }};
  expect(validateTerms(payment).json).toContain("stock-1");
  for (const terms of [
    {...payment.terms,email:"synthetic@example.invalid"},
    {...payment.terms,shippingAddress:{city:"Example"}},
    {...payment.terms,productRef:"synthetic@example.invalid"},
    {...payment.terms,features:["synthetic@example.invalid"]},
    {...payment.terms,lineItems:[{lineId:"line-1",sku:"sku",quantity:1,unitAmountMinor:"100",
      discountMinor:"0",taxMinor:"0",shippingAddress:{city:"Example"}}]}
  ]) expect(() => validateTerms({...payment,terms})).toThrow();
  const credit: ApprovedTerms = {mode:"credits",amountMinor:100n,currency:"USD",terms:{
    packId:"pack",packRevision:2,units:"250",expiresAt:"2027-01-01T00:00:00.000Z",reverseUnits:true,policyRef:"p-1"
  }};
  expect(validateTerms(credit).json).toContain('"reverseUnits":true');
  expect(() => validateTerms({...credit,terms:{...credit.terms,contact:{email:"synthetic@example.invalid"}}})).toThrow();
  const subscription: ApprovedTerms = {mode:"subscription",amountMinor:100n,currency:"USD",terms:{
    planId:"plan",planRevisionId:"plan-v2",planRevision:2,billingInterval:"month",features:["access"],trialDays:7
  }};
  expect(validateTerms(subscription).json).toContain('"planRevision":2');
  expect(() => validateTerms({...subscription,terms:{...subscription.terms,metadata:{email:"synthetic@example.invalid"}}})).toThrow();
});
