// Offline rehearsal only: no npm publish, registry credentials or tags.
import { basename, dirname, join, resolve } from "node:path";
import { copyFileSync, existsSync, lstatSync, readFileSync, readdirSync, realpathSync, constants } from "node:fs";
import { validateSet, verifyArtifact, verifyStagedSet } from "./release.mjs";
import assert from "node:assert/strict";
const [manifestFile,stage,mode,...rest]=process.argv.slice(2);
try {
  assert(manifestFile&&stage&&!rest.length&&(!mode||mode==="--interrupt-after-first"),"usage: stage.mjs manifest stage [--interrupt-after-first]");
  const source=dirname(resolve(manifestFile)),target=resolve(stage);
  assert(realpathSync(target)===target&&target!==source&&lstatSync(target).isDirectory(),"dedicated staging directory required");
  const manifest=validateSet(JSON.parse(readFileSync(manifestFile)).packages);
  const expected=new Set(manifest.packages.map(p=>p.filename));
  // Validate the complete source set and every previously committed artifact before copying anything.
  assert(readdirSync(target).every(f=>expected.has(f)),"unrecognized staged file");
  for(const p of manifest.packages) {
    verifyArtifact(p,join(source,p.filename));
    if(existsSync(join(target,p.filename)))verifyArtifact(p,join(target,p.filename));
  }
  for(const p of manifest.packages) {
    const to=join(target,p.filename);
    if(!existsSync(to)) {
      copyFileSync(join(source,p.filename),to,constants.COPYFILE_EXCL);
      verifyArtifact(p,to);
      console.log("staged",p.name,basename(to),p.sha256);
      if(mode){process.exitCode=75;break;}
    }
  }
  if(!process.exitCode){verifyStagedSet(manifest,target);console.log("complete fixed set ready for local consumer rehearsal only");}
} catch(error) {
  console.error(error.message);process.exitCode=1;
}
