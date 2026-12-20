import type { Capability, ProviderOperation, ProviderEndpoint } from "../contract";

/** Local schema snapshot, not an invented provider version header. */
export const API_VERSION = "2026-12-20";
export const WEBHOOK_VERSION = "paystack-signature-v1";
export const LEGACY_WEBHOOK_VERSION = "paystack-legacy";
export const endpoints: Partial<Record<ProviderOperation, ProviderEndpoint>> = {
  initializeCheckout: { method: "POST", path: "/transaction/initialize" },
  verifyPayment: { method: "GET", path: "/transaction/verify/:id" },
  createRefund: { method: "POST", path: "/refund" },
  getRefund: { method: "GET", path: "/refund" },
  retryRefund: { method: "POST", path: "/refund/retry_with_customer_details/:id" },
  listBanks: { method: "GET", path: "/bank" },
  listAdjustments: { method: "GET", path: "/dispute" },
  syncPlan: { method: "POST", path: "/plan" },
  getSubscription: { method: "GET", path: "/subscription/:id" },
  cancelSubscription: { method: "POST", path: "/subscription/disable" }
};
const markets: Record<string, readonly string[]> = { NG: ["NGN", "USD"], GH: ["GHS"], ZA: ["ZAR"], KE: ["KES", "USD"], CI: ["XOF"] };
const minimum: Record<string, bigint> = { NGN: 5000n, USD: 200n, GHS: 10n, ZAR: 100n, KES: 300n, XOF: 1n };

/** Intersect externally verified merchant grants with the documented, implemented rail surface.
 * No grant is inferred from currency or key prefix. USD needs explicit merchant approval.
 */
export function admittedCapability(c: Capability): boolean {
  const endpoint = endpoints[c.operation];
  const recurring = ["syncPlan", "getSubscription", "cancelSubscription"].includes(c.operation);
  return !!endpoint && c.apiVersion === API_VERSION && !!markets[c.region]?.includes(c.currency) &&
    (c.method === "card" ||
      (c.method === "bank_transfer" && c.region === "NG" && c.currency === "NGN") ||
      (c.method === "mobile_money" && (({ GH: "GHS", KE: "KES", CI: "XOF" } as Record<string, string>)[c.region] === c.currency)) ||
      (c.method === "direct_debit" && c.region === "NG" && c.currency === "NGN" && c.operation !== "initializeCheckout")) &&
    (!recurring || c.method === "card" || (c.method === "direct_debit" && c.region === "NG")) &&
    (!["retryRefund", "listBanks"].includes(c.operation) || (c.currency === "NGN" && c.region === "NG")) &&
    c.minMinor >= (c.operation === "initializeCheckout" || c.operation === "syncPlan" ? minimum[c.currency]! : 1n) &&
    c.maxMinor >= c.minMinor && c.maxMinor <= BigInt(Number.MAX_SAFE_INTEGER) / (c.currency === "XOF" ? 100n : 1n) &&
    c.endpoints.length === 1 && c.endpoints[0]?.method === endpoint.method && c.endpoints[0]?.path === endpoint.path;
}
