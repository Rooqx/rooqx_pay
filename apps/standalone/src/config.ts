import type {PayConfig} from "@rooqx-pay/core";

export type Mode = "disabled"|"standalone"|"local_preview";
export interface Settings {
  mode:Mode; origin:string; hostname:string; port:number;
  tls?:{keyFile:string;certFile:string}; pay?:PayConfig;
}
const invalid=():never=>{throw new Error("Invalid standalone configuration");};
function required(env:NodeJS.ProcessEnv,key:string):string {
  const value=env[key];return value&&value.trim()===value?value:invalid();
}

/** Runtime-only installation configuration; core validates the actual keys and
 * scope. Missing mode is disabled, never an implicit local preview. */
export function settings(env:NodeJS.ProcessEnv):Settings {
  const mode=env.RQXP_ADMIN_MODE??"disabled";
  if(mode!=="disabled"&&mode!=="standalone"&&mode!=="local_preview")return invalid();
  const port=Number(env.PORT??"3001");
  if(!Number.isInteger(port)||port<1||port>65535)return invalid();
  const hostname=env.RQXP_BIND??"127.0.0.1";
  if(!["127.0.0.1","::1","0.0.0.0"].includes(hostname))return invalid();
  const origin=env.RQXP_APP_ORIGIN??"http://127.0.0.1:"+port;
  const url=new URL(origin);
  if(url.origin!==origin||!["http:","https:"].includes(url.protocol)||url.username||url.password)return invalid();
  const result:Settings={mode,origin,hostname,port};
  if(url.protocol==="https:")result.tls={keyFile:required(env,"RQXP_TLS_KEY_FILE"),certFile:required(env,"RQXP_TLS_CERT_FILE")};
  if(mode==="disabled")return result;
  const environment=required(env,"RQXP_ENVIRONMENT"),deployment=required(env,"RQXP_DEPLOYMENT");
  if(environment!=="test"&&environment!=="live"||deployment!=="local"&&deployment!=="deployed")return invalid();
  // HTTP and preview are direct loopback development only, never Docker bridge
  // or an untrusted reverse proxy masquerading as a local peer.
  if(deployment==="local"&&(environment!=="test"||env.NODE_ENV==="production"||env.VERCEL==="1"||env.VERCEL==="true"))return invalid();
  if(url.protocol==="http:"&&(deployment!=="local"||!["127.0.0.1","::1"].includes(hostname)||!["localhost","127.0.0.1","[::1]"].includes(url.hostname)||Number(url.port||80)!==port))return invalid();
  if(mode==="local_preview"&&(deployment!=="local"||!["127.0.0.1","::1"].includes(hostname)||!["localhost","127.0.0.1","[::1]"].includes(url.hostname)||
    Object.entries(env).some(([k,v])=>/^(STRIPE|PAYSTACK|FLUTTERWAVE)_/.test(k)&&!!v)||!!env.ROOQX_ADMIN_SECRET))return invalid();
  const version=Number(env.RQXP_ADMIN_SECRET_VERSION??"1");
  if(!Number.isSafeInteger(version)||version<1||version>2147483647)return invalid();
  result.pay={environment,deployment,database:required(env,"DATABASE_URL"),schema:env.RQXP_SCHEMA??"rooqx_pay",
    projectId:required(env,"RQXP_PROJECT_ID"),privacy:{installationId:required(env,"RQXP_INSTALLATION_ID"),readinessNonce:required(env,"RQXP_READINESS_NONCE")},
    appOrigin:origin,allowedDestinations:["/"],authorize:()=>null,
    admin:mode==="standalone"?{mode,secretVersion:version}:{mode}};
  return result;
}
