import assert from "node:assert/strict";

/** The installed runtime probe is a denial reproduction, not a settlement test.
 * Do not manufacture a positive result from a local synthetic or unavailable route.
 * A future independently reviewed full positive lane must provide its own oracle. */
export function requirePositiveDeployedStart(stdout, runtime, verifyRecovery) {
  const receipts = String(stdout).split("\n").flatMap(line=>{
    try {return [JSON.parse(line)];} catch {return [];}
  }).filter(r=>r?.fixture==="deployed-positive-start-probe");
  assert.equal(receipts.length,1,"required deployed start observation missing/ambiguous");
  const r=receipts[0];
  assert.equal(r.runtime,runtime,"positive start observation runtime mismatch");
  assert.equal(r.framework,"next-deployed");
  assert.equal(r.posture,"deployed/test");
  assert.equal(r.presentationStatus,200,`positive deployed presentation failed: observed HTTP ${r.presentationStatus}; protected POST ${r.startStatus}; provider sends ${r.providerSends}`);
  assert.equal(r.startStatus,303,"protected deployed start did not issue a qualified redirect");
  assert.equal(r.providerSends,1,"one and only one first provider send required");
  // A future reviewed actual DB/provider oracle must be supplied by the harness.
  // A marker or fabricated count in child output cannot substitute for it.
  assert.equal(typeof verifyRecovery,"function","full independent positive recovery and financial oracle not installed");
  assert.equal(verifyRecovery(),"verified","independent positive recovery and financial oracle failed");
}
