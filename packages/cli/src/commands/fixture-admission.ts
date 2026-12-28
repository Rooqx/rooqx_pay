import { createHash } from "node:crypto";

/**
 * Ephemeral one-process control for the one synthetic fixture. This is not
 * the merchant webhook inbox, provider event identity, or payment idempotency.
 * Verify first: an invalid request cannot consume the valid fixture's admission.
 */
export function fixtureAdmission(): (raw:Uint8Array, verified:boolean)=>204|400|409 {
  const accepted=new Set<string>();
  return (raw,verified)=>{
    if(!verified)return 400;
    const digest=createHash("sha256").update(raw).digest("hex");
    if(accepted.has(digest))return 409;
    // The fixture server is deliberately not an arbitrary local intake endpoint.
    // It admits one synthetic body; do not keep an unbounded memory of inputs.
    if(accepted.size!==0)return 400;
    accepted.add(digest);
    return 204;
  };
}
