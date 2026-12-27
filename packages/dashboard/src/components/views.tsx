import {useEffect,useId,useRef,useState} from "react";
import type {FormEvent,ReactNode} from "react";
import type {AdminCustomerView,AdminPaymentView,AdminSubscriptionView,AdminCredentialView,AdminSessionView,AdminPage,AdminInputMap,AdminResultMap} from "@rooqx-pay/core/types";
import type {AdminClient} from "./api";
import {isUuid} from "./api";
import {Fields,Message,ReadResult,Value,useRead} from "./state";
import {ActionForm} from "./actions";
import type {IntentBook} from "./intents";

type Collection="customers"|"payments"|"subscriptions"|"credentials";
type ListLocation={filters:Readonly<Record<string,string>>;stack:readonly (string|undefined)[]};
type View={kind:"overview"}|{kind:Exclude<Collection,"credentials">;customerId?:string}|{kind:"credentials";location?:ListLocation}|{kind:"customer";id:string}|{kind:"payment";id:string;customerId:string}|{kind:"subscription";id:string;customerId:string}|{kind:"credential";id:string;accountId:string;location:ListLocation};
const pageLimit=25;
function pageInput({filters,stack}:ListLocation){
  const cursor=stack[stack.length-1];
  return {...filters,limit:pageLimit,...(cursor?{cursor}:{})};
}
interface Context {client:AdminClient;session:AdminSessionView;book:IntentBook;onDenied:()=>void;onChanged:()=>void;go:(v:View)=>void}
const names:Record<Collection,string>={customers:"Customers",payments:"Payments",subscriptions:"Subscriptions",credentials:"Credential metadata"};
function Empty(){return <Message>No matching records in this verified scope.</Message>;}
function Panel({title,children}:{title:string;children:ReactNode}){return <section className="rqxp-panel"><h3>{title}</h3>{children}</section>;}
function ResourceButton({children,onClick}:{children:ReactNode;onClick:()=>void}){return <button type="button" onClick={onClick} className="rqxp-resource">{children}<span aria-hidden="true">↗</span></button>;}
function State({children}:{children:ReactNode}){return <span className="rqxp-state">{children}</span>;}

