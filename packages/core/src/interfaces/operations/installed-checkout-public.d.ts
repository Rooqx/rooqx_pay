import type { OperationsEndpoint,CheckoutSocketAccess } from "./local-transport";
import type { AuthorityStorePaths } from "../../infra/database/operations-authority";
import type { InstalledHostSources } from "./installed-host";
import type { InstalledCheckoutSource } from "./installed-checkout-contract";
export type InstalledCheckoutProvision=Readonly<{kind:"checkout-offline-v1";access:CheckoutSocketAccess}>;
/** Preserve the existing installed operations owner signature exactly. */
export declare function startInstalledOperationsHost(endpoint:OperationsEndpoint,paths:AuthorityStorePaths,sources:Omit<InstalledHostSources,"database">):Promise<{close():Promise<void>}>;
/** Explicit separate offline checkout owner provisioning, not an operation request. */
export declare function startInstalledOperationsHost(endpoint:OperationsEndpoint,selection:InstalledCheckoutProvision,paths:AuthorityStorePaths,source:InstalledCheckoutSource):Promise<{close():Promise<void>}>;
