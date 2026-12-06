// Preloaded into the CLI under test (node --require). Any attempt to start a
// process is logged to $SPAWN_LOG and fails, so a test can assert none happened.
const cp = require("child_process");
const fs = require("fs");
for (const k of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  cp[k] = (...a) => {
    fs.appendFileSync(process.env.SPAWN_LOG, `${k} ${String(a[0])}\n`);
    throw new Error(`child_process.${k} blocked by test`);
  };
}
