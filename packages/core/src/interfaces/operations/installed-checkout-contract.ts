import type { InstalledHostSources } from "./installed-host";
import type { RightsVerifier } from "../../orchestration/privacy/rights";
import type { ProtectedExport } from "../../orchestration/privacy/service";
import type { HookHandler } from "../../orchestration/hooks";
/** Provisioned only in the separate installation owner process. No provider
 * transport override or caller-provided recovery callback. The independent
 * control store approves each checkout and actual credential/key digests. */
export interface InstalledCheckoutSource {
  readonly catalog:InstalledHostSources["catalog"];readonly attest:InstalledHostSources["attest"];
  readonly projectId:string;readonly installationId:string;readonly readinessNonce:string;
  readonly appOrigin:string;readonly allowedDestinations:readonly string[];
  readonly checkoutSigningKey:Uint8Array;readonly tempDataEncryptionKey:Uint8Array;
  readonly apiSecretFile:string;readonly signingSecretFile:string;
  readonly privacy:{workerConnectionUrl:string;operatorConnectionUrl:string;operatorRole:string;
    journalConnectionUrl:string;journalRole:string;journalSchema:string;
    verify:RightsVerifier;deliver:ProtectedExport};
  readonly recipient:HookHandler;
}
