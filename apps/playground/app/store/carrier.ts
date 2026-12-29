import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import type { Store } from "./store.ts";

/** Local synthetic carrier, independent of the merchant transaction. The
 * stable shipment key is unique. No network or external carrier is used. */
export class SyntheticCarrier {
  readonly file: string;
  constructor(file: string) {
    this.file=file;
    const db=new DatabaseSync(file);
    try { db.exec("CREATE TABLE IF NOT EXISTS shipments(order_id TEXT PRIMARY KEY, tracking TEXT UNIQUE NOT NULL)"); } finally {db.close();}
  }
  send(id:string) {
    const db=new DatabaseSync(this.file);
    try {
      const tracking="TEST-"+createHash("sha256").update(id).digest("hex").slice(0,20);
      db.prepare("INSERT INTO shipments VALUES (?,?)").run(id,tracking);
      return tracking;
    } finally {db.close();}
  }
  lookup(id:string) {
    const db=new DatabaseSync(this.file);
    try{return (db.prepare("SELECT tracking FROM shipments WHERE order_id=?").get(id) as {tracking:string}|undefined)?.tracking??null;}
    finally{db.close();}
  }
}
/** Commit the merchant claim before carrier use. For an unknown claim use
 * independent lookup only; a missing acknowledgement is not non-delivery. */
export function deliver(store:Store, carrier:SyntheticCarrier, orderId:string, afterSend?:()=>void) {
  if (store.claimDelivery(orderId)) {
    const tracking=carrier.send(orderId);
    afterSend?.();
    store.confirmDelivery(orderId,tracking);
    return "delivered";
  }
  const tracking=carrier.lookup(orderId);
  if(tracking&&store.confirmDelivery(orderId,tracking))return "recovered";
  return "unchanged";
}
