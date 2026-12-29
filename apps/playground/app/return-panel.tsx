"use client";

import { useEffect, useRef, useState } from "react";
import { acknowledgeIntent, createIntent, intentForRow, persistIntent, readIntent, reconcileIntent, storageKey } from "./store/return-intent";
import type { RecordedReturn, ReturnBook, ReturnIntent, ReturnTicket } from "./store/return-intent";

const money=(n:number)=>new Intl.NumberFormat("en-US",{style:"currency",currency:"USD"}).format(n/100);
const outcomes:Record<string,string>={
  reserved:"Recorded · awaiting merchant approval or SDK admission",
  pending:"Pending · no confirmed refund",
  sending:"Sending · no confirmed refund",
  processing:"Processing · no confirmed refund",
  uncertain:"Outcome uncertain · reconcile",
  needs_attention:"Independent review required",
  reversed:"Reversed · independent review required; allocation held",
  succeeded:"Refund confirmed",
  failed:"Definitive failure · allocation released"
};
const outcome=(state:string)=>outcomes[state]??"Unresolved · check recorded request";

type Props={
  orderId:string;book:ReturnBook;ready:boolean;busy:boolean;
  run:(task:()=>Promise<void>)=>Promise<void>;
  refresh:()=>Promise<void>;
  send:(intent:ReturnIntent)=>Promise<{order:{returnBook:ReturnBook};replayed:boolean;awaitingApproval:boolean}>;
  check:(id:string)=>Promise<void>;
  notice:(message:string)=>void;
};

