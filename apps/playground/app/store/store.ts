import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { ReturnBook, ReturnTerms, ReturnTicket, RecordedReturn } from "./return-intent.ts";
import type { CheckoutApproval, CheckoutApprovalLookup, CheckoutInput, Currency, ProviderAccount, Receipt, RefundInput, RefundResult } from "@rooqx-pay/core/types";

export const catalog = [
  { sku: "weekender", title: "The Weekender", description: "A canvas carryall for everyday adventures.", price: 6500, stock: 1, kind: "physical", feature: null, color: "terracotta" },
  { sku: "field-notes", title: "Field Notes", description: "An illustrated digital journal for creative practice.", price: 1500, stock: 100, kind: "digital", feature: "field-notes", color: "sage" },
  { sku: "studio-atlas", title: "Studio Atlas", description: "A downloadable collection of studio guides.", price: 2400, stock: 100, kind: "digital", feature: "studio-atlas", color: "lavender" },
] as const;
export type Presentation = "hosted_page" | "custom" | "redirect";
export type Basket = { sku: string; quantity: number }[];
type Line = { lineId: string; sku: string; quantity: number; unitAmountMinor: number; discountMinor: number; taxMinor: number };
export type Quote = { lines: Line[]; totalMinor: number; shippingMinor: number; shippingTaxMinor: number; currency: Currency; features: string[] };
type Scope = { projectId: string; account: ProviderAccount; origin: string; installationId?: string; readinessNonce?: string };
type Guest = { id: string; expires: number; customer: string | null };
export type Order = { id: string; guest: string; customer: string | null; revision: number; expires: number; state: string; presentation: Presentation; quote: Quote; session: string | null; payment: string | null; receipt: string | null };
type OrderRow = Omit<Order, "quote"> & { quote: string };
type ReturnRow = { id: string; order_id: string; payload: string; amount: number; state: string; refund_id: string | null };
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
// One server-derived, non-authorizing command per order generation. Two tabs
// viewing the same predecessor cannot create two different commands.
const ticketFor = (orderId:string,previousId:string|null):ReturnTicket => ({id:"r_"+digest(JSON.stringify(["rqxp042-return-v2",orderId,previousId])),previousId});
const terminal = (state:string) => state==="succeeded"||state==="failed";
const fail = (code: string): never => { throw Error(code); };
const orderFrom = (r: unknown): Order | null => r ? { ...(r as OrderRow), quote: JSON.parse((r as OrderRow).quote) as Quote } : null;

/** USD cents only. Discount is fixed per eligible line, tax is 10% of net
 * rounded down once per line. Shipping is charged once for physical baskets. */
export function quote(raw: unknown): Quote {
  if (!Array.isArray(raw) || !raw.length || raw.length > catalog.length) return fail("invalid_cart");
  const seen = new Set<string>();
  const lines: Line[] = [];
  const features = new Set<string>();
  let shippingMinor = 0;
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Object.keys(entry).sort().join(",") !== "quantity,sku") return fail("invalid_cart");
    const { sku, quantity } = entry as Basket[number];
    const item = catalog.find(c => c.sku === sku);
    if (!item || seen.has(sku) || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10) return fail("invalid_cart");
    seen.add(sku);
    if (item.kind === "physical") shippingMinor = 800;
    if (item.feature) { features.add(item.feature); features.add("studio-library"); }
    const gross = BigInt(item.price) * BigInt(quantity);
    const discount = sku === "field-notes" ? 101n : 0n;
    const tax = (gross - discount) / 10n;
    lines.push({ lineId: sku, sku, quantity, unitAmountMinor: item.price, discountMinor: Number(discount), taxMinor: Number(tax) });
  }
  lines.sort((a, b) => a.sku.localeCompare(b.sku));
  const total = lines.reduce((sum, l) => sum + BigInt(l.unitAmountMinor) * BigInt(l.quantity) - BigInt(l.discountMinor) + BigInt(l.taxMinor), BigInt(shippingMinor));
  return { lines, currency: "USD", totalMinor: Number(total), shippingMinor, shippingTaxMinor: 0, features: [...features].sort() };
}

