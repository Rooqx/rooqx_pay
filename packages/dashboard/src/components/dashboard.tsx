"use client";
import {useCallback,useEffect,useRef,useState} from "react";
import type {Environment,AdminSessionView} from "@rooqx-pay/core/types";
import {AdminFailure,failureOf,failureText,makeClient} from "./api";
import type {AdminClient,Failure} from "./api";
import {IntentBook} from "./intents";
import {Message} from "./state";
import {VerifiedDashboard} from "./views";

export interface RooqxPayDashboardProps {
  /** Exact same-origin mount of the shared admin handler; default /api/pay/admin. */
  apiBaseUrl?:string;
  /** Optional consistency check only. The verified server session owns the environment. */
  environment?:Environment;
  /**
   * Host-owned, opaque auth/scope revision. Change on login, logout, impersonation,
   * account, role or environment changes (or remount). It grants no authority.
   * Same-role actor identity is not exposed by the session API.
   */
  sessionVersion?:string|number;
  /** Optional host navigation callback. Never receives credentials, proof or command data. */
  onReauthenticate?:()=>void;
}
type Gate={kind:"checking"}|{kind:"blocked";message:string}|{kind:"verified";session:AdminSessionView;client:AdminClient;generation:number};

/** Embedded React administration view. Authorization is always server-enforced;
 * the host must invalidate this component when its authenticated actor changes. */
export function RooqxPayDashboard(props:RooqxPayDashboardProps){
  // Keying the entire in-memory boundary prevents even a transient render of
  // the previous actor or installation when the authenticated host switches.
  const key=JSON.stringify([props.apiBaseUrl??"/api/pay/admin",props.environment??null,props.sessionVersion??null]);
  return <DashboardGate key={key} {...props}/>;
}
function DashboardGate({apiBaseUrl="/api/pay/admin",environment,onReauthenticate}:RooqxPayDashboardProps){
  const [gate,setGate]=useState<Gate>({kind:"checking"}),[generation,setGeneration]=useState(0);
  const book=useRef<IntentBook|null>(null);if(!book.current)book.current=new IntentBook();
  const lastPrincipal=useRef<string|null>(null),sessionRequest=useRef<AbortController|null>(null);
  const refresh=useCallback(()=>{
    sessionRequest.current?.abort();setGate({kind:"checking"});setGeneration(n=>n+1);
  },[]);
  const deny=useCallback(()=>{
    sessionRequest.current?.abort();
    setGate({kind:"blocked",message:failureText.denied});
  },[]);
  useEffect(()=>{
    if(document.visibilityState==="hidden")return;
    const controller=new AbortController();sessionRequest.current=controller;
    let client:AdminClient;
    try{client=makeClient(apiBaseUrl,window.location.origin);}catch{
      setGate({kind:"blocked",message:"The administration URL is not the exact same-origin mount. Verify host configuration."});return()=>controller.abort();
    }
    void client.read("session",{},controller.signal).then(session=>{
      if(controller.signal.aborted)return;
      if(environment!==undefined&&environment!==session.environment){book.current?.clear();setGate({kind:"blocked",message:"Environment mismatch. No administration data is displayed."});return;}
      if(session.expiresAt!==null&&Date.parse(session.expiresAt)<=Date.now())throw new AdminFailure("denied");
      const principal=session.role+":"+session.environment;
      if(lastPrincipal.current!==null&&lastPrincipal.current!==principal)book.current?.clear();
      lastPrincipal.current=principal;
      setGate({kind:"verified",session,client,generation});
    }).catch((e:unknown)=>{
      if(controller.signal.aborted)return;
      const kind:Failure=failureOf(e);setGate({kind:"blocked",message:failureText[kind]});
    });
    return()=>controller.abort();
  },[apiBaseUrl,environment,generation]);
  useEffect(()=>{
    // Access is reverified on return to the document and host back/forward.
    // Hidden documents never keep a visible prior verified view.
    const changed=()=>{if(document.visibilityState==="hidden"){sessionRequest.current?.abort();setGate({kind:"checking"});}else refresh();};
    const focused=()=>{if(document.visibilityState!=="hidden")refresh();};
    window.addEventListener("focus",focused);window.addEventListener("popstate",refresh);
    document.addEventListener("visibilitychange",changed);
    return()=>{window.removeEventListener("focus",focused);window.removeEventListener("popstate",refresh);document.removeEventListener("visibilitychange",changed);
      sessionRequest.current?.abort();book.current?.clear();};
  },[refresh]);
  useEffect(()=>{
    if(gate.kind!=="verified"||!gate.session.expiresAt)return;
    const end=Date.parse(gate.session.expiresAt);
    const timer=setTimeout(deny,Math.max(0,Math.min(end-Date.now(),2147483647)));
    return()=>clearTimeout(timer);
  },[gate,deny]);
  return <section className="rqxp-dashboard" aria-label="Rooqx Pay administration">
    <header className="rqxp-header">
      <div className="rqxp-brand"><span className="rqxp-brand-mark" aria-hidden="true">R</span><div><div className="rqxp-brand-name">Rooqx Pay</div><p>Administration dashboard</p></div></div>
      {gate.kind==="verified"&&<div className="rqxp-header-status">
        <span className={"rqxp-environment "+(gate.session.environment==="test"?"rqxp-test":"rqxp-live")}>{gate.session.environment.toUpperCase()} environment</span>
        <span className="rqxp-role">{gate.session.role}</span><button type="button" onClick={refresh}>Verify access</button>
      </div>}
    </header>
    {gate.kind==="checking"?<div className="rqxp-gate"><Message>Verifying host session…</Message></div>:
      gate.kind==="blocked"?<div className="rqxp-gate"><h2>Administration unavailable</h2><Message error>{gate.message}</Message>
        <div className="rqxp-buttons"><button type="button" onClick={refresh}>Verify access</button>
          {onReauthenticate&&<button type="button" onClick={()=>onReauthenticate()}>Reauthenticate with host</button>}</div>
        <p className="rqxp-muted">Sign in or reauthenticate through your host app. Previously displayed records are cleared. If a command was interrupted, reconcile its outcome before explicitly replaying the identical command.</p>
      </div>:<VerifiedDashboard key={gate.generation} client={gate.client} session={gate.session} book={book.current} onDenied={deny}/>}
    <footer className="rqxp-footer">Server-authoritative records · No provider credentials in this interface</footer>
  </section>;
}
