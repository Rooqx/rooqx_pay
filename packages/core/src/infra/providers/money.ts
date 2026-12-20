import { RooqxError } from "../../foundation/errors";
import type { ProviderId } from "../../foundation/errors";
import { assertPositivePrincipalMinor, createCanonicalMoney, formatMinorUnitsToMajor,
  parseMajorUnitsToMinor, parseMinorUnitsString, scaleCanonicalToWireMinor,
  unscaleWireMinorToCanonical } from "../../foundation/money";
import type { CanonicalMoney, SupportedCurrency } from "../../foundation/money";

/** Endpoint family controls the provider wire scale and limits. */
export type MoneyEndpoint = "checkout" | "refund" | "plan";

function scale(provider: ProviderId, currency: SupportedCurrency): number {
  return (provider === "stripe" && (currency === "ISK" || currency === "UGX")) ||
    (provider === "paystack" && currency === "XOF") ? 2 : 0;
}

/** Encode canonical principal into exact endpoint wire digits, independent of merchant eligibility. */
export function encodeProviderAmount(provider: ProviderId, endpoint: MoneyEndpoint, amount: CanonicalMoney): string {
  assertPositivePrincipalMinor(amount.amountMinor);
  if (provider === "flutterwave") {
    const major = formatMinorUnitsToMajor(amount.amountMinor, amount.currency);
    const whole = major.replace(/\.0+$/, "");
    // V3 endpoints document integer amounts. Fractional support needs endpoint-specific sandbox proof.
    if (!/^[0-9]+$/.test(whole) || BigInt(whole) > 2_147_483_647n ||
      (endpoint === "refund" && ((amount.currency === "NGN" && BigInt(whole) < 100n) ||
        (amount.currency === "KES" && BigInt(whole) < 10n)))) throw new RooqxError("UNSUPPORTED_CAPABILITY");
    return whole;
  }
  const wire = scaleCanonicalToWireMinor(amount, scale(provider, amount.currency)).wireAmountMinor;
  // Conservative common Stripe bound; narrower currency/account limits belong to the manifest.
  const max = provider === "stripe" ? 99_999_999n : BigInt(Number.MAX_SAFE_INTEGER);
  if (wire > max) throw new RooqxError("UNSUPPORTED_CAPABILITY");
  return wire.toString();
}

/** Decode exact wire principal and reject non-divisible inverses or unproven fractions. */
export function decodeProviderAmount(provider: ProviderId, endpoint: MoneyEndpoint, currency: SupportedCurrency, wire: string): CanonicalMoney {
  const money = provider === "flutterwave"
    ? createCanonicalMoney(parseMajorUnitsToMinor(wire, currency), currency)
    : unscaleWireMinorToCanonical({ currency, wireAmountMinor: parseMinorUnitsString(wire), extraScaleDecimals: scale(provider, currency) });
  if (encodeProviderAmount(provider, endpoint, money) !== wire) throw new RooqxError("VALIDATION_ERROR");
  return money;
}

/** Net principal is only meaningful when fee currency matches; retain other fees separately. */
export function sameCurrencyNet(principal: CanonicalMoney, fee: CanonicalMoney): CanonicalMoney | undefined {
  if (fee.currency !== principal.currency) return undefined;
  if (fee.amountMinor < 0n || fee.amountMinor > principal.amountMinor) throw new RooqxError("VALIDATION_ERROR");
  return createCanonicalMoney(principal.amountMinor - fee.amountMinor, principal.currency);
}