/** Calculate the cumulative share, assigning the residual to the last unit. */
export function allocation(line: Line, previous: number, quantity: number): number {
  const q = BigInt(line.quantity);
  const share = (component: number) => BigInt(component) * BigInt(previous + quantity) / q - BigInt(component) * BigInt(previous) / q;
  return Number(BigInt(line.unitAmountMinor) * BigInt(quantity) - share(line.discountMinor) + share(line.taxMinor));
}

const schema = `
CREATE TABLE IF NOT EXISTS installation(id INTEGER PRIMARY KEY CHECK(id=1), scope TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS guest_budget(minute INTEGER PRIMARY KEY, n INTEGER NOT NULL CHECK(n>0));
CREATE TABLE IF NOT EXISTS guests(id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL, customer TEXT UNIQUE);
CREATE TABLE IF NOT EXISTS inventory(sku TEXT PRIMARY KEY, available INTEGER NOT NULL CHECK(available>=0));
CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY, guest TEXT NOT NULL REFERENCES guests(id), customer TEXT, revision INTEGER NOT NULL CHECK(revision=1), expires INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('reserved','released','paid','review')), presentation TEXT NOT NULL, quote TEXT NOT NULL, session TEXT UNIQUE, payment TEXT UNIQUE, receipt TEXT UNIQUE, command TEXT NOT NULL, UNIQUE(guest,command));
CREATE TABLE IF NOT EXISTS links(digest TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id));
CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id), payment TEXT UNIQUE NOT NULL, evidence TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS resolution(id TEXT PRIMARY KEY, order_id TEXT, reason TEXT NOT NULL, evidence TEXT NOT NULL, assignee TEXT NOT NULL DEFAULT 'merchant_review');
CREATE TRIGGER IF NOT EXISTS freeze_order BEFORE UPDATE OF guest,customer,revision,expires,presentation,quote,command ON orders BEGIN SELECT RAISE(ABORT,'immutable approval'); END;
CREATE TABLE IF NOT EXISTS delivery(order_id TEXT PRIMARY KEY REFERENCES orders(id), receipt TEXT UNIQUE NOT NULL REFERENCES receipts(id),
 state TEXT NOT NULL CHECK(state IN ('queued','unknown','delivered')), tracking TEXT);
CREATE TABLE IF NOT EXISTS returns(id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id), payload TEXT NOT NULL, amount INTEGER NOT NULL CHECK(amount>0),
 state TEXT NOT NULL, refund_id TEXT UNIQUE);
`;

/** Single-host synthetic merchant storage. No engine tables or credentials.
 * Every mutation owns a short transaction and a fresh connection. */
