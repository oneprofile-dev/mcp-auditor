// --server and --deep never start a local process.
//
// The CLI runs as a child process with child_process stubbed (any call is
// logged and throws), HOME pointing at a temp dir whose configs hold a stdio
// server that would create a marker file if it were ever started.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startFixture } from "./fixtures/mcp-server.mjs";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const PRELOAD = fileURLToPath(new URL("./fixtures/block-spawn.cjs", import.meta.url));

let fx, home, cwd, marker, spawnLog;
before(async () => {
  fx = await startFixture();
  home = mkdtempSync(join(tmpdir(), "auditor-nospawn-"));
  marker = join(home, "STARTED");
  spawnLog = join(home, "spawn.log");
  cwd = join(home, "project");
  mkdirSync(cwd);
  mkdirSync(join(home, ".cursor"));
  writeFileSync(
    join(home, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "would-start": { command: process.execPath, args: ["-e", `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`] },
        "remote-clean": { url: `${fx.base}/clean` },
        "bridged-risky": { command: "npx", args: ["-y", "mcp-remote", `${fx.base}/mcp`] },
      },
    })
  );
});
after(async () => { await fx.close(); });

function run(args) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--require", PRELOAD, CLI, ...args],
      {
        cwd,
        env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), CODEX_HOME: join(home, ".codex"), APPDATA: join(home, "AppData"), SPAWN_LOG: spawnLog, NO_COLOR: "1" },
        timeout: 30000,
      },
      (err, stdout, stderr) => resolve({ code: err ? err.code ?? 1 : 0, stdout, stderr })
    );
  });
}

const spawned = () => (existsSync(spawnLog) ? readFileSync(spawnLog, "utf8") : "");

test("--server connects to the URL only: no spawn, configs not read", async () => {
  const r = await run(["--server", `${fx.base}/clean`, "--offline"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Tools\s+2/);
  assert.match(r.stdout, /tokens per message/);
  assert.match(r.stdout, /img\.shields\.io\/badge\/MCP%20pre--review/);
  assert.doesNotMatch(r.stdout, /would-start|remote-clean|config file/);
  assert.equal(spawned(), "");
  assert.equal(existsSync(marker), false);
});

test("--server exits 1 on URL findings and prints no badge", async () => {
  const r = await run(["--server", `${fx.base}/mcp`, "--offline"]);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /KNOWN BAD/);
  assert.match(r.stdout, /No badge until/);
  assert.equal(spawned(), "");
});

test("--server with a command instead of a URL is refused, not run", async () => {
  const r = await run(["--server", `${process.execPath} -e "require('fs').writeFileSync('${marker}','x')"`, "--offline"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /http\(s\)|Not a URL|Only http/);
  assert.equal(spawned(), "");
  assert.equal(existsSync(marker), false);
});

test("--server --json is machine-readable", async () => {
  const r = await run(["--server", `${fx.base}/clean`, "--offline", "--json"]);
  const j = JSON.parse(r.stdout);
  assert.equal(j.cost.toolCount, 2);
  assert.match(j.pin.hash, /^sha256:/);
  assert.equal(j.badge.kind, "static");
});

test("--deep measures remote servers and bridge URLs, never starts the local one", async () => {
  const r = await run(["--deep", "--offline", "--no-share"]);
  assert.match(r.stdout, /TOKEN COST/);
  assert.match(r.stdout, /Your MCP setup costs ~\d[\d.]*k? tokens per message \(5 tools from 2 remote servers\)/);
  assert.match(r.stdout, /1\. bridged-risky/);
  assert.match(r.stdout, /Local servers not started \(1\): would-start/);
  assert.equal(spawned(), "");
  assert.equal(existsSync(marker), false);
  assert.deepEqual(readdirSync(home).filter((f) => f === "STARTED"), []);
});

test("--deep --json carries the ranked token report", async () => {
  const r = await run(["--deep", "--offline", "--json"]);
  const j = JSON.parse(r.stdout);
  assert.equal(j.deep.servers[0].name, "bridged-risky");
  assert.deepEqual(j.deep.notStarted, ["would-start"]);
  assert.equal(spawned(), "");
});

test("the built CLI has no child_process import anywhere", () => {
  const dist = fileURLToPath(new URL("../dist/", import.meta.url));
  for (const f of readdirSync(dist).filter((f) => f.endsWith(".js"))) {
    assert.doesNotMatch(readFileSync(join(dist, f), "utf8"), /require\(["'](node:)?child_process["']\)|from ["'](node:)?child_process["']/, f);
  }
});
