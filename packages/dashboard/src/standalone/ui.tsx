import {useCallback,useEffect,useRef,useState} from "react";
import type {FormEvent} from "react";
import {RooqxPayDashboard} from "../index";
import {decodeSession} from "../components/api";
import {uuidV7} from "../components/intents";
import {bindDashboard,sessionRequest,validProof,validRevision} from "./transport";
import type {AdminSessionView} from "@rooqx-pay/core/types";

export type StandaloneConfig={mode:"standalone"|"local_preview";environment:"test"|"live"}|{mode:"disabled";environment:null};
type Session={view:AdminSessionView;revision:string};
type Prompt="login"|"reauthenticate"|"revoke"|"logout";

function configOf(value:unknown):StandaloneConfig {
  if(!value||typeof value!=="object"||!("mode" in value)||!("environment" in value)||Object.keys(value).length!==2)throw new Error("Invalid standalone configuration");
  if(value.mode==="disabled"&&value.environment===null)return {mode:"disabled",environment:null};
  if(value.mode==="local_preview"&&value.environment==="test")return {mode:"local_preview",environment:"test"};
  if(value.mode==="standalone"&&(value.environment==="test"||value.environment==="live"))return {mode:"standalone",environment:value.environment};
  throw new Error("Invalid standalone configuration");
}
/** Opt-in dedicated SPA; requires explicit validated configuration. Never
 * mount this alongside an embedded dashboard or multiple standalone roots. */
export function standaloneAdminUI(config:StandaloneConfig){
  return <Standalone config={configOf(config)}/>;
}

