// Verify that a physical /app walk covers every readable symlink target.
// An absent target has no readable bytes, but any existing escaping target
// or unknown filesystem error must fail closed rather than skip content.
import fs from "node:fs";
import path from "node:path";

try {
  if (process.argv.length !== 3 || !path.isAbsolute(process.argv[2])) throw new Error("absolute scan root required");
  const requested = path.resolve(process.argv[2]);
  const root = fs.realpathSync(requested);
  if (root !== requested || !fs.lstatSync(root).isDirectory()) {
    throw new Error("invalid scan root");
  }
  let valid = 0;
  let dangling = 0;
  let files = 0;
  function walk(directory) {
    for (const name of fs.readdirSync(directory)) {
      const entry = path.join(directory, name);
      const stat = fs.lstatSync(entry);
      if (stat.isDirectory()) {
        walk(entry);
      } else if (stat.isFile()) {
        files++;
      } else if (stat.isSymbolicLink()) {
        let target;
        try {
          target = fs.realpathSync(entry);
        } catch (error) {
          if (error?.code !== "ENOENT") throw error;
          dangling++;
          continue;
        }
        if (target !== root && !target.startsWith(root + path.sep)) {
          throw new Error("readable symlink target escapes scan root");
        }
        const targetStat = fs.statSync(target);
        if (!targetStat.isFile() && !targetStat.isDirectory()) {
          throw new Error("unsupported symlink target type");
        }
        valid++;
      } else {
        throw new Error("unsupported filesystem entry");
      }
    }
  }
  walk(root);
  if (files === 0) throw new Error("empty runtime tree");
  console.log(`COMPOSE_LINK_COVERAGE_OK files=${files} valid=${valid} dangling=${dangling}`);
} catch {
  // Paths or file contents can themselves carry sensitive values.
  console.error("COMPOSE_LINK_COVERAGE_FAILED");
  process.exitCode = 1;
}
