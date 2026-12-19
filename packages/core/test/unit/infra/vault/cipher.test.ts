import { describe, expect, it, vi } from "vitest";
import { parseEncryptionKeys } from "../../../../src/foundation/config";
import { sealSecret, useSecret, type SecretContext, type VaultAuthority } from "../../../../src/infra/vault/cipher";

// Only the random source is controlled for the forced-collision test; HKDF and GCM stay real.
const nonceSource = vi.hoisted(() => ({fixed: undefined as Buffer | undefined}));
vi.mock("node:crypto", async importOriginal => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {...actual, randomBytes: (size:number) => nonceSource.fixed && size === 12
    ? Buffer.from(nonceSource.fixed) : actual.randomBytes(size)};
});
const encoded = (n: number) => Buffer.alloc(32, n).toString("base64");
const config = parseEncryptionKeys({ENCRYPTION_KEYS: `2:${encoded(2)},1:${encoded(1)}`});
const salt = Buffer.alloc(32, 3);
const context: SecretContext = {app:"synthetic-app", projectId:"project", environment:"test", provider:"stripe", merchantRef:"merchant", accountId:"account", secretId:"secret", purpose:"api", credentialVersion:1};
const clear = Buffer.from("synthetic fixture");
function authority() {
  const burned = new Set<string>();
  const keys = new Set<string>();
  const a: VaultAuthority = {
    masterStatus: () => "active",
    allowsSecret: () => true,
    reserveNonce: async (fingerprint, nonce) => {
      keys.add(fingerprint);
      const token = fingerprint + nonce.toString("hex");
      if (burned.has(token)) return false;
      burned.add(token);
      return true;
    }
  };
  return {a, burned, keys};
}
describe("vault authenticated context and key authority", () => {
  it("seals fresh nonces across modes, versions and retries with a shared effective-key reservation", async () => {
    const {a, burned, keys} = authority();
    const boxes = await Promise.all([context, {...context, environment:"live" as const}, {...context, credentialVersion:2}, context].map(c => sealSecret(config,salt,c,clear,a)));
    expect(new Set(boxes.map(b=>b.nonce.toString("hex"))).size).toBe(4);
    expect(burned.size).toBe(4);
    expect(keys.size).toBe(1);
    expect(boxes.every(b=>b.tag.length===16 && b.keyVersion===2 && !b.ciphertext.equals(clear))).toBe(true);
    await expect(sealSecret(config,salt,context,clear,{...a,reserveNonce:async()=>false})).rejects.toMatchObject({code:"UNSUPPORTED_CAPABILITY"});
  });
  it("authenticates before consumption and wipes the borrowed buffer", async () => {
    const {a} = authority();
    const box = await sealSecret(config,salt,context,clear,a);
    let borrowed: Buffer | undefined;
    expect(useSecret(config,salt,context,box,a,b=>{expect(b.equals(clear)).toBe(true); borrowed=b;})).toBeUndefined();
    expect(borrowed?.equals(Buffer.alloc(clear.length))).toBe(true);
  });
  it("rejects every context substitution, wrong key and tampering without calling consumer", async () => {
    const {a} = authority();
    const box = await sealSecret(config,salt,context,clear,a);
    let calls = 0;
    const consume = () => {calls++;};
    const fields = [{app:"other"},{projectId:"other"},{environment:"live" as const},{provider:"paystack" as const},{merchantRef:"other"},{accountId:"other"},{secretId:"other"},{purpose:"signing" as const},{credentialVersion:2}];
    for (const change of fields) expect(()=>useSecret(config,salt,{...context,...change},box,a,consume)).toThrow();
    for (const field of ["ciphertext","tag","nonce"] as const) {
      const bytes=Buffer.from(box[field]); bytes[0]=bytes[0]! ^ 1;
      expect(()=>useSecret(config,salt,context,{...box,[field]:bytes},a,consume)).toThrow();
    }
    expect(()=>useSecret(config,salt,context,{...box,keyVersion:1},a,consume)).toThrow();
    const wrong = parseEncryptionKeys({ENCRYPTION_KEYS:`2:${encoded(7)}`});
    expect(()=>useSecret(wrong,salt,context,box,a,consume)).toThrow();
    expect(calls).toBe(0);
  });
  it("distinguishes planned retirement from compromise and refuses restored revoked credentials", async () => {
    const {a} = authority();
    const old = parseEncryptionKeys({ENCRYPTION_KEYS:`1:${encoded(1)}`});
    const box = await sealSecret(old,salt,context,clear,a);
    const retired: VaultAuthority = {...a,masterStatus:v=>v===1?"retired":"active"};
    useSecret(config,salt,context,box,retired,b=>expect(b.equals(clear)).toBe(true));
    await expect(sealSecret(old,salt,context,clear,retired)).rejects.toThrow();
    expect(()=>useSecret(config,salt,context,box,{...a,masterStatus:()=>"compromised"},()=>{throw new Error("not called");})).toThrow();
    expect(()=>useSecret(config,salt,context,box,{...a,allowsSecret:()=>false},()=>{throw new Error("not called");})).toThrow();
  });
});

it("burns a forced duplicate across environments, retries and relabelled identical key material", async () => {
  const {a,burned}=authority();
  nonceSource.fixed=Buffer.alloc(12,9);
  try {
    await sealSecret(config,salt,context,clear,a);
    await expect(sealSecret(config,salt,{...context,environment:"live"},clear,a)).rejects.toThrow();
    await expect(sealSecret(config,salt,{...context,credentialVersion:2},clear,a)).rejects.toThrow();
    const relabelled=parseEncryptionKeys({ENCRYPTION_KEYS:`3:${encoded(2)}`});
    await expect(sealSecret(relabelled,salt,context,clear,a)).rejects.toThrow();
    expect(burned.size).toBe(1);
    // Different purposes have distinct effective keys; the same nonce is not a collision there.
    await expect(sealSecret(config,salt,{...context,purpose:"signing"},clear,a)).resolves.toMatchObject({keyVersion:2});
    expect(burned.size).toBe(2);
  } finally {nonceSource.fixed=undefined;}
});
