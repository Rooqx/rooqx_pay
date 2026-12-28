/** Stable cyclic page over unresolved journal identities. All identities are
 * internal hashes; input order, completed rows and a missing prior cursor do
 * not restart the first page forever. No more than the requested work limit. */
export function nextVaultPage(pending:readonly string[],cursor:string|null,limit:number):string[]{
  if(!Number.isInteger(limit)||limit<1||limit>25||new Set(pending).size!==pending.length||
    pending.some(id=>!/^[a-f0-9]{64}$/.test(id))||cursor!==null&&!/^[a-f0-9]{64}$/.test(cursor))throw Error("invalid vault page");
  const sorted=[...pending].sort(),next=cursor===null?0:sorted.findIndex(id=>id>cursor);
  const start=next<0?0:next;
  return [...sorted.slice(start),...sorted.slice(0,start)].slice(0,limit);
}

/** The assigned worker operates on one account's current-purpose lane.
 * Migration 001 enforces a single current secret per purpose; broader
 * inventories must be declined, not silently truncated. */
export function supportsCurrentVaultInventory(size:number,purposes:number):boolean{
  return Number.isInteger(size)&&size>=0&&Number.isInteger(purposes)&&purposes>=1&&purposes<=4&&size<=purposes;
}