export default function ReturnPanel({orderId,book,ready,busy,run,refresh,send,check,notice}:Props){
  const [saved,setSaved]=useState<ReturnIntent|null>(null);
  const [storageReady,setStorageReady]=useState(false);
  const [storageError,setStorageError]=useState("");
  const [draft,setDraft]=useState<ReturnTicket|null>(null);
  const [line,setLine]=useState("");
  const [quantity,setQuantity]=useState(1);
  const [shipping,setShipping]=useState(false);
  const inFlight=useRef(false);
  useEffect(()=>{
    const load=()=>{
      try{setSaved(readIntent(localStorage,orderId));setStorageError("");setStorageReady(true);}
      catch{setStorageReady(false);setStorageError("Pending return storage cannot be read. Do not start a new return; reload and review the authenticated order.");}
    };
    load();
    const changed=(event:StorageEvent)=>{
      if(event.key!==null&&event.key!==storageKey(orderId))return;
      load();
      void refresh().catch(()=>setStorageError("Could not reconcile the other tab. Reload orders before proceeding."));
    };
    window.addEventListener("storage",changed);
    return()=>window.removeEventListener("storage",changed);
  },[orderId,book,refresh]);
  const state=reconcileIntent(orderId,book,saved);
  const disabled=busy||!ready||!storageReady||!!storageError;
  const start=()=>run(async()=>{
    // Explicit user action only. No new command from an ordinary retry,
    // timeout, selection change or automatically refreshed server response.
    if(disabled||!book.next)return;
    acknowledgeIntent(localStorage,orderId,book);
    setSaved(null);setDraft(book.next);setLine("");setQuantity(1);setShipping(false);
  });
  const transmit=async(intent:ReturnIntent)=>{
    if(disabled||inFlight.current)return;
    inFlight.current=true;
    try{
      await run(async()=>{
        // A recorded retry can be reconstructed from the authenticated server.
        // Retain its exact immutable terms locally before the network call.
        const pending=persistIntent(localStorage,intent);
        setSaved(pending);setDraft(null);
        try{
          const result=await send(pending);
          const reconciled=reconcileIntent(orderId,result.order.returnBook,pending);
          if(reconciled.kind!=="recorded")throw Error("The server did not confirm the exact return request. Reload before retrying.");
          await refresh();
          notice((result.replayed?"Existing request replayed. ":"New request recorded. ")+
            (result.order.returnBook.review?"Independent review required.":result.awaitingApproval&&reconciled.row.state==="reserved"?"Awaiting merchant approval; no refund has been confirmed.":"See the recorded refund outcome below."));
        }catch(e){
          // A committed request can be recovered even when its response was
          // lost. If the read also fails, the local immutable intent remains.
          try{await refresh();}catch{/* no outcome inferred from a failed read */}
          throw e;
        }
      });
    }finally{inFlight.current=false;}
  };
  async function retryRow(row:RecordedReturn){
    if(inFlight.current||disabled)return;
    try{
      // A previously acknowledged older record cannot overwrite a different
      // pending local command. Reconcile first if it is that exact old record.
      const prior=readIntent(localStorage,orderId);
      if(prior&&prior.id!==row.id)acknowledgeIntent(localStorage,orderId,book);
      await transmit(intentForRow(orderId,row));
    }catch(e){await run(async()=>{throw e;});}
  }
  const cap=book.remaining.find(l=>l.lineId===line)?.quantity??0;
  const draftCurrent=!!draft&&book.next?.id===draft.id&&book.next.previousId===draft.previousId;
  return <div className="return-workflow">
    <p>Remaining eligible quantity (unresolved allocations are held):</p>
    <ul className="return-capacity">{book.remaining.map(l=><li key={l.lineId}>{l.lineId}: <b>{l.quantity}</b></li>)}</ul>
    <p>Original shipping remaining (with an eligible item): <b>{money(book.shippingMinor)}</b></p>
    {book.review&&<p role="alert">Independent review required. No new return is available.</p>}
    {storageError&&<p role="alert">{storageError}</p>}
    {state.kind==="blocked"&&<p role="alert">A saved request does not match this order’s current generation. Reload and obtain independent review; no new request will be sent.</p>}
    {state.kind==="conflict"&&<div role="alert"><p>Another tab recorded different terms for this request. The server record below is authoritative. Your attempted terms were not confirmed.</p>
      <button disabled={disabled} onClick={()=>run(async()=>{acknowledgeIntent(localStorage,orderId,book,true);setSaved(null);setDraft(null);})}>Acknowledge recorded request</button></div>}
    {state.kind==="retry"&&<div className="return-form">
      <p>Saved request · receipt of request not yet confirmed. Retry the exact terms; do not start another return.</p>
      <p>{state.intent.items.map(i=>i.lineId+" × "+i.quantity).join(", ")} · shipping {money(state.intent.shippingMinor)}</p>
      <button disabled={disabled} onClick={()=>void transmit(state.intent)}>Retry same request</button>
    </div>}
    {state.kind==="recorded"&&<p>Saved request reconciled with server record: {book.review?"independent review required":outcome(state.row.state)}.</p>}
    {ready&&book.next&&!book.review&&!draft&&["none","recorded"].includes(state.kind)&&
      <button disabled={disabled} onClick={()=>void start()}>{book.rows.length?"Start another return":"Start a return"}</button>}
    {draft&&<div className="return-form">
      {!draftCurrent||state.kind!=="none"?<p role="alert">Return availability changed in another tab. Reload and review before starting again.</p>:<>
        <label>Item<select value={line} onChange={e=>{setLine(e.target.value);setQuantity(1);}} disabled={disabled}><option value="">Choose an item</option>{book.remaining.filter(l=>l.quantity>0).map(l=><option key={l.lineId} value={l.lineId}>{l.lineId} ({l.quantity} remaining)</option>)}</select></label>
        <label>Quantity<input type="number" min={1} max={Math.max(1,cap)} value={quantity} onChange={e=>setQuantity(Number(e.target.value))} disabled={disabled}/></label>
        {book.shippingMinor>0&&<label><input type="checkbox" checked={shipping} onChange={e=>setShipping(e.target.checked)} disabled={disabled}/> Include remaining original shipping ({money(book.shippingMinor)})</label>}
        <button disabled={disabled||!line||!Number.isSafeInteger(quantity)||quantity<1||quantity>cap} onClick={()=>{
          try{void transmit(createIntent(orderId,draft,book,{items:[{lineId:line,quantity}],shippingMinor:shipping?book.shippingMinor:0}));}
          catch(e){void run(async()=>{throw e;});}
        }}>Record new return request</button>
      </>}
      <button disabled={busy} onClick={()=>setDraft(null)}>Cancel unsent draft</button>
    </div>}
    {!book.next&&!book.review&&book.rows.length>0&&<p>{book.rows.some(r=>!["succeeded","failed"].includes(r.state))?"Resolve the recorded request before starting another.":"No further eligible item quantity remains."}</p>}
    {book.rows.map(row=><div key={row.id} className="return-row">
      <div><strong>{money(row.amount)} · {book.review?"Independent review required":outcome(row.state)}</strong>
        <small>{row.items.map(i=>i.lineId+" × "+i.quantity).join(", ")} · shipping {money(row.shippingMinor)} · request {row.id.slice(-8)}</small></div>
      {row.canCheck&&<button disabled={busy||!ready} onClick={()=>run(async()=>{try{await check(row.id);}finally{await refresh();}})}>Check outcome</button>}
      {!book.review&&row.state==="reserved"&&!row.canCheck&&state.kind!=="retry"&&state.kind!=="conflict"&&state.kind!=="blocked"&&
        <button disabled={disabled} onClick={()=>void retryRow(row)}>Retry recorded request</button>}
    </div>)}
  </div>;
}
