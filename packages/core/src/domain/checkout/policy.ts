/** Checkout validity is half-open, independent of evidence about funds. */
export function canStart(state: string, expiry: Date, now: Date): boolean {
  return state === "open" && now.getTime() < expiry.getTime();
}

/** A usable redirect must satisfy both the presentation and provider expiry. */
export function canRedirect(state: string, expiry: Date, attemptState: string,
  redirectExpiry: Date | null, now: Date): boolean {
  return canStart(state, expiry, now) && attemptState === "usable" &&
    redirectExpiry !== null && now.getTime() < redirectExpiry.getTime();
}
