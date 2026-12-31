/** Operator guard for the disposable drill; it accepts no connection or backup from a caller. */
export function assertFreshTarget(args, env) {
  if (args.length || Object.keys(env).some(k =>
    /^(?:DATABASE_URL|RQXP_DATABASE_URL|PGHOST|PGHOSTADDR|PGPORT|PGUSER|PGPASSWORD|PGDATABASE|PGSERVICE|PGSERVICEFILE|PGPASSFILE|PGOPTIONS|RQXP044_(?:SOURCE|TARGET|BACKUP|DATABASE_URL))$/.test(k) && env[k]))
    throw new Error("fixture-only: remove supplied database/backup configuration");
}
const classes = ["privacy","keys","provider","receipts","hooks"];
/** Missing evidence remains an explicit blocker; an omitted field is not an approval. */
export function incomplete(evidence) {
  return classes.filter(k => evidence[k] !== true);
}
/** Only contiguous, independently verified recovery classes may reopen. */
export function reopenOrder(evidence) {
  const result=[];
  for (const k of classes) {
    if (evidence[k] !== true) break;
    result.push(k);
  }
  return result;
}
