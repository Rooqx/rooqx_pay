import { expect, test } from "vitest";
import { allocateItems, normalizeItems } from "../../../../src/domain/refunds/items";

const terms = {lineItems:[
  {lineId:"shirt",quantity:2,unitAmountMinor:"2500",discountMinor:"500",taxMinor:"450"},
  {lineId:"book",quantity:1,unitAmountMinor:"1500",discountMinor:"0",taxMinor:"150"}
],shippingMinor:"800",shippingTaxMinor:"0"};
test("ECO-05 example out of order with explicit shipping",()=>{
  const book=allocateItems(terms,7400n,[],normalizeItems([{lineId:"book",quantity:1}]),0n,0n);
  expect(book.amount).toBe(1650n);
  const shirt=allocateItems(terms,7400n,[{status:"succeeded",allocation:book.allocation,amount_minor:"1650"}],normalizeItems([{lineId:"shirt",quantity:1}]),0n,0n);
  expect(shirt.amount).toBe(2475n);
  const last=allocateItems(terms,7400n,[{status:"succeeded",allocation:book.allocation,amount_minor:"1650"},{status:"succeeded",allocation:shirt.allocation,amount_minor:"2475"}],normalizeItems([{lineId:"shirt",quantity:1}]),800n,0n);
  expect(last.amount).toBe(3275n);
});
test("overlapping pending quantity blocks; definitive rejection rebuilds and final residual is exact",()=>{
  const quote={lineItems:[{lineId:"a",quantity:3,unitAmountMinor:"10",discountMinor:"2",taxMinor:"2"}],shippingMinor:"0",shippingTaxMinor:"0"};
  const one=allocateItems(quote,30n,[],normalizeItems([{lineId:"a",quantity:1}]),0n,0n);
  expect(one.allocation.lines[0]).toMatchObject({discountMinor:"0",taxMinor:"0"});
  const history={allocation:one.allocation,amount_minor:"10"};
  expect(()=>allocateItems(quote,30n,[{...history,status:"pending"}],normalizeItems([{lineId:"a",quantity:1}]),0n,0n)).toThrow();
  expect(allocateItems(quote,30n,[{...history,status:"failed"}],normalizeItems([{lineId:"a",quantity:3}]),0n,0n).amount).toBe(30n);
  const rest=allocateItems(quote,30n,[{...history,status:"succeeded"}],normalizeItems([{lineId:"a",quantity:2}]),0n,0n);
  expect(rest.allocation.lines[0]).toMatchObject({discountMinor:"2",taxMinor:"2"});
});
test("duplicate lines, unallocated money history and shipping overflow fail closed",()=>{
  expect(()=>normalizeItems([{lineId:"a",quantity:1},{lineId:"a",quantity:1}])).toThrow();
  expect(()=>allocateItems(terms,7400n,[{status:"succeeded",allocation:null,amount_minor:"1"}],normalizeItems([{lineId:"book",quantity:1}]),0n,0n)).toThrow();
  expect(()=>allocateItems(terms,7400n,[],normalizeItems([{lineId:"book",quantity:1}]),801n,0n)).toThrow();
});
