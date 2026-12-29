import {defineConfig} from "tsup";
export default defineConfig({
  entry:{client:"src/client.ts"},outDir:"dist/assets",platform:"browser",format:["esm"],target:"es2022",
  clean:true,minify:true,sourcemap:false, noExternal:["react","react-dom","@rooqx-pay/dashboard"],
  define:{"process.env.NODE_ENV":'"production"'}
});
