import {useEffect,useId,useRef,useState} from "react";
import type {FormEvent,ReactNode} from "react";
import type {AdminInputMap,AdminSessionView} from "@rooqx-pay/core/types";
import {failureOf,failureText,isUuid,isPositive,isIso} from "./api";
import type {AdminClient,WriteAction,WriteResult,Failure} from "./api";
import type {IntentBook,Prepared} from "./intents";
import {Fields,Message,Value} from "./state";

export const reasonCodes=["customer_request","duplicate","correction","operator_review","compromise","rotation","privacy_request"] as const;
type Field={key:string;label:string;kind:"id"|"positive"|"iso"|"revision"|"select"|"boolean";options?:readonly string[];optional?:boolean};
type Definition={label:string;help:string;fields:readonly Field[];owner:boolean};
export const definitions:Record<WriteAction,Definition>={
  refund:{label:"Reserve refund",help:"Request a refund reservation in exact minor units. The server checks delegated currency and remaining captured capacity. Pending is not paid.",owner:false,fields:[{key:"amountMinor",label:"Amount in minor units",kind:"positive"}]},
  exceptionalRefund:{label:"Reserve exceptional refund",help:"Owner-only; existing refund caps and protection still apply. Reservation does not prove provider settlement.",owner:true,fields:[{key:"amountMinor",label:"Amount in minor units",kind:"positive"},{key:"reverseUnits",label:"Reverse units (optional)",kind:"boolean",optional:true}]},
  cancelSubscription:{label:"Schedule local cancellation",help:"Request the existing protected local scheduled stop. Native provider cancellation is not qualified.",owner:false,fields:[]},
  extendTrial:{label:"Request trial extension",help:"Only an eligible local trial and the host's delegated approved end may be extended. The server decides eligibility.",owner:false,fields:[{key:"end",label:"Requested trial end (ISO UTC)",kind:"iso"}]},
  replayHook:{label:"Replay existing hook delivery",help:"The backlog API only returns counts. Enter a delivery key from a trusted existing dead-letter review; the server verifies scope and state. No new delivery identity is created.",owner:false,fields:[{key:"deliveryKey",label:"Existing delivery UUIDv7",kind:"id"}]},
  adjustCredits:{label:"Adjust credits",help:"Owner-only exact ledger adjustment. An insufficient deduction rolls back; optional expiry is for an upward adjustment only.",owner:true,fields:[{key:"direction",label:"Direction",kind:"select",options:["up","down"]},{key:"units",label:"Exact units",kind:"positive"},{key:"expiresAt",label:"Optional expiry (ISO UTC)",kind:"iso",optional:true}]},
  resolveCase:{label:"Resolve reviewed local case",help:"Case discovery, revision and independent evidence are not exposed by this API. Use only the verified opaque identifiers from a trusted review. No external dispute, loss or settlement correction is supported.",owner:true,fields:[{key:"caseId",label:"Reviewed case UUIDv7",kind:"id"},{key:"revision",label:"Reviewed revision",kind:"revision"},{key:"disposition",label:"Reviewed disposition",kind:"select",options:["accepted_no_fulfillment","reviewed_no_change"]},{key:"evidenceRef",label:"Independent evidence UUIDv7",kind:"id"}]},
  validateCredential:{label:"Validate credential metadata",help:"Check this known account/version against independently installed evidence. No credential value is requested. For historical ownership, enter both existing customer and payment IDs or leave both blank.",owner:true,fields:[{key:"customerId",label:"Optional historical customer UUIDv7",kind:"id",optional:true},{key:"paymentId",label:"Optional historical payment UUIDv7",kind:"id",optional:true}]}
};
function label(key:string){return ({customerId:"Customer ID",paymentId:"Payment ID",subscriptionId:"Subscription ID",accountId:"Account ID",purpose:"Purpose",version:"Version"} as Record<string,string>)[key]??key;}
type IntentValues=Record<string,string|number|boolean>;
/** Validate only wire shape, never derive entitlement, delegated limit or payment authority. */
export function buildIntent(action:WriteAction,fixed:Record<string,string|number>,form:Record<string,string>,reason:string):IntentValues|null {
  if(!reasonCodes.includes(reason as typeof reasonCodes[number]))return null;
  const fixedKeys:Record<WriteAction,readonly string[]>={refund:["customerId","paymentId"],exceptionalRefund:["customerId","paymentId"],
    cancelSubscription:["customerId","subscriptionId"],extendTrial:["customerId","subscriptionId"],replayHook:[],adjustCredits:["customerId"],
    resolveCase:["customerId","paymentId"],validateCredential:["accountId","purpose","version"]};
  if(Object.keys(fixed).length!==fixedKeys[action].length||!fixedKeys[action].every(k=>Object.hasOwn(fixed,k)))return null;
  for(const key of fixedKeys[action]){
    const v=fixed[key];
    if(key==="version"){if(typeof v!=="number"||!Number.isSafeInteger(v)||v<1||v>2147483647)return null;}
    else if(key==="purpose"){if(v!=="api"&&v!=="signing")return null;}
    else if(typeof v!=="string"||!isUuid(v))return null;
  }
  const result:IntentValues={...fixed,reason};
  for(const field of definitions[action].fields){
    const value=form[field.key]??"";
    if(value===""&&field.optional)continue;
    const valid=field.kind==="id"?isUuid(value):field.kind==="positive"?isPositive(value):field.kind==="iso"?isIso(value):
      field.kind==="revision"?/^(0|[1-9][0-9]{0,18})$/.test(value):field.kind==="boolean"?["true","false"].includes(value):field.options?.includes(value);
    if(!valid)return null;
    result[field.key]=field.kind==="boolean"?value==="true":value;
  }
  if(action==="adjustCredits"&&result.direction==="down"&&result.expiresAt!==undefined)return null;
  if(action==="validateCredential"&&((result.customerId===undefined)!==(result.paymentId===undefined)))return null;
  return result;
}
type Review={values:IntentValues;prepared:Prepared};
function Result({value}:{value:WriteResult}){
  const labels={reserved:"Refund reservation recorded — not paid",refund_recorded:"Refund record returned — review recorded status",completed:"Server recorded completed",not_applied:"Server recorded not applied",eligible:"Server verified eligible metadata"};
  return <Message><strong>{labels[value.state]}</strong><p>Recorded ID: <Value>{value.id}</Value></p>{value.detail&&<p>{value.detail}</p>}</Message>;
}
export function ActionForm({client,session,action,fixed,currency,book,onDenied,onChanged}:{
  client:AdminClient;session:AdminSessionView;action:WriteAction;fixed:Record<string,string|number>;currency?:string;
  book:IntentBook;onDenied:()=>void;onChanged:()=>void;
}){
  const d=definitions[action],uid=useId(), [form,setForm]=useState<Record<string,string>>({}),[reason,setReason]=useState(""),
    [review,setReview]=useState<Review|null>(null),[busy,setBusy]=useState(false),[result,setResult]=useState<WriteResult|null>(null),
    [failure,setFailure]=useState<Failure|null>(null),[formError,setFormError]=useState(false),[prepBusy,setPrepBusy]=useState(false);
  const alive=useRef(false), pending=useRef<{controller:AbortController;prepared:Prepared}|null>(null);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;if(pending.current){pending.current.controller.abort();book.finish(pending.current.prepared,"unknown");pending.current=null;}};},[book]);
  const permittedRole=session.role==="owner"||(!d.owner&&session.role==="operator");
  if(!permittedRole||!session.csrf)return null;
  async function prepare(e:FormEvent){e.preventDefault();if(prepBusy||busy)return;setFormError(false);setFailure(null);
    const values=buildIntent(action,fixed,form,reason);
    if(!values){setFormError(true);return;}
    setPrepBusy(true);
    try{const prepared=await book.prepare(action,values);if(alive.current){setReview({values,prepared});setResult(null);}}
    catch{if(alive.current)setFailure("unavailable");}finally{if(alive.current)setPrepBusy(false);}
  }
  async function submit(){
    if(!review||busy||!session.csrf)return;
    if(!book.begin(review.prepared))return;
    // Never dispatch with a locally expired proof. Server still verifies the
    // actual clock, authority, scope and delegated limits on every call.
    if(Number(session.csrf.split(".")[0])<=Date.now()||(session.expiresAt&&Date.parse(session.expiresAt)<=Date.now())){
      book.finish(review.prepared,"denied");onDenied();return;
    }
    const controller=new AbortController();pending.current={controller,prepared:review.prepared};setBusy(true);setFailure(null);setResult(null);
    try{
      const input={...review.values,commandId:review.prepared.entry.commandId} as AdminInputMap[WriteAction];
      const received=await client.write(action,input,session.csrf,controller.signal,currency);
      if(controller.signal.aborted||!alive.current)return;
      book.finish(review.prepared,received);setResult(received);onChanged();
    }catch(e){
      if(controller.signal.aborted||!alive.current)return;
      const kind=failureOf(e);book.finish(review.prepared,kind);
      if(kind==="denied"){onDenied();return;}setFailure(kind);
    }finally{
      if(pending.current?.controller===controller)pending.current=null;
      if(alive.current&&!controller.signal.aborted)setBusy(false);
    }
  }
  function edit(){setReview(null);setResult(null);setFailure(null);setFormError(false);}
  return <details className="rqxp-action">
    <summary>{d.label}</summary><p className="rqxp-muted">{d.help}</p>
    <p className="rqxp-muted">The verified role permits showing this request. Delegated permissions, limits and recent host authentication are checked by the server, not this screen.</p>
    {Object.keys(fixed).length>0&&<Fields values={Object.entries(fixed).map(([k,v])=>[label(k),<Value key={k}>{v}</Value>])}/>}
    {review? <div className="rqxp-confirm" aria-label="Confirm request">
      <h4>Confirm {d.label.toLowerCase()}</h4>
      <Fields values={Object.entries(review.values).map<[string,ReactNode]>(([k,v])=>[d.fields.find(f=>f.key===k)?.label??label(k),<Value key={k}>{String(v)}{k==="amountMinor"&&currency?" "+currency+" minor units":""}</Value>]).concat([["Command ID",<Value key="command">{review.prepared.entry.commandId}</Value>]])}/>
      <p>{review.prepared.entry.state==="unknown"?"A previous outcome may be unknown. This explicitly replays the identical command; do not create a second command to retry it.":"The server determines whether the action is authorized and applies the protected domain rules."}</p>
      {result&&<Result value={result}/>}
      {failure&&<Message error>{failureText[failure]}</Message>}
      <div className="rqxp-buttons">
        <button className="rqxp-primary" type="button" disabled={busy} onClick={()=>void submit()}>{busy?"Submitting…":review.prepared.entry.state==="prepared"?"Confirm request":"Explicitly replay same command"}</button>
        <button type="button" disabled={busy} onClick={edit}>Edit request</button>
      </div>
    </div>:<form onSubmit={e=>void prepare(e)} className="rqxp-form">
      {d.fields.map(f=><label key={f.key} htmlFor={uid+f.key}>{f.label}
        {f.kind==="select"||f.kind==="boolean"?<select id={uid+f.key} value={form[f.key]??""} onChange={e=>setForm(old=>({...old,[f.key]:e.target.value}))}>
          <option value="">{f.optional?"Use server default":"Select…"}</option>{(f.kind==="boolean"?["true","false"]:f.options??[]).map(o=><option key={o} value={o}>{o}</option>)}
        </select>:<input id={uid+f.key} value={form[f.key]??""} onChange={e=>setForm(old=>({...old,[f.key]:e.target.value}))}
          autoComplete="off" spellCheck={false} inputMode={f.kind==="positive"||f.kind==="revision"?"numeric":"text"} maxLength={f.kind==="id"?36:f.kind==="iso"?32:19}
          placeholder={f.kind==="iso"?"YYYY-MM-DDTHH:mm:ss.sssZ":f.kind==="id"?"UUIDv7":undefined}/>}
      </label>)}
      <label htmlFor={uid+"reason"}>Reason code<select id={uid+"reason"} value={reason} onChange={e=>setReason(e.target.value)}><option value="">Select reason…</option>{reasonCodes.map(r=><option key={r} value={r}>{r.replaceAll("_"," ")}</option>)}</select></label>
      {formError&&<Message error>Enter canonical identifiers, exact positive integer strings, UTC dates, and an allowed reason. Check required fields and paired historical IDs.</Message>}
      {failure&&<Message error>{failureText[failure]}</Message>}
      <button className="rqxp-primary" disabled={prepBusy} type="submit">{prepBusy?"Preparing…":"Review request"}</button>
    </form>}
  </details>;
}
