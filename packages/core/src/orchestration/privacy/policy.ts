/** Record classes have different deletion authority; financial facts never expire by this policy. */
export type RetentionClass = "capability" | "session" | "network" | "cache" | "diagnostic" | "financial" | "contact";

/** Returns the eligible timestamp in milliseconds, or null when no deletion authority exists.
 * Diagnostics require a screened approval expiry; network identifiers require a configured window.
 */
export function retentionDue(kind:RetentionClass,createdAt:number,expiry:number|null,networkWindowMs?:number):number|null {
  if(!Number.isSafeInteger(createdAt) || (expiry!==null && !Number.isSafeInteger(expiry))) return null;
  switch(kind) {
    case "capability": case "session": return expiry;
    case "network":
      return Number.isSafeInteger(networkWindowMs) && networkWindowMs!>=900000 &&
        Number.isSafeInteger(createdAt+networkWindowMs!)?createdAt+networkWindowMs!:null;
    // Commands set cache_until 48 hours after completion, not creation.
    case "cache": return expiry;
    case "diagnostic": {
      if(expiry===null) return null;
      const cap=createdAt+30*24*3600000;
      return Number.isSafeInteger(cap)?Math.min(cap,expiry):null;
    }
    default:return null;
  }
}
