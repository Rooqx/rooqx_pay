"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Quote, Presentation } from "./store/store";
import type { ReturnBook } from "./store/return-intent";
import ReturnPanel from "./return-panel";

type Product = { sku: string; title: string; description: string; price: number; kind: string; color: string };
type Order = {id:string;revision:number;expires:number;state:string;presentation:Presentation;quote:Quote;receipt:string|null;ready:boolean;delivery:{state:string;tracking?:string}|null;returnBook:ReturnBook};
type Data = {catalog:Product[];inventory:{sku:string;available:number}[];orders:Order[];guest:boolean;enabled:boolean;presentations:string[];features:string[];access:string};
const money = (n: number) => new Intl.NumberFormat("en-US",{style:"currency",currency:"USD"}).format(n/100);
const labels: Record<string,string> = {hosted_page:"Hosted page",redirect:"Trusted redirect",custom:"Custom checkout"};
const descriptions: Record<string,string> = {reserved:"Approved · awaiting verified payment",released:"Reservation expired · no additional start",paid:"Verified receipt recorded",review:"Payment recorded · manual resolution"};
function Art({p}:{p:Product}) {
  return <div aria-hidden="true" className={"art "+p.color}><div className={"object "+p.sku}><span>{p.sku==="weekender"?"W.":p.sku==="field-notes"?"FIELD / NOTES":"STUDIO / ATLAS"}</span></div><span className="art-index">{p.kind==="digital"?"DIGITAL EDITION":"LIMITED STOCK"}</span></div>;
}
async function api<T>(body?:Record<string,unknown>):Promise<T> {
  const r = await fetch("/api/shop",body?{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}:{cache:"no-store"});
  const result = await r.json();
  if (!r.ok) throw Error(result.error??"Request unavailable.");
  return result as T;
}
export default function Home() {
  const [data,setData]=useState<Data|null>(null);
  const [cart,setCart]=useState<Record<string,number>>({});
  const [presentation,setPresentation]=useState<Presentation>("hosted_page");
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState("");
  const [error,setError]=useState("");
  const [selected,setSelected]=useState<string|null>(null);
  const running=useRef(false);
  const readVersion=useRef(0);
  const refresh=useCallback(async()=>{
    const version=++readVersion.current,result=await api<Data>();
    if(version===readVersion.current)setData(result);
  },[]);
  useEffect(()=>{refresh().catch(()=>setError("The store could not load. Retry below."));},[refresh]);
  const run=async(action:()=>Promise<void>)=>{
    if(running.current)return;
    running.current=true;setBusy(true);setError("");setNotice("");
    try{await action();}catch(e){setError(e instanceof Error?e.message:"Request unavailable.");}
    finally{running.current=false;setBusy(false);}
  };
  const order=data?.orders.find(o=>o.id===selected)??data?.orders[0];
  const basket=Object.entries(cart).filter(([,q])=>q>0).map(([sku,quantity])=>({sku,quantity}));
  const estimate=basket.reduce((n,line)=>n+(data?.catalog.find(p=>p.sku===line.sku)?.price??0)*line.quantity,0);
  const count=basket.reduce((n,l)=>n+l.quantity,0);
  function change(sku:string,delta:number){
    setCart(prev=>({...prev,[sku]:Math.max(0,Math.min(10,(prev[sku]??0)+delta))}));
  }
  function key(name:string){let id=sessionStorage.getItem(name);if(!id){id=crypto.randomUUID();sessionStorage.setItem(name,id);}return id;}
  async function approve(){
    if(!data?.guest) await api({action:"guest"});
    const res=await api<{order:Order}>({action:"approve",basket,presentation,command:key("rqxp042-cart")});
    setSelected(res.order.id);await refresh();
    setNotice("Order revision "+res.order.revision+" approved on the server. No payment has been initiated.");
  }
  async function status(){
    if(!order)return;
    const res=await api<{engineStatus:string}>({action:"refresh",orderId:order.id});await refresh();
    setNotice(res.engineStatus==="unavailable"?"Engine not configured. No payment or receipt was created.":"Server status: "+res.engineStatus+". Only a verified receipt can mark an order paid.");
  }
  return <>
    <a href="#catalog" className="skip">Skip to products</a>
    <header><a href="/" className="brand"><span className="brand-icon">r<span>.</span></span> ROOQX <small> / STUDIO</small></a><div className="header-right"><span className="test-pill"><i/> TEST ENVIRONMENT</span><a href="#bag" className="bag-link">Bag <b>{count}</b></a></div></header>
    <main>
      <section className="hero"><div className="hero-copy"><p className="eyebrow">THE MERCHANT PLAYGROUND <span>01 / COMMERCE</span></p><h1>Good things.<br/><em>Safe payments.</em></h1><p>A small collection for curious makers. Follow a purchase from an approved cart to an independently verified receipt, fulfillment and access.</p><a href="#catalog" className="primary">Explore the collection <span>↘</span></a></div><div className="hero-visual" aria-hidden="true"><div className="hero-orbit"/><div className="hero-card"><span>ROOQX STUDIO</span><b>Make<br/>something<br/>good<span>.</span></b><small>TEST COLLECTION — 2026</small></div><div className="hero-tag">01 — 03<br/>SHOP / LEARN</div></div></section>
      <section className="status-strip"><div><b>01</b> Server-approved cart</div><div><b>02</b> Protected checkout</div><div><b>03</b> Verified receipt only</div><div><b>04</b> Scoped access</div></section>
      <div className="mode-note"><span className="mode-dot"/><div><strong>{data?.enabled?"Synthetic engine configured":"Catalog & approval mode"}</strong><p>{data?.enabled?"Test-only installation. No real charges or card collection.":"Payment actions are disabled until a qualified local PostgreSQL test installation is configured. You can browse and approve an illustrative basket."}</p></div></div>
      <div role="status" aria-live="polite" className="messages">{busy&&<p>Working…</p>}{notice&&<p className="success">{notice}</p>}{error&&<p role="alert" className="error">{error}</p>}</div>
      {!data&&<div className="empty"><p>{error?"Store unavailable":"Loading the collection…"}</p><button onClick={()=>run(refresh)} disabled={busy}>Retry loading</button></div>}
      {data&&<div className="shop-grid">
        <section id="catalog"><div className="section-heading"><div><p className="eyebrow">THE COLLECTION</p><h2>Objects & editions</h2></div><span>03 ITEMS</span></div><div className="products">
          {data.catalog.map(p=>{const available=data.inventory.find(i=>i.sku===p.sku)?.available??0;return <article key={p.sku} className="product"><Art p={p}/><div className="product-info"><div className="product-kicker"><span>{p.kind==="digital"?"DOWNLOAD":"PHYSICAL"}</span><span>{available===0?"Sold out":available===1?"Last one":available+" available"}</span></div><h3>{p.title}</h3><p>{p.description}</p><div className="product-bottom"><strong>{money(p.price)}</strong><button aria-label={"Add "+p.title+" to bag"} disabled={busy||available<=0||(cart[p.sku]??0)>=Math.min(10,available)} onClick={()=>change(p.sku,1)}>Add <span>+</span></button></div></div></article>;})}
        </div></section>
        <aside id="bag" className="bag"><div className="section-heading"><div><p className="eyebrow">YOUR ORDER</p><h2>Shopping bag</h2></div><span>{count} ITEMS</span></div>
          {!count?<div className="empty"><p>Your bag is empty.</p><small>Pick something from the collection to begin.</small></div>:<><ul className="cart-lines">{basket.map(l=>{const p=data.catalog.find(x=>x.sku===l.sku)!;return <li key={l.sku}><div><strong>{p.title}</strong><small>{money(p.price)} / unit</small></div><div className="stepper"><button aria-label={"Remove one "+p.title} onClick={()=>change(l.sku,-1)} disabled={busy}>−</button><span>{l.quantity}</span><button aria-label={"Add one "+p.title} onClick={()=>change(l.sku,1)} disabled={busy||l.quantity>=Math.min(10,data.inventory.find(x=>x.sku===l.sku)?.available??0)}>+</button></div></li>;})}</ul><div className="total"><span>Item subtotal <small>Tax, discount and shipping calculated on approval.</small></span><strong>{money(estimate)}</strong></div></>}
          <fieldset><legend>Checkout presentation</legend>{(["hosted_page","redirect","custom"] as const).map(p=><label className="choice" key={p}><input type="radio" name="presentation" value={p} checked={presentation===p} onChange={()=>setPresentation(p)} disabled={busy}/><span>{labels[p]}<small>{data.presentations.includes(p)?"Qualified local test binding":"Preview selection · payment disabled"}</small></span></label>)}</fieldset>
          <button className="primary full" disabled={!count||busy} onClick={()=>run(approve)}>Approve basket <span>→</span></button>
          <p className="privacy">Private guest session · No card details collected.</p>
        </aside>
      </div>}
      {data&&<section id="progress" className="journey"><div className="section-heading"><div><p className="eyebrow">AFTER CHECKOUT</p><h2>Order journey</h2></div><button onClick={()=>run(refresh)} disabled={busy}>Reload orders ↻</button></div>
        <div className="journey-grid"><div className="order-panel">
          {!order?<div className="empty"><h3>No orders yet</h3><p>Your approved basket will appear here. Only your private guest session can retrieve it.</p></div>:<>
            {data.orders.length>1&&<label>Select order <select value={order.id} disabled={busy} onChange={e=>setSelected(e.target.value)}>{data.orders.map(o=><option key={o.id} value={o.id}>Revision {o.revision} · {o.id.slice(0,8)} · {o.state}</option>)}</select></label>}
            <div className="order-title"><span className={"state "+order.state}>{descriptions[order.state]??order.state}</span><small>REVISION {order.revision} / {order.id.slice(0,8)}</small></div>
            <h3>{money(order.quote.totalMinor)} <small>{order.quote.currency}</small></h3><p>Reservation {new Date(order.expires).toLocaleString()} · {labels[order.presentation]}</p>
            <div className="breakdown">{order.quote.lines.map(l=><div key={l.lineId}><span>{data.catalog.find(p=>p.sku===l.sku)?.title} × {l.quantity}<small>{money(l.unitAmountMinor)} each · discount {money(l.discountMinor)} · tax {money(l.taxMinor)}</small></span><b>{money(l.unitAmountMinor*l.quantity-l.discountMinor+l.taxMinor)}</b></div>)}<div><span>Shipping + tax</span><b>{money(order.quote.shippingMinor+order.quote.shippingTaxMinor)}</b></div><div className="order-total"><strong>Approved total</strong><strong>{money(order.quote.totalMinor)}</strong></div></div>
            <div className="actions"><button className="primary" disabled={!order.ready||order.state!=="reserved"||busy} onClick={()=>run(async()=>{const c=await api<{url:string;pending:boolean}>({action:"checkout",orderId:order.id});if(c.pending){setNotice("Payment start is pending. Check status; do not start another purchase.");await refresh();}else{location.assign(c.url);}})}>Continue to checkout →</button><button disabled={busy} onClick={()=>run(status)}>Check order status</button></div>
            {order.receipt?<div className="receipt"><b>Verified receipt</b><code>{order.receipt}</code></div>:<p className="privacy">No verified receipt. A return URL or repeated poll cannot grant access.</p>}
            {order.state==="paid"&&<button onClick={()=>{sessionStorage.removeItem("rqxp042-cart");setCart({});setNotice("New purchase started. Earlier receipts remain unchanged.");}}>Start a separate purchase</button>}
          </>}
        </div><div className="after-panel"><h3>Fulfillment</h3><p>{order?.delivery?order.delivery.state==="delivered"?"Synthetic delivery confirmed · "+order.delivery.tracking:order.delivery.state==="unknown"?"Carrier acknowledgement unknown. Reconcile before retry.":"Delivery task queued once.": "No physical delivery task recorded."}</p><hr/><h3>Returns</h3><p>Returned quantities and original allocations are capped. A pending result is not a completed refund.</p>
          {order?.state==="paid"&&<ReturnPanel key={order.id} orderId={order.id} book={order.returnBook} ready={order.ready} busy={busy}
            run={run} refresh={refresh} notice={setNotice}
            send={intent=>api<{order:{returnBook:ReturnBook};replayed:boolean;awaitingApproval:boolean}>({action:"return",orderId:intent.orderId,returnId:intent.id,previousId:intent.previousId,items:intent.items,shippingMinor:intent.shippingMinor})}
            check={async id=>{await api({action:"returnStatus",orderId:order.id,returnId:id});}}/>}
          <hr/><h3>Digital library</h3><p>{data.access==="verified"?"Independently checked with core entitlements.":"Access unavailable until server verification."}</p>{data.catalog.filter(p=>p.kind==="digital").map(p=><div className="download" key={p.sku}><span>{p.title}</span>{data.features.includes(p.sku)&&data.features.includes("studio-library")?<a href={"/api/download/"+p.sku}>Download ↓</a>:<small>Locked</small>}</div>)}
        </div></div>
      </section>}
      <footer><span>ROOQX / STUDIO</span><p>Local example · Synthetic operations only · No real money</p><a href="#catalog">Back to collection ↑</a></footer>
    </main>
  </>;
}
