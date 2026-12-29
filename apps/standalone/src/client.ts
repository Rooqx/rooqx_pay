import {createRoot} from "react-dom/client";
import {standaloneAdminUI} from "@rooqx-pay/dashboard/standalone";
import type {StandaloneConfig} from "@rooqx-pay/dashboard/standalone";
import "@rooqx-pay/dashboard/styles.css";
import "./shell.css";
const root=createRoot(document.getElementById("root")!);
void (async()=>{
  try {
    const response=await fetch("/config.json",{credentials:"same-origin",mode:"same-origin",redirect:"error",cache:"no-store"});
    if(!response.ok)throw new Error();
    root.render(standaloneAdminUI(await response.json() as StandaloneConfig));
  }catch{root.render(standaloneAdminUI({mode:"disabled",environment:null}));}
})();
