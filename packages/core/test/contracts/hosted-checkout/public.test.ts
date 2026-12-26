import { expect,test } from "vitest";
import { createPay,type PayConfig } from "@rooqx-pay/core";
import { randomBytes } from "node:crypto";
test("packed public checkout API remains disabled without explicit installation; invalid binding denies startup",async()=>{
  const c:PayConfig={environment:"test",deployment:"local",database:"postgres://localhost:5432/synthetic",
    projectId:"01900000-0000-7000-8000-000000000001",privacy:{installationId:"test-install",readinessNonce:"01900000-0000-7000-8000-000000000002"},
    authorize:()=>null,appOrigin:"https://shop.example",allowedDestinations:["/ok","/cancel"],
    security:{checkoutSigningKey:randomBytes(32),tempDataEncryptionKey:randomBytes(32)}};
  const pay=createPay(c);
  try{
    const token=Buffer.alloc(32,7).toString("base64url");
    expect((await pay.nextHandler().GET(new Request(c.appOrigin+"/api/pay/checkout/"+token))).status).toBe(503);
    await expect(pay.checkout.presentation(token)).rejects.toMatchObject({code:"UNSUPPORTED_CAPABILITY"});
  }finally{await pay.close();}
  expect(()=>createPay({...c,checkoutStart:{kind:"synthetic-checkout-v1"} as never})).toThrow();
});
