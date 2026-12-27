import {useEffect,useState} from "react";
import type { ReactNode } from "react";
import type {AdminInputMap,AdminResultMap} from "@rooqx-pay/core/types";
import type {AdminClient,ReadAction,Failure} from "./api";
import {failureOf,failureText} from "./api";

type ReadState<T>={kind:"loading"}|{kind:"ok";data:T}|{kind:"error";failure:Failure};
/** Each query owns its abort signal. Never paint data for a previous key,
 * even in the render before React runs effect cleanup. */
export function useRead<A extends ReadAction>(client:AdminClient,action:A,input:AdminInputMap[A],onDenied:()=>void,revision=0):ReadState<AdminResultMap[A]> {
  const key=JSON.stringify([action,input,revision]);
  const [state,setState]=useState<{key:string;value:ReadState<AdminResultMap[A]>}>({key:"",value:{kind:"loading"}});
  useEffect(()=>{
    const controller=new AbortController();
    setState({key,value:{kind:"loading"}});
    void client.read(action,input,controller.signal).then(data=>{
      if(!controller.signal.aborted)setState({key,value:{kind:"ok",data}});
    }).catch((e:unknown)=>{
      if(controller.signal.aborted)return;
      const failure=failureOf(e);
      if(failure==="denied"){onDenied();return;}
      setState({key,value:{kind:"error",failure}});
    });
    return()=>controller.abort();
  // The canonical serialized request, not object identity, represents this read.
  },[client,key,onDenied]);
  return state.key===key?state.value:{kind:"loading"};
}
export function Message({children,error=false}:{children:ReactNode;error?:boolean}){
  return <div className={error?"rqxp-message rqxp-message-error":"rqxp-message"} role={error?"alert":"status"}>{children}</div>;
}
export function ReadResult<T>({state,children}:{state:ReadState<T>;children:(value:T)=>ReactNode}){
  if(state.kind==="loading")return <Message>Loading verified records…</Message>;
  if(state.kind==="error")return <Message error>{failureText[state.failure]}</Message>;
  return <>{children(state.data)}</>;
}
export function Fields({values}:{values:readonly [string,ReactNode][]}){
  return <dl className="rqxp-fields">{values.map(([name,value])=><div key={name}><dt>{name}</dt><dd>{value??"Not recorded"}</dd></div>)}</dl>;
}
export function Value({children}:{children:ReactNode}){return <span className="rqxp-mono">{children}</span>;}
