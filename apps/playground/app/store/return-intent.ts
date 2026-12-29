// Browser-safe DTOs and intent lifecycle. IDs are correlation keys, not authority.
// The server owns each generation and every financial allocation.
export type ReturnTerms = { items: { lineId: string; quantity: number }[]; shippingMinor: number };
export type ReturnTicket = { id: string; previousId: string | null };
export type ReturnIntent = ReturnTicket & ReturnTerms & { orderId: string };
export type RecordedReturn = ReturnTicket & ReturnTerms & { amount: number; state: string; canCheck: boolean };
export type ReturnBook = {
  rows: RecordedReturn[];
  remaining: { lineId: string; quantity: number }[];
  shippingMinor: number;
  review: boolean;
  next: ReturnTicket | null;
};

export function sameTerms(a: ReturnTerms, b: ReturnTerms) {
  const ordered = (t: ReturnTerms) => [...t.items].sort((x,y)=>x.lineId.localeCompare(y.lineId));
  const x=ordered(a),y=ordered(b);
  return a.shippingMinor===b.shippingMinor&&x.length===y.length&&x.every((v,i)=>v.lineId===y[i]?.lineId&&v.quantity===y[i]?.quantity);
}

export function createIntent(orderId: string, ticket: ReturnTicket, book: ReturnBook, terms: ReturnTerms): ReturnIntent {
  if (!book.next || ticket.id!==book.next.id || ticket.previousId!==book.next.previousId ||
      terms.items.length!==1 || !Number.isSafeInteger(terms.items[0]?.quantity) ||
      terms.items[0]!.quantity<1 || terms.items[0]!.quantity>(book.remaining.find(l=>l.lineId===terms.items[0]!.lineId)?.quantity??0) ||
      ![0,book.shippingMinor].includes(terms.shippingMinor)) throw Error("Return availability changed. Reload the recorded order.");
  return {orderId,...ticket,items:terms.items.map(i=>({...i})),shippingMinor:terms.shippingMinor};
}

export type Reconciliation =
  | {kind:"none"}
  | {kind:"retry";intent:ReturnIntent}
  | {kind:"recorded";row:RecordedReturn}
  | {kind:"conflict";row:RecordedReturn}
  | {kind:"blocked"};

export function reconcileIntent(orderId:string, book:ReturnBook, pending:ReturnIntent|null):Reconciliation {
  if(!pending)return {kind:"none"};
  if(pending.orderId!==orderId)return {kind:"blocked"};
  const row=book.rows.find(r=>r.id===pending.id);
  if(row)return {kind:row.previousId===pending.previousId&&sameTerms(row,pending)?"recorded":"conflict",row};
  if(!book.review&&book.next?.id===pending.id&&book.next.previousId===pending.previousId)return {kind:"retry",intent:pending};
  return {kind:"blocked"};
}

export function storageKey(orderId:string){return "rqxp042-return-v2:"+orderId;}
type StorageLike=Pick<Storage,"getItem"|"setItem"|"removeItem">;
export function readIntent(storage:StorageLike,orderId:string):ReturnIntent|null {
  const raw=storage.getItem(storageKey(orderId));
  if(raw===null)return null;
  const saved=JSON.parse(raw) as ReturnIntent;
  const exact=(v:object,keys:string)=>Object.keys(v).sort().join(",")===keys;
  if(!saved||typeof saved!=="object"||!exact(saved,"id,items,orderId,previousId,shippingMinor")||saved.orderId!==orderId||
     typeof saved.id!=="string"||!(/^[a-zA-Z0-9_-]{1,100}$/).test(saved.id)||
     (saved.previousId!==null&&(typeof saved.previousId!=="string"||!(/^[a-zA-Z0-9_-]{1,100}$/).test(saved.previousId)))||
     !Number.isSafeInteger(saved.shippingMinor)||saved.shippingMinor<0||!Array.isArray(saved.items)||!saved.items.length||saved.items.length>3||
     saved.items.some(i=>!i||typeof i!=="object"||!exact(i,"lineId,quantity")||typeof i.lineId!=="string"||!Number.isSafeInteger(i.quantity)||i.quantity<1)||
     new Set(saved.items.map(i=>i.lineId)).size!==saved.items.length)throw Error("Stored return intent cannot be reconciled. Do not submit another request.");
  return saved;
}

/** Persist before sending. Never replace an unacknowledged payload. On another
 * tab the persistent key is shared, and the server generation independently
 * fences races even when storage operations overlap. */
export function persistIntent(storage:StorageLike,intent:ReturnIntent):ReturnIntent {
  const prior=readIntent(storage,intent.orderId);
  if(prior&&(prior.id!==intent.id||prior.previousId!==intent.previousId||!sameTerms(prior,intent)))throw Error("Another return request is recorded in this browser. Reload before proceeding.");
  storage.setItem(storageKey(intent.orderId),JSON.stringify(intent));
  return intent;
}

/** Clear only following authenticated reconciliation, never on timeout.
 * A competing payload needs explicit acknowledgment of the actual record. */
export function acknowledgeIntent(storage:StorageLike,orderId:string,book:ReturnBook,allowConflict=false) {
  const saved=readIntent(storage,orderId);
  const state=reconcileIntent(orderId,book,saved);
  if(state.kind==="none")return;
  if(state.kind!=="recorded"&&!(allowConflict&&state.kind==="conflict"))throw Error("The prior request remains unresolved.");
  storage.removeItem(storageKey(orderId));
}

export function intentForRow(orderId:string,row:RecordedReturn):ReturnIntent {
  return {orderId,id:row.id,previousId:row.previousId,items:row.items.map(i=>({...i})),shippingMinor:row.shippingMinor};
}
