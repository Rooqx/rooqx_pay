// Loaded only from the private integration fixture. Never shipped.
// The owner injects the installed service in this dedicated process.
if (process.env.NODE_ENV !== "test" || !globalThis.rqxp042RecoveryInstallation) throw Error("test installation only");
export const installation=globalThis.rqxp042RecoveryInstallation;
