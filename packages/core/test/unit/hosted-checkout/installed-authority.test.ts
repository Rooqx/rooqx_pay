import { expect,test } from "vitest";
import { parseIntent,parsePayload } from "../../../src/infra/database/operations-protocol";
import { actionPermission,permissions } from "../../../src/infra/database/operations-authority";
import { createPay } from "../../../src";
import { generateUuidV7 as id } from "../../../src/infra/database/uuid";

test("checkout has explicit authenticated permissions and bounded scoped protocol, never operator implicit access",()=>{
  const scope={projectId:id(),installationId:"independent-fixture",readinessNonce:id()};
  const request={action:"checkout.start",...scope,token:"a".repeat(43),presentation:"browser",proof:"9999999999999."+"b".repeat(43)};
  expect(parseIntent(request)).toEqual(request);
  expect(actionPermission("checkout.start" as never)).toBe("checkout:start");
  expect(permissions).toContain("checkout:start");
  for(const bad of [{...request,firstDispatch:true},{...request,projectId:"invalid"},{...request,token:"../unsafe"},
    {...request,proof:"not-authorized"},{...request,credential:"untrusted"}])expect(parseIntent(bad)).toBeNull();
  expect(parsePayload({status:"ok",checkoutStart:{state:"redirect",url:"https://checkout.stripe.com/c/pay/fixture"}},"checkout.start" as never)).not.toBeNull();
  expect(parsePayload({status:"ok",checkoutStart:{state:"redirect",url:"https://other.invalid/"}},"checkout.start" as never)).toBeNull();
});

test("a valid deployed selector still needs its fixed independently provisioned owner",()=>{
  const projectId=id(),privacy={installationId:"missing-"+id(),readinessNonce:id()};
  expect(()=>createPay({projectId,privacy,environment:"test",deployment:"deployed",database:"postgresql://localhost:5432/synthetic",
    appOrigin:"https://merchant.invalid",allowedDestinations:["/ok","/cancel"],authorize:()=>null,
    installedCheckout:{kind:"installed-stripe-checkout-v1",projectId,environment:"test",...privacy}})).toThrow(expect.objectContaining({code:"UNSUPPORTED_CAPABILITY"}));
});


test("public owner host retains legacy runtime export and refuses untagged checkout provision",async()=>{
  // Public host version is injected at package build, not available in raw source.
  const api=await import("@rooqx-pay/core/operations");
  expect(Object.hasOwn(api,"startInstalledCheckoutHost")).toBe(false);
  expect(Object.hasOwn(api,"callInstalledCheckout")).toBe(false);
  const start=api.startInstalledOperationsHost as (...args:unknown[])=>Promise<unknown>;
  const endpoint={version:"unsupported-version"};
  const access={ownerUid:21001,runtimeUid:21002,groupId:21002};
  await expect(start(endpoint,{},{})).rejects.toThrow("installed operations package version mismatch");
  await expect(start(endpoint,access,{},{})).rejects.toThrow("invalid checkout owner provision");
  await expect(start(endpoint,{kind:"checkout-offline-v1",access:{...access,runtimeUid:0}},{},{})).rejects.toThrow("invalid checkout owner provision");
  await expect(start(endpoint,{kind:"checkout-offline-v1",access,extra:true},{},{})).rejects.toThrow("invalid checkout owner provision");
  await expect(start(endpoint,{kind:"checkout-offline-v1",access},{},{})).rejects.toThrow("invalid checkout owner installation");
});
