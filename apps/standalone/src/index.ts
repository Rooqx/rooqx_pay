import {settings} from "./config";
import {createStandaloneServer} from "./server";
try {
  const config=settings(process.env);
  const service=createStandaloneServer(config,new URL("./assets/",import.meta.url));
  service.server.on("error",()=>{console.error("Standalone listener unavailable");void service.close().finally(()=>{process.exitCode=1;});});
  service.server.listen(config.port,config.hostname,()=>console.log("Standalone listener ready"));
  for(const signal of ["SIGTERM","SIGINT"] as const)process.once(signal,()=>{
    void service.close().catch(()=>{console.error("Standalone shutdown incomplete");process.exitCode=1;});
  });
} catch {
  // Configuration and TLS errors may contain paths or credential material.
  console.error("Standalone startup refused");process.exitCode=1;
}