function Standalone({config}:{config:StandaloneConfig}){
  const [session,setSession]=useState<Session|null>(null),[message,setMessage]=useState("Verify your session to continue.");
  const [prompt,setPrompt]=useState<Prompt|null>(null),[busy,setBusy]=useState(false);
  const current=useRef<Session|null>(null),operation=useRef<AbortController|null>(null),unbind=useRef<(()=>void)|null>(null);
  const channel=useRef<BroadcastChannel|null>(null),revokeId=useRef<{revision:string;id:string}|null>(null);
  const drop=useCallback((notice:string)=>{
    operation.current?.abort();operation.current=null;unbind.current?.();unbind.current=null;
    current.current=null;setSession(null);setPrompt(null);setBusy(false);setMessage(notice);
  },[]);
  const broadcast=()=>channel.current?.postMessage("session-changed");
  const adopt=(next:Session)=>{
    unbind.current?.();current.current=next;
    if(revokeId.current?.revision!==next.revision)revokeId.current=null;
    unbind.current=bindDashboard(next.revision,()=>drop("Session changed or access denied. Verify again."));
    setSession(next);setMessage("");setPrompt(null);setBusy(false);
  };
  async function verify(signal:AbortSignal,expected?:string):Promise<Session>{
    const reply=await sessionRequest("session",signal,expected?{revision:expected}:undefined);
    if(reply.status!==200||!validRevision(reply.revision)||expected&&expected!==reply.revision)throw new Error("Denied");
    const view=decodeSession(reply.value);
    if(view.environment!==config.environment||config.mode==="standalone"&&(view.role!=="owner"||!view.csrf||!view.expiresAt||Date.parse(view.expiresAt)<=Date.now())||
      config.mode==="local_preview"&&(view.role!=="viewer"||view.csrf!==null||view.expiresAt!==null))throw new Error("Denied");
    return {view,revision:reply.revision};
  }
  function begin(){
    if(operation.current)return null;
    const controller=new AbortController();operation.current=controller;setBusy(true);return controller;
  }
  function finish(controller:AbortController){
    if(operation.current===controller){operation.current=null;setBusy(false);}
  }
  async function check(){
    const controller=begin();if(!controller)return;
    try{const next=await verify(controller.signal);if(!controller.signal.aborted)adopt(next);}
    catch{if(!controller.signal.aborted){drop(config.mode==="local_preview"?"Preview unavailable.":"No verified session. Sign in to continue.");}}
    finally{finish(controller);}
  }
  useEffect(()=>{
    // Broadcast only invalidation, never proof, identity, credentials or data.
    if(typeof BroadcastChannel!=="undefined"){
      const bc=new BroadcastChannel("rqxp-standalone-session");channel.current=bc;
      bc.onmessage=()=>drop("Session changed in another tab. Verify before continuing.");
    }
    const hidden=()=>{if(document.visibilityState==="hidden")drop("Session hidden. Verify again to continue.");};
    const leave=()=>drop("Verify again to continue.");
    document.addEventListener("visibilitychange",hidden);window.addEventListener("pagehide",leave);window.addEventListener("popstate",leave);
    return()=>{operation.current?.abort();unbind.current?.();channel.current?.close();channel.current=null;
      document.removeEventListener("visibilitychange",hidden);window.removeEventListener("pagehide",leave);window.removeEventListener("popstate",leave);};
  },[drop]);
  useEffect(()=>{
    if(!session)return;
    const controller=new AbortController();
    const refresh=async()=>{
      try{await verify(controller.signal,session.revision);}
      catch{if(!controller.signal.aborted&&current.current===session)drop("Session expired, revoked or changed. Verify again.");}
    };
    const timer=setInterval(()=>{void refresh();},10000);
    const focus=()=>{void refresh();};window.addEventListener("focus",focus);
    const expiry=session.view.expiresAt?setTimeout(()=>drop("Session expired. Sign in again."),Math.max(0,Date.parse(session.view.expiresAt)-Date.now())):undefined;
    return()=>{controller.abort();clearInterval(timer);clearTimeout(expiry);window.removeEventListener("focus",focus);};
  },[session,drop]);
  async function submit(event:FormEvent<HTMLFormElement>){
    event.preventDefault();if(!prompt)return;
    const form=event.currentTarget,values=new FormData(form);
    const secret=String(values.get("secret")??"");form.reset();
    const action=prompt,previous=current.current,controller=begin();if(!controller)return;
    // Hide the previous actor, abort its active dashboard requests before any
    // cookie-changing request, and invalidate sibling tabs before and after.
    unbind.current?.();unbind.current=null;current.current=null;setSession(null);broadcast();
    setPrompt(null);setMessage("Verifying request…");
    try{
      let proof:string,revision:string|undefined;
      if(action==="login"){
        const challenge=await sessionRequest("login",controller.signal);
        if(challenge.status!==200||!challenge.value||typeof challenge.value!=="object"||!("csrf" in challenge.value)||!validProof(challenge.value.csrf))throw new Error("Denied");
        proof=challenge.value.csrf;
      }else{
        if(!previous)throw new Error("Denied");
        const verified=await verify(controller.signal,previous.revision);
        if(!verified.view.csrf)throw new Error("Denied");
        proof=verified.view.csrf;revision=verified.revision;
      }
      if(action==="revoke"&&revision&&revokeId.current?.revision!==revision)revokeId.current={revision,id:uuidV7()};
      const body=action==="login"||action==="reauthenticate"?{secret}:action==="revoke"?
        {commandId:revokeId.current!.id,reason:"compromise"}:{};
      const reply=await sessionRequest(action==="revoke"?"sessions/revoke":action,controller.signal,
        {body,proof,...(revision?{revision}:{})});
      if(controller.signal.aborted)return;
      if(reply.status!==200){
        setMessage(reply.status===429?"Too many attempts. Wait 15 minutes before trying again.":"Request denied or unavailable. Verify the session before retrying.");return;
      }
      if(action==="login"||action==="reauthenticate"){
        if(!validRevision(reply.revision))throw new Error("Missing issued revision");
        const next=await verify(controller.signal,reply.revision);
        if(!controller.signal.aborted)adopt(next);
      }else{
        if(!reply.value||typeof reply.value!=="object"||!("status" in reply.value)||reply.value.status!=="revoked")
          throw new Error("Uncertain revocation");
        revokeId.current=null;setMessage(action==="logout"?"Signed out.":"All sessions revoked.");
      }
    }catch{if(!controller.signal.aborted)setMessage("Outcome unknown or access denied. Verify the current session before retrying. Do not repeat interrupted financial commands without reconciliation.");}
    finally{broadcast();finish(controller);}
  }
  return <div className="rqxp-standalone">
    <section className="rqxp-dashboard" aria-label="Standalone session">
      <header className="rqxp-header"><div className="rqxp-brand"><span className="rqxp-brand-mark" aria-hidden="true">R</span><div className="rqxp-brand-name">Rooqx Pay · Standalone</div></div>
        {config.environment&&<span className={"rqxp-environment "+(config.environment==="test"?"rqxp-test":"rqxp-live")}>{config.environment.toUpperCase()} installation</span>}</header>
      <div className="rqxp-gate">
        {config.mode==="disabled"?<p role="alert">Administration is disabled. Configure this installation on the server.</p>:<>
          {message&&<p role="status">{message}</p>}
          {!prompt&&<div className="rqxp-buttons">
            {!session&&!busy&&<button type="button" onClick={()=>void check()}>Verify session</button>}
            {!session&&config.mode==="standalone"&&!busy&&<button type="button" className="rqxp-primary" onClick={()=>setPrompt("login")}>Sign in</button>}
            {session&&config.mode==="standalone"&&<>
              <button type="button" onClick={()=>setPrompt("reauthenticate")}>Reauthenticate</button>
              <button type="button" onClick={()=>setPrompt("logout")}>Sign out</button>
              <button type="button" onClick={()=>setPrompt("revoke")}>Revoke all sessions</button>
            </>}
            {session&&config.mode==="local_preview"&&<button type="button" onClick={()=>drop("Preview ended.")}>End preview</button>}
          </div>}
          {prompt&&<form className="rqxp-form" onSubmit={event=>void submit(event)} key={prompt}>
            {(prompt==="login"||prompt==="reauthenticate")?<label>Installation admin secret<input name="secret" type="password" autoComplete="off" required maxLength={256}/></label>:
              <p>{prompt==="revoke"?"Revoke every session for this installation (reason: compromise). Recent reauthentication required.":"Revoke the current session and clear the dashboard?"}</p>}
            <button type="submit" className="rqxp-primary" disabled={busy}>{prompt==="login"?"Confirm sign in":prompt==="reauthenticate"?"Confirm reauthentication":prompt==="revoke"?"Confirm revocation":"Confirm sign out"}</button>
            <button type="button" onClick={()=>setPrompt(null)}>Cancel</button>
          </form>}
        </>}
      </div>
    </section>
    {session&&<div hidden={!!prompt}><RooqxPayDashboard environment={session.view.environment} sessionVersion={session.revision} {...(config.mode==="standalone"?{onReauthenticate:()=>setPrompt("reauthenticate")}:{})}/></div>}
  </div>;
}
