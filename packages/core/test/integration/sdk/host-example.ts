import type { Receipt } from "../../../src/types";
import type { Pool } from "pg";

/** A synthetic host's atomic fulfillment transaction. Host DB/schema is separate from core.
 * No browser status or purchased-credit grant is accepted here. */
export async function deliverOrder(pool:Pool,receipt:Receipt) {
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    const {rows:[order]}=await client.query("SELECT * FROM host_orders WHERE reference=$1 FOR UPDATE",[receipt.orderReference]);
    if(!order||order.customer_id!==receipt.customerId||order.project_id!==receipt.projectId||order.environment!==receipt.environment||
      order.revision!==receipt.orderRevision||order.amount_minor!==receipt.amountMinor||order.currency!==receipt.currency) throw Error("receipt mismatch");
    const r=await client.query("INSERT INTO host_receipts(id,reference,payment) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING",
      [receipt.id,receipt.orderReference,receipt.paymentId]);
    if(r.rowCount===1) {
      if(order.paid) throw Error("other receipt already fulfilled");
      await client.query("UPDATE host_orders SET paid=true WHERE reference=$1",[receipt.orderReference]);
      await client.query("INSERT INTO host_fulfillment(reference,receipt_id) VALUES($1,$2)",[receipt.orderReference,receipt.id]);
    }
    await client.query("COMMIT");
  } catch(e) {await client.query("ROLLBACK");throw e;} finally {client.release();}
}