function PageControls({cursorStack,next,onNext,onPrevious}:{cursorStack:readonly (string|undefined)[];next:string|null;onNext:(v:string)=>void;onPrevious:()=>void}){
  return <div className="rqxp-pagination" aria-label="Pagination">
    <button type="button" onClick={onPrevious} disabled={cursorStack.length===1}>Previous</button>
    <span>Page {cursorStack.length} · {next?"more records available":"end of results"}</span>
    <button type="button" disabled={!next} onClick={()=>{if(next)onNext(next);}}>Next</button>
  </div>;
}
function SearchList<A extends Collection>({action,customerId,client,onDenied,render,revision,location}:{
  action:A;customerId?:string;client:AdminClient;onDenied:()=>void;render:(row:AdminResultMap[A]["items"][number],location:ListLocation)=>ReactNode;revision:number;location?:ListLocation
}){
  const uid=useId(),[idText,setIdText]=useState(location?.filters[action==="credentials"?"accountId":"id"]??""),[customerText,setCustomerText]=useState(customerId??""),
    [filters,setFilters]=useState<Record<string,string>>(location?{...location.filters}:customerId?{customerId}:{}),[stack,setStack]=useState<(string|undefined)[]>(location?[...location.stack]:[undefined]),
    [invalid,setInvalid]=useState(false);
  const currentLocation={filters,stack};
  const input=pageInput(currentLocation) as AdminInputMap[A];
  const state=useRead(client,action,input,onDenied,revision);
  const search=(e:FormEvent)=>{e.preventDefault();setInvalid(false);
    if((idText&&!isUuid(idText))||(customerText&&!isUuid(customerText))){setInvalid(true);return;}
    setFilters({...(!idText?{}:action==="credentials"?{accountId:idText}:{id:idText}),
      ...((action==="payments"||action==="subscriptions")&&customerText?{customerId:customerText}:{})});setStack([undefined]);
  };
  return <Panel title={names[action]}>
    <p className="rqxp-muted">Search only by an internal UUIDv7 supplied by the host or a masked record. No contact or provider reference search.</p>
    <form className="rqxp-search" onSubmit={search}>
      <label htmlFor={uid+"id"}>{action==="credentials"?"Account ID (optional)":"Record ID (optional)"}
        <input value={idText} id={uid+"id"} autoComplete="off" spellCheck={false} maxLength={36} placeholder="UUIDv7" onChange={e=>setIdText(e.target.value)}/></label>
      {(action==="payments"||action==="subscriptions")&&<label htmlFor={uid+"customer"}>Customer ID (optional)
        <input value={customerText} id={uid+"customer"} autoComplete="off" spellCheck={false} maxLength={36} placeholder="UUIDv7" onChange={e=>setCustomerText(e.target.value)}/></label>}
      <button className="rqxp-primary" type="submit">Search</button>
      <button type="button" onClick={()=>{setIdText("");setCustomerText("");setFilters({});setStack([undefined]);setInvalid(false);}}>Clear search</button>
    </form>
    {invalid&&<Message error>Use a canonical lowercase UUIDv7. Nothing was sent.</Message>}
    <ReadResult state={state}>{page=>{
      const p=page as AdminPage<AdminResultMap[A]["items"][number]>;
      return <>{p.items.length===0?<Empty/>:<ul className="rqxp-list">{p.items.map(row=><li key={row.id}>{render(row,currentLocation)}</li>)}</ul>}
        <PageControls cursorStack={stack} next={p.nextCursor} onNext={v=>setStack(old=>[...old,v])} onPrevious={()=>setStack(old=>old.slice(0,-1))}/></>;
    }}</ReadResult>
  </Panel>;
}
function Timeline({ctx,kind,resourceId,customerId,revision}:{ctx:Context;kind:"payment"|"subscription";resourceId:string;customerId:string;revision:number}){
  const [stack,setStack]=useState<(string|undefined)[]>([undefined]);const cursor=stack[stack.length-1];
  const state=useRead(ctx.client,"timeline",{customerId,resourceId,kind,limit:25,...(cursor?{cursor}:{})},ctx.onDenied,revision);
  return <Panel title="Timeline"><p className="rqxp-muted">Masked server facts, not raw provider envelopes.</p>
    <ReadResult state={state}>{p=><>{p.items.length===0?<Empty/>:<ol className="rqxp-timeline">{p.items.map(item=><li key={item.id}><State>{item.kind.replaceAll("_"," ")}</State><time dateTime={item.observedAt}>{item.observedAt}</time><Value>{item.id}</Value></li>)}</ol>}
      <PageControls cursorStack={stack} next={p.nextCursor} onNext={v=>setStack(old=>[...old,v])} onPrevious={()=>setStack(old=>old.slice(0,-1))}/></>}</ReadResult>
  </Panel>;
}
function CustomerData({ctx,row,revision}:{ctx:Context;row:AdminCustomerView;revision:number}){
  const balances=useRead(ctx.client,"balances",{customerId:row.id},ctx.onDenied,revision);
  const entitlements=useRead(ctx.client,"entitlements",{customerId:row.id},ctx.onDenied,revision);
  return <>
    <Panel title="Customer"><Fields values={[["Customer ID",<Value>{row.id}</Value>],["Created",row.createdAt],["Contact scrubbed",row.scrubbed?"Yes":"Not recorded as scrubbed"]]}/>
      <div className="rqxp-buttons"><button type="button" onClick={()=>ctx.go({kind:"payments",customerId:row.id})}>Customer payments</button><button type="button" onClick={()=>ctx.go({kind:"subscriptions",customerId:row.id})}>Customer subscriptions</button></div></Panel>
    <div className="rqxp-grid">
      <Panel title="Credit balances"><ReadResult state={balances}>{b=><div className="rqxp-metrics">{[["Available",b.available],["Held",b.held],["Expired",b.expired]].map(([name,v])=><div key={name}><span>{name}</span><strong>{v}</strong><small>units</small></div>)}</div>}</ReadResult></Panel>
      <Panel title="Entitlements"><ReadResult state={entitlements}>{v=><><Fields values={[["Spendable credits",<Value>{v.spendableCredits}</Value>],["Feature result",v.capped?"Capped at 100 returned codes":"Reported by server"]]}/>
      {v.features.length===0?<Empty/>:<ul className="rqxp-tags">{v.features.map((feature,i)=><li key={feature+":"+i}>{feature}</li>)}</ul>}</>}</ReadResult></Panel>
    </div>
    {ctx.session.role==="owner"&&ctx.session.csrf&&<Panel title="Available requests"><ActionForm {...ctx} action="adjustCredits" fixed={{customerId:row.id}}/></Panel>}
  </>;
}
function CustomerDetail({ctx,id,revision}:{ctx:Context;id:string;revision:number}){
  const state=useRead(ctx.client,"customers",{id,limit:1},ctx.onDenied,revision);
  return <ReadResult state={state}>{page=>page.items[0]?<CustomerData ctx={ctx} row={page.items[0]} revision={revision}/>:<Empty/>}</ReadResult>;
}
function PaymentData({ctx,row,revision}:{ctx:Context;row:AdminPaymentView;revision:number}){
  const fixed={customerId:row.customerId,paymentId:row.id};
  return <>
    <Panel title="Payment">
      <div className="rqxp-amount"><strong>{row.amountMinor}</strong><span>{row.currency} minor units</span></div>
      <Fields values={[["Payment ID",<Value>{row.id}</Value>],["Customer ID",<Value>{row.customerId}</Value>],["Payment state",<State>{row.status}</State>],
        ["Refund state",<State>{row.refundStatus}</State>],["Dispute state",<State>{row.disputeStatus}</State>],["Created",row.createdAt],["Captured",row.capturedAt]]}/>
      <button type="button" onClick={()=>ctx.go({kind:"customer",id:row.customerId})}>View customer</button>
    </Panel>
    <Timeline ctx={ctx} kind="payment" resourceId={row.id} customerId={row.customerId} revision={revision}/>
    {ctx.session.role!=="viewer"&&ctx.session.csrf&&<Panel title="Available requests">
      <ActionForm {...ctx} action="refund" fixed={fixed} currency={row.currency}/>
      {ctx.session.role==="owner"&&<><ActionForm {...ctx} action="exceptionalRefund" fixed={fixed} currency={row.currency}/><ActionForm {...ctx} action="resolveCase" fixed={fixed}/></>}
      <p className="rqxp-muted">Bank retry and unqualified provider operations are unavailable. Refund state is separate from payment and dispute state.</p>
    </Panel>}
  </>;
}
function PaymentDetail({ctx,id,customerId,revision}:{ctx:Context;id:string;customerId:string;revision:number}){
  const state=useRead(ctx.client,"payments",{id,customerId,limit:1},ctx.onDenied,revision);
  return <ReadResult state={state}>{page=>page.items[0]?<PaymentData ctx={ctx} row={page.items[0]} revision={revision}/>:<Empty/>}</ReadResult>;
}
function SubscriptionData({ctx,row,revision}:{ctx:Context;row:AdminSubscriptionView;revision:number}){
  const fixed={customerId:row.customerId,subscriptionId:row.id};
  return <>
    <Panel title="Subscription"><Fields values={[["Subscription ID",<Value>{row.id}</Value>],["Customer ID",<Value>{row.customerId}</Value>],
      ["State",<State>{row.state}</State>],["Trial end",row.trialEnd],["Paid through",row.paidThrough],["Cancellation",row.cancelAt],["Auto renew",row.autoRenew?"Yes":"No"],["Revoked at",row.revokedAt]]}/>
      <button type="button" onClick={()=>ctx.go({kind:"customer",id:row.customerId})}>View customer</button></Panel>
    <Timeline ctx={ctx} kind="subscription" resourceId={row.id} customerId={row.customerId} revision={revision}/>
    {ctx.session.role!=="viewer"&&ctx.session.csrf&&<Panel title="Available requests"><ActionForm {...ctx} action="cancelSubscription" fixed={fixed}/>
      <ActionForm {...ctx} action="extendTrial" fixed={fixed}/><p className="rqxp-muted">Local eligible operations only. Provider-native actions remain unavailable.</p></Panel>}
  </>;
}
function SubscriptionDetail({ctx,id,customerId,revision}:{ctx:Context;id:string;customerId:string;revision:number}){
  const state=useRead(ctx.client,"subscriptions",{id,customerId,limit:1},ctx.onDenied,revision);
  return <ReadResult state={state}>{page=>page.items[0]?<SubscriptionData ctx={ctx} row={page.items[0]} revision={revision}/>:<Empty/>}</ReadResult>;
}
function CredentialCard({ctx,row}:{ctx:Context;row:AdminCredentialView}){
  return <Panel title="Credential metadata"><Fields values={[["Metadata ID",<Value>{row.id}</Value>],["Account ID",<Value>{row.accountId}</Value>],["Provider",row.provider],
    ["Purpose",row.purpose],["Source",row.source],["Version",row.version],["Hint",row.hint],["Activated",row.activatedAt],["Valid until",row.validUntil],["Revoked",row.revokedAt],["Account disabled",row.disabled?"Yes":"No"]]}/>
    {ctx.session.role==="owner"&&ctx.session.csrf&&row.purpose!=="other"&&<ActionForm {...ctx} action="validateCredential" fixed={{accountId:row.accountId,purpose:row.purpose,version:row.version}}/>}
    <p className="rqxp-muted">Metadata is not provider qualification. Replace, rotate and revoke are unavailable. No actual credential value is requested or displayed.</p></Panel>;
}
function CredentialDetail({ctx,id,accountId,location,revision}:{ctx:Context;id:string;accountId:string;location:ListLocation;revision:number}){
  // The list already identified a bounded server cursor. Re-read that same
  // page, never scan history or rely on a cached row to offer a write request.
  const state=useRead(ctx.client,"credentials",pageInput(location),ctx.onDenied,revision);
  return <ReadResult state={state}>{p=>{
    const current=p.items.find(x=>x.id===id&&x.accountId===accountId);
    return current?<CredentialCard ctx={ctx} row={current}/>:<Message error>Metadata is unavailable in this bounded page. Return to credential search.</Message>;
  }}</ReadResult>;
}
function Overview({ctx,revision}:{ctx:Context;revision:number}){
  const health=useRead(ctx.client,"health",{},ctx.onDenied,revision),backlog=useRead(ctx.client,"backlog",{},ctx.onDenied,revision);
  return <>
    <Panel title="Installation health"><ReadResult state={health}>{v=><Fields values={[["Scoped readiness",<State>Ready</State>],["Last successful job",v.lastSuccessfulJobAt]]}/>}</ReadResult><p className="rqxp-muted">Readiness is not a guarantee of provider health or payment settlement.</p></Panel>
    <Panel title="Recovery backlog"><ReadResult state={backlog}>{v=>v.length===0?<Empty/>:<div className="rqxp-metrics">{v.map(b=><div key={b.kind}><span>{b.kind.replaceAll("_"," ")}</span><strong>{b.count}{b.capped?"+":""}</strong>{b.capped&&<small>Capped at 1,000</small>}</div>)}</div>}</ReadResult>
      <p className="rqxp-muted">Counts are bounded server projections; this does not include protected cleanup inventory.</p>
      {ctx.session.role!=="viewer"&&ctx.session.csrf&&<ActionForm {...ctx} action="replayHook" fixed={{}}/>}
    </Panel>
    <Panel title="Not available here"><ul className="rqxp-unavailable"><li>Standalone login, session revoke and reauthentication: use the host app, not this component.</li><li>Credential replace, rotate, revoke; bank-detail retry and protected exports require independent server capabilities.</li><li>Provider-native cancellation/extension, verified external dispute corrections and live provider sends remain unqualified.</li></ul></Panel>
  </>;
}
export function VerifiedDashboard({client,session,book,onDenied}:{client:AdminClient;session:AdminSessionView;book:IntentBook;onDenied:()=>void}){
  const [view,setView]=useState<View>({kind:"overview"}),[revision,setRevision]=useState(0),[changed,setChanged]=useState(false),[navigation,setNavigation]=useState(0);
  const heading=useRef<HTMLHeadingElement>(null);
  const go=(target:View)=>{setChanged(false);setView(target);setNavigation(n=>n+1);};
  useEffect(()=>{if(navigation)heading.current?.focus();},[navigation]);
  const ctx:Context={client,session,book,onDenied,onChanged:()=>setChanged(true),go};
  let body:ReactNode,title:string;
  switch(view.kind){
    case "overview":title="Overview";body=<Overview ctx={ctx} revision={revision}/>;break;
    case "customers":title="Customers";body=<SearchList key={navigation} {...ctx} action="customers" revision={revision} render={r=><ResourceButton onClick={()=>go({kind:"customer",id:r.id})}><span><Value>{r.id}</Value><small>Created {r.createdAt}</small></span><State>{r.scrubbed?"Scrubbed":"Masked"}</State></ResourceButton>}/>;break;
    case "payments":title="Payments";body=<SearchList key={navigation} {...ctx} action="payments" {...(view.customerId?{customerId:view.customerId}:{})} revision={revision} render={r=><ResourceButton onClick={()=>go({kind:"payment",id:r.id,customerId:r.customerId})}><span><Value>{r.id}</Value><small>Customer {r.customerId}</small></span><span><strong>{r.amountMinor} {r.currency} minor units</strong><small>Payment {r.status} · Refund {r.refundStatus} · Dispute {r.disputeStatus}</small></span></ResourceButton>}/>;break;
    case "subscriptions":title="Subscriptions";body=<SearchList key={navigation} {...ctx} action="subscriptions" {...(view.customerId?{customerId:view.customerId}:{})} revision={revision} render={r=><ResourceButton onClick={()=>go({kind:"subscription",id:r.id,customerId:r.customerId})}><span><Value>{r.id}</Value><small>Customer {r.customerId}</small></span><State>{r.state}</State></ResourceButton>}/>;break;
    case "credentials":title="Credential metadata";body=<SearchList key={navigation} {...ctx} action="credentials" {...(view.location?{location:view.location}:{})} revision={revision} render={(r,location)=><ResourceButton onClick={()=>go({kind:"credential",id:r.id,accountId:r.accountId,location})}><span><Value>{r.accountId}</Value><small>{r.provider} · {r.purpose} · version {r.version} · {r.source}</small></span><State>{r.hint}</State></ResourceButton>}/>;break;
    case "customer":title="Customer detail";body=<CustomerDetail key={view.id} ctx={ctx} id={view.id} revision={revision}/>;break;
    case "payment":title="Payment detail";body=<PaymentDetail key={view.id} ctx={ctx} id={view.id} customerId={view.customerId} revision={revision}/>;break;
    case "subscription":title="Subscription detail";body=<SubscriptionDetail key={view.id} ctx={ctx} id={view.id} customerId={view.customerId} revision={revision}/>;break;
    case "credential":title="Credential detail";body=<CredentialDetail key={view.id} ctx={ctx} id={view.id} accountId={view.accountId} location={view.location} revision={revision}/>;break;
  }
  const parents={customer:"customers",payment:"payments",subscription:"subscriptions",credential:"credentials"} as const;
  const section=view.kind in parents?parents[view.kind as keyof typeof parents]:view.kind;
  return <div className="rqxp-layout">
    <nav className="rqxp-nav" aria-label="Administration navigation">
      {(["overview","customers","payments","subscriptions","credentials"] as const).map(k=><button type="button" key={k} aria-current={section===k?"page":undefined} onClick={()=>go({kind:k})}>
        {k==="overview"?"Overview":names[k]}
      </button>)}
    </nav>
    <div className="rqxp-content"><div className="rqxp-page-header"><h2 ref={heading} tabIndex={-1}>{title}</h2>
      <button type="button" onClick={()=>{setRevision(n=>n+1);setChanged(false);}}>Refresh records</button></div>
      {view.kind in parents&&<button type="button" onClick={()=>go(view.kind==="credential"?{kind:"credentials",location:view.location}:{kind:section as Collection})}>← Back to {names[section as Collection].toLowerCase()}</button>}
      {changed&&<Message>Server result recorded. Refresh records to see the latest masked state.</Message>}
      {!session.csrf&&session.role!=="viewer"&&<Message>No write proof is available. View only; contact your host administrator.</Message>}
      {body}
    </div>
  </div>;
}