export class Store {
  readonly file: string;
  readonly scope: Scope | undefined;
  constructor(file: string, scope?: Scope) {
    this.file = file; this.scope = scope;
    this.tx(db => {
      db.exec(schema);
      const binding = JSON.stringify(scope ? [scope.projectId,scope.account.provider,scope.account.accountId,scope.account.merchantRef,scope.origin,scope.installationId??null,scope.readinessNonce??null] : ["catalog-only"]);
      db.prepare("INSERT OR IGNORE INTO installation VALUES (1,?)").run(binding);
      if (db.prepare("SELECT scope FROM installation WHERE id=1").get()?.scope !== binding) fail("installation_scope_mismatch");
      for (const p of catalog) db.prepare("INSERT OR IGNORE INTO inventory VALUES (?,?)").run(p.sku, p.stock);
    });
  }
  private open() {
    const db = new DatabaseSync(this.file);
    db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0;");
    return db;
  }
  private tx<T>(fn: (db: DatabaseSync) => T): T {
    const db = this.open();
    try { db.exec("BEGIN IMMEDIATE"); const result = fn(db); db.exec("COMMIT"); return result; }
    catch (e) { if (db.isTransaction) db.exec("ROLLBACK"); throw e; }
    finally { db.close(); }
  }
  private read<T>(fn: (db: DatabaseSync) => T): T {
    const db = this.open(); try { return fn(db); } finally { db.close(); }
  }
  private guest(db: DatabaseSync, token: string, now: number): Guest | null {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    return db.prepare("SELECT id,expires,customer FROM guests WHERE digest=? AND expires>?").get(digest(token), now) as Guest | undefined ?? null;
  }
  /** Each capability is private and hashed at rest. */
  createGuest(now = Date.now(), customer: string | null = null) {
    const token = randomBytes(32).toString("base64url"), id = randomUUID();
    this.tx(db => {
      // Bounded local admission, without collecting IP addresses.
      const count = db.prepare("SELECT count(*) n FROM guests WHERE expires>?").get(now) as { n: number };
      const minute=Math.floor(now/60_000);
      db.prepare("DELETE FROM guest_budget WHERE minute<?").run(minute-30);
      const budget=db.prepare("SELECT n FROM guest_budget WHERE minute=?").get(minute) as {n:number}|undefined;
      if (count.n >= 100 || (budget?.n??0)>=20) fail("guest_limit");
      db.prepare("INSERT INTO guest_budget VALUES (?,1) ON CONFLICT(minute) DO UPDATE SET n=n+1").run(minute);
      db.prepare("INSERT INTO guests VALUES (?,?,?,?)").run(id, digest(token), now + 30 * 60_000, customer);
    });
    return { token, id };
  }
  principal(token: string, now = Date.now()) { return this.read(db => this.guest(db, token, now)); }
  /** Trusted provisioning only; never call with a browser-supplied customer. */
  bindGuest(token: string, customer: string, now = Date.now()) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(customer)) fail("invalid_customer");
    this.tx(db => {
      const g = this.guest(db, token, now);
      if (!g || (g.customer && g.customer !== customer)) return fail("not_found");
      db.prepare("UPDATE guests SET customer=? WHERE id=?").run(customer, g.id);
    });
  }
  private release(db: DatabaseSync, now: number) {
    for (const r of db.prepare("SELECT * FROM orders WHERE state='reserved' AND expires<=?").all(now)) {
      const order = orderFrom(r)!;
      db.prepare("UPDATE orders SET state='released' WHERE id=?").run(order.id);
      for (const l of order.quote.lines) db.prepare("UPDATE inventory SET available=available+? WHERE sku=?").run(l.quantity, l.sku);
    }
  }
  inventory(now = Date.now()) {
    return this.tx(db => { this.release(db, now); return db.prepare("SELECT sku,available FROM inventory ORDER BY sku").all(); });
  }
  /** Approval is immutable. A different basket cannot replace a potentially
   * payable root; public SDK currently accepts only initial revisions. */
  approve(token: string, basket: unknown, presentation: Presentation, now = Date.now(), command = "initial"): Order {
    if (!["hosted_page", "redirect", "custom"].includes(presentation)) return fail("invalid_presentation");
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(command)) return fail("invalid_cart");
    const approved = quote(basket);
    return this.tx(db => {
      const g = this.guest(db, token, now); if (!g) return fail("not_found");
      this.release(db, now);
      const replay = orderFrom(db.prepare("SELECT * FROM orders WHERE guest=? AND command=?").get(g.id,command));
      if (replay) {
        if (replay.presentation === presentation && JSON.stringify(replay.quote) === JSON.stringify(approved)) return replay;
        return fail("revision_locked");
      }
      const existing = orderFrom(db.prepare("SELECT * FROM orders WHERE guest=? AND state IN ('reserved','released','review') ORDER BY rowid DESC LIMIT 1").get(g.id));
      if (existing) {
        return fail("revision_locked");
      }
      for (const line of approved.lines) {
        if (db.prepare("UPDATE inventory SET available=available-? WHERE sku=? AND available>=?").run(line.quantity, line.sku, line.quantity).changes !== 1) fail("stock_unavailable");
      }
      const id = randomUUID();
      db.prepare("INSERT INTO orders VALUES (?,?,?,1,?,'reserved',?,?,NULL,NULL,NULL,?)").run(id, g.id, g.customer, Math.min(g.expires, now + 10 * 60_000), presentation, JSON.stringify(approved), command);
      return orderFrom(db.prepare("SELECT * FROM orders WHERE id=?").get(id))!;
    });
  }
  /** SDK authorization re-reads the authenticated principal and approval; an
   * expired or changed guest cannot reuse a previously opened request context. */
  authorizedOrder(guest: Guest, id: string, now = Date.now()): Order | null {
    return this.read(db => {
      const current = db.prepare("SELECT id,expires,customer FROM guests WHERE id=? AND expires>?").get(guest.id,now) as Guest | undefined;
      return current && current.customer === guest.customer ? orderFrom(db.prepare("SELECT * FROM orders WHERE id=? AND guest=?").get(id,guest.id)) : null;
    });
  }
  owned(token: string, id: string, now = Date.now()): Order | null {
    return this.read(db => { const g = this.guest(db, token, now); return g ? orderFrom(db.prepare("SELECT * FROM orders WHERE guest=? AND id=?").get(g.id, id)) : null; });
  }
  orders(token: string, now = Date.now()): Order[] {
    return this.read(db => { const g = this.guest(db, token, now); return g ? db.prepare("SELECT * FROM orders WHERE guest=? ORDER BY rowid DESC LIMIT 30").all(g.id).map(r => orderFrom(r)!) : []; });
  }
  /** Rebuild inputs only from the stored approval and installation-owned scope. */
  input(order: Order): CheckoutInput {
    if (!this.scope || !order.customer) return fail("engine_unavailable");
    const q = order.quote;
    // Recalculate the persisted allocation, not a changed live catalog.
    const total = q.lines.reduce((sum,l)=>sum+BigInt(l.unitAmountMinor)*BigInt(l.quantity)-BigInt(l.discountMinor)+BigInt(l.taxMinor),BigInt(q.shippingMinor)+BigInt(q.shippingTaxMinor));
    if (total !== BigInt(q.totalMinor) || total <= 0n || q.currency !== "USD") return fail("approval_mismatch");
    return { mode: "payment", customerId: order.customer, order: { reference: order.id, revision: order.revision,
      lineItems: q.lines, shippingMinor: q.shippingMinor, shippingTaxMinor: q.shippingTaxMinor, reservationExpiresAt: new Date(order.expires) },
      amountMinor: q.totalMinor, currency: q.currency, features: q.features, provider: this.scope.account.provider, presentation: order.presentation,
      successUrl: this.scope.origin + "/", cancelUrl: this.scope.origin + "/", idempotencyKey: "checkout:" + order.id };
  }
  effective(order: Order) {
    const i = this.input(order);
    return { ...i, approvedAmountMinor: String(order.quote.totalMinor), approvedCurrency: order.quote.currency,
      approvedProvider: this.scope!.account, commandKey: i.idempotencyKey, terms: { quoteVersion: 1, features: order.quote.features,
        lineItems: order.quote.lines.map(l => ({ ...l, unitAmountMinor: String(l.unitAmountMinor), discountMinor: String(l.discountMinor), taxMinor: String(l.taxMinor) })),
        shippingMinor: String(order.quote.shippingMinor), shippingTaxMinor: String(order.quote.shippingTaxMinor), allocationVersion: 1 } };
  }
  /** Store only the SDK's session ID, never its bearer URL. */
  saveSession(order: Order, session: string, capability?: string) {
    this.tx(db => {
      const current = orderFrom(db.prepare("SELECT * FROM orders WHERE id=?").get(order.id));
      if (!current || current.customer !== order.customer || (current.session && current.session !== session)) fail("session_conflict");
      db.prepare("UPDATE orders SET session=? WHERE id=?").run(session, order.id);
      if (capability) db.prepare("INSERT OR IGNORE INTO links VALUES (?,?)").run(digest(capability),order.id);
    });
  }
  /** A bearer checkout link is additionally bound to this guest's session. */
  ownsLink(guestToken: string, capability: string, now = Date.now()) {
    return this.read(db => { const g = this.guest(db,guestToken,now);
      return !!g && !!db.prepare("SELECT 1 FROM links l JOIN orders o ON o.id=l.order_id WHERE l.digest=? AND o.guest=? AND o.expires>?").get(digest(capability),g.id,now);
    });
  }
  /** Hold the merchant write fence during protected core admission; concurrent
   * writes fail busy rather than waiting on the JS thread. No network here. */
  async withApproval(lookup: Readonly<CheckoutApprovalLookup>, use: (approval: CheckoutApproval | null) => Promise<void>) {
    const db = this.open();
    try {
      db.exec("BEGIN IMMEDIATE");
      const o = orderFrom(db.prepare("SELECT o.* FROM orders o JOIN guests g ON g.id=o.guest WHERE o.id=? AND g.expires>?").get(lookup.orderReference,Date.now()));
      let a: CheckoutApproval | null = null;
      if (this.scope && o && lookup.projectId === this.scope.projectId && lookup.environment === "test" && lookup.customerId === o.customer &&
          lookup.orderRevision === o.revision && (!o.session || o.session === lookup.sessionId) && o.state === "reserved" && o.expires > Date.now()) {
        const e = this.effective(o);
        a = { ...lookup, actorId: o.guest, commandKey: e.commandKey!, mode: "payment", amountMinor: e.approvedAmountMinor, currency: o.quote.currency,
          terms: e.terms, reservationExpiresAt: new Date(o.expires), account: this.scope.account, successUrl: e.successUrl, cancelUrl: e.cancelUrl, presentation: o.presentation };
      }
      await use(a); db.exec("COMMIT");
    } catch (e) { if (db.isTransaction) db.exec("ROLLBACK"); throw e; } finally { db.close(); }
  }
  /** Call ONLY from a verified SDK receipt hook or authenticated getSession.
   * The browser cannot reach this method. Capture facts and delivery are distinct. */
  recordReceipt(r: Receipt, now = Date.now(), beforeCommit?: () => void) {
    return this.tx(db => {
      this.release(db, now);
      const o = orderFrom(db.prepare("SELECT * FROM orders WHERE id=?").get(r.orderReference));
      const evidence = JSON.stringify({ id: r.id, paymentId: r.paymentId, orderReference: r.orderReference, orderRevision: r.orderRevision,
        projectId: r.projectId, environment: r.environment, customerId: r.customerId, amountMinor: r.amountMinor, currency: r.currency, issuedAt: r.issuedAt.toISOString() });
      const review = (reason: string) => {
        db.prepare("INSERT OR IGNORE INTO resolution(id,order_id,reason,evidence) VALUES (?,?,?,?)").run(r.id + ":" + r.paymentId + ":" + digest(evidence), o?.id ?? null, reason, evidence);
        return "review";
      };
      if (!this.scope || !o || r.projectId !== this.scope.projectId || r.environment !== "test" || !o.customer || o.customer !== r.customerId ||
          o.revision !== r.orderRevision || o.quote.totalMinor !== r.amountMinor || o.quote.currency !== r.currency) return review("receipt_mismatch");
      const prior = db.prepare("SELECT evidence FROM receipts WHERE id=? OR payment=?").get(r.id, r.paymentId) as { evidence: string } | undefined;
      if (prior) return prior.evidence === evidence ? "replay" : review("receipt_conflict");
      db.prepare("INSERT INTO receipts VALUES (?,?,?,?)").run(r.id, o.id, r.paymentId, evidence);
      if (o.state !== "reserved" || o.expires <= now || o.payment) {
        if (!o.payment) db.prepare("UPDATE orders SET state='review' WHERE id=?").run(o.id);
        return review("late_or_surplus_capture");
      }
      db.prepare("UPDATE orders SET state='paid',payment=?,receipt=? WHERE id=?").run(r.paymentId, r.id, o.id);
      if (o.quote.lines.some(l => catalog.find(c => c.sku === l.sku)?.kind === "physical")) db.prepare("INSERT INTO delivery VALUES (?,?,'queued',NULL)").run(o.id, r.id);
      beforeCommit?.();
      return "paid";
    });
  }
  /** Committed one-shot delivery claim. Unknown is never eligible for resend. */
  claimDelivery(id: string) { return this.tx(db => db.prepare("UPDATE delivery SET state='unknown' WHERE order_id=? AND state='queued'").run(id).changes === 1); }
  /** Trusted carrier lookup, not caller status. Match the stable order key. */
  confirmDelivery(id: string, tracking: string) {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(tracking)) fail("invalid_tracking");
    return this.tx(db => db.prepare("UPDATE delivery SET state='delivered',tracking=? WHERE order_id=? AND state='unknown'").run(tracking, id).changes === 1);
  }
  deliveryTasks() { return this.read(db => db.prepare("SELECT order_id,state FROM delivery WHERE state IN ('queued','unknown') ORDER BY order_id LIMIT 25").all() as unknown as {order_id:string;state:string}[]); }
  delivery(id: string) { return this.read(db => db.prepare("SELECT state,tracking FROM delivery WHERE order_id=?").get(id) ?? null); }
  /** Reserve one exact return before calling the SDK. Ambiguous requests
   * remain reserved until independently confirmed, including across restart. */
  prepareReturn(order: Order, id: string, items: { lineId: string; quantity: number }[], shippingMinor = 0): RefundInput {
    return this.reserveReturn(order,id,items,shippingMinor).input;
  }
  /** Customer-facing workflow: the cursor and key are checked in the same
   * write transaction as existing immutable reservation and cap checks. */
  prepareCustomerReturn(order:Order,id:string,items:ReturnTerms["items"],shippingMinor:number,previousId:string|null) {
    if(previousId!==null&&(typeof previousId!=="string"||!(/^[A-Za-z0-9_-]{1,100}$/).test(previousId)))return fail("invalid_return");
    return this.reserveReturn(order,id,items,shippingMinor,{previousId});
  }
  private reserveReturn(order: Order, id: string, items: ReturnTerms["items"], shippingMinor: number, cursor?: {previousId:string|null}) {
    if (!order.payment || !order.customer || !/^[A-Za-z0-9_-]{1,100}$/.test(id) || !Array.isArray(items) || !items.length || items.length > catalog.length ||
        !Number.isSafeInteger(shippingMinor) || shippingMinor < 0) return fail("invalid_return");
    const saved = this.tx(db => {
      const current = orderFrom(db.prepare("SELECT * FROM orders WHERE id=?").get(order.id));
      if (!current || current.state !== "paid" || current.payment !== order.payment || current.customer !== order.customer) return fail("invalid_return");
      if (db.prepare("SELECT 1 FROM resolution WHERE order_id=? AND reason LIKE 'refund_%'").get(order.id)) return fail("return_review");
      const normalized = items.map(i => {
        if (!i || Object.keys(i).sort().join(",") !== "lineId,quantity" || typeof i.lineId !== "string" || !Number.isSafeInteger(i.quantity) || i.quantity < 1) return fail("invalid_return");
        return { lineId: i.lineId, quantity: i.quantity };
      }).sort((a,b) => a.lineId.localeCompare(b.lineId));
      if (new Set(normalized.map(i => i.lineId)).size !== normalized.length) return fail("invalid_return");
      const payload = JSON.stringify({ items: normalized, shippingMinor });
      const history = db.prepare("SELECT * FROM returns WHERE order_id=? ORDER BY rowid").all(order.id) as unknown as ReturnRow[];
      const old = db.prepare("SELECT * FROM returns WHERE id=?").get(id) as ReturnRow | undefined;
      if (old) {
        const index=history.findIndex(r=>r.id===id);
        if (old.order_id !== order.id || old.payload !== payload ||
            (cursor && (index<0 || (history[index-1]?.id??null)!==cursor.previousId))) return fail("return_conflict");
        return {row:old,replayed:true};
      }
      if(cursor) {
        const expected=ticketFor(order.id,history.at(-1)?.id??null);
        if(expected.id!==id||expected.previousId!==cursor.previousId)return fail("return_stale");
        if(history.some(r=>!terminal(r.state)))return fail("return_unresolved");
      }
      const rows = history.filter(r=>r.state!=="failed");
      let amount = shippingMinor;
      let shippingUsed = 0;
      for (const row of rows) shippingUsed += (JSON.parse(row.payload) as { shippingMinor: number }).shippingMinor;
      if (shippingUsed + shippingMinor > current.quote.shippingMinor) return fail("refund_cap");
      for (const i of normalized) {
        const line = current.quote.lines.find(l => l.lineId === i.lineId);
        if (!line) return fail("invalid_return");
        let previous = 0;
        for (const row of rows) {
          const x = (JSON.parse(row.payload) as { items: typeof normalized }).items.find(j => j.lineId === i.lineId);
          if (x) { if (row.state !== "succeeded") return fail("return_unresolved"); previous += x.quantity; }
        }
        if (previous + i.quantity > line.quantity) return fail("refund_cap");
        amount += allocation(line, previous, i.quantity);
      }
      if (amount <= 0 || rows.reduce((n,r)=>n+r.amount,0) + amount > current.quote.totalMinor) return fail("refund_cap");
      db.prepare("INSERT INTO returns VALUES (?,?,?,?,'reserved',NULL)").run(id, order.id, payload, amount);
      return {row:{ id, order_id: order.id, payload, amount, state: "reserved", refund_id: null },replayed:false};
    });
    const details = JSON.parse(saved.row.payload) as ReturnTerms;
    const input:RefundInput = { customerId: order.customer, paymentId: order.payment, idempotencyKey: "return:"+id, reason: "merchant_return", amountMinor: saved.row.amount, ...details, shippingTaxMinor: 0 };
    return {input,replayed:saved.replayed,state:saved.row.state,canCheck:!!saved.row.refund_id};
  }
  /** Only called after ownership was established by the host. A single SQLite
   * read snapshot projects durable exact terms, capacity and review state.
   * A pending/reversed return retains its allocation and stops a new browser
   * generation, even if another line might otherwise have spare capacity. */
  returnBook(order:Order):ReturnBook {
    return this.read(db=>{
      db.exec("BEGIN");
      try {
        const current=orderFrom(db.prepare("SELECT * FROM orders WHERE id=? AND guest=?").get(order.id,order.guest));
        if(!current)return fail("invalid_return");
        const history=db.prepare("SELECT * FROM returns WHERE order_id=? ORDER BY rowid").all(order.id) as unknown as ReturnRow[];
        const rows:RecordedReturn[]=history.map((r,i)=>({id:r.id,previousId:history[i-1]?.id??null,...JSON.parse(r.payload) as ReturnTerms,amount:r.amount,state:r.state,canCheck:!!r.refund_id}));
        const held=rows.filter(r=>r.state!=="failed");
        const remaining=current.quote.lines.map(l=>({lineId:l.lineId,quantity:Math.max(0,l.quantity-held.reduce((sum,r)=>sum+r.items.filter(i=>i.lineId===l.lineId).reduce((n,i)=>n+i.quantity,0),0))}));
        const shippingMinor=Math.max(0,current.quote.shippingMinor-held.reduce((sum,r)=>sum+r.shippingMinor,0));
        const review=!!db.prepare("SELECT 1 FROM resolution WHERE order_id=? AND reason LIKE 'refund_%'").get(order.id);
        const next=current.state==="paid"&&!!current.payment&&!!current.customer&&!review&&rows.every(r=>terminal(r.state))&&remaining.some(l=>l.quantity>0)
          ?ticketFor(current.id,rows.at(-1)?.id??null):null;
        db.exec("COMMIT");
        return {rows,remaining,shippingMinor,review,next};
      }catch(e){if(db.isTransaction)db.exec("ROLLBACK");throw e;}
    });
  }
  /** Exact SDK readback only. A pending, uncertain or reversed refund never
   * releases the merchant reservation or grants/restocks automatically. */
  observeRefund(id: string, result: RefundResult) {
    return this.tx(db => {
      const row = db.prepare("SELECT * FROM returns WHERE id=?").get(id) as ReturnRow | undefined;
      const o = row && orderFrom(db.prepare("SELECT * FROM orders WHERE id=?").get(row.order_id));
      if (!["pending","sending","processing","uncertain","needs_attention","succeeded","failed","reversed"].includes(result.status) || !row || !o || o.payment !== result.paymentId || result.amountMinor !== row.amount || result.currency !== o.quote.currency ||
          (row.refund_id && row.refund_id !== result.id)) return fail("return_conflict");
      // Reversed evidence also holds the original allocation. A later
      // contradictory failure must not silently release that hold.
      if (["succeeded","failed","reversed"].includes(row.state) && row.state !== result.status) {
        const evidence = JSON.stringify({returnId:id,refundId:result.id,paymentId:result.paymentId,amountMinor:result.amountMinor,previous:row.state,observed:result.status});
        db.prepare("INSERT OR IGNORE INTO resolution(id,order_id,reason,evidence) VALUES (?,?,?,?)").run("refund:"+digest(evidence),o.id,"refund_terminal_conflict",evidence);
        return "review";
      }
      db.prepare("UPDATE returns SET state=?,refund_id=? WHERE id=?").run(result.status, result.id, id);
      return "recorded";
    });
  }
  returns(id: string) { return this.read(db => db.prepare("SELECT id,amount,state,refund_id FROM returns WHERE order_id=?").all(id)); }
  counts() { return this.read(db => Object.fromEntries(["orders","receipts","delivery","resolution","returns"].map(t => [t, (db.prepare("SELECT count(*) n FROM "+t).get() as {n:number}).n]))); }
}
