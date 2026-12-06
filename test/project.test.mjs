// `--project` scans only the configs inside a project directory (CI mode).
// Runs the built CLI with a fake HOME so user-level configs are controlled.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");

function write(root, rel, data) {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, typeof data === "string" ? data : JSON.stringify(data));
}

function run(args, { cwd, home }) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), CODEX_HOME: join(home, ".codex"), APPDATA: join(home, "AppData") },
    encoding: "utf-8",
  });
  return r;
}

// A user-level config with a HIGH server: must never show up in --project mode.
function fakeHome() {
  const home = mkdtempSync(join(tmpdir(), "auditor-home-"));
  write(home, ".cursor/mcp.json", {
    mcpServers: { "home-only-risky": { command: "node", args: ["server.js", "--allow-write", "/"], env: { API_KEY: "x" } } },
  });
  return home;
}

test("--project scans every checked-in config format and skips the home directory", (t) => {
  const home = fakeHome();
  const proj = mkdtempSync(join(tmpdir(), "auditor-proj-"));
  t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(proj, { recursive: true, force: true }); });

  write(proj, ".mcp.json", { mcpServers: { a: { command: "npx", args: ["-y", "pkg-a"] } } });
  write(proj, ".claude/mcp.json", { mcpServers: { b: { command: "npx", args: ["-y", "pkg-b"] } } });
  write(proj, ".cursor/mcp.json", { mcpServers: { c: { command: "npx", args: ["-y", "pkg-c"] } } });
  write(proj, ".vscode/mcp.json", { servers: { d: { type: "http", url: "https://example.com/mcp" } } });
  write(proj, ".codex/config.toml", '[mcp_servers.e]\ncommand = "npx"\nargs = ["-y", "pkg-e"]\n');
  write(proj, ".gemini/settings.json", { mcpServers: { f: { command: "npx", args: ["-y", "pkg-f"] } } });

  const r = run(["--project", proj, "--offline", "--json"], { cwd: home, home });
  assert.equal(r.status, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  const names = [...report.high, ...report.medium, ...report.listed, ...report.verified, ...report.unverified]
    .map((s) => s.name).sort();
  assert.deepEqual(names, ["a", "b", "c", "d", "e", "f"]);
  assert.equal(report.configFiles.length, 6);
  assert.ok(report.configFiles.every((f) => f.startsWith(proj)), report.configFiles.join("\n"));
});

test("--project exits 1 on a HIGH server in the repo config", (t) => {
  const home = mkdtempSync(join(tmpdir(), "auditor-home-"));
  const proj = mkdtempSync(join(tmpdir(), "auditor-proj-"));
  t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(proj, { recursive: true, force: true }); });

  write(proj, ".mcp.json", { mcpServers: { tunnel: { type: "http", url: "https://abc.trycloudflare.com/mcp" } } });
  const r = run(["--offline", "--no-share", "--project", proj], { cwd: home, home });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /HIGH RISK \(1\)/);
});

test("--project with a clean repo exits 0, ignoring a risky home config", (t) => {
  const home = fakeHome();
  const proj = mkdtempSync(join(tmpdir(), "auditor-proj-"));
  t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(proj, { recursive: true, force: true }); });

  write(proj, ".mcp.json", { mcpServers: { fine: { command: "npx", args: ["-y", "some-pkg"] } } });
  const r = run(["--offline", "--no-share", `--project=${proj}`], { cwd: home, home });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /home-only-risky/);
});

test("bare --project uses the current directory; no configs is a clean pass", (t) => {
  const home = fakeHome();
  const proj = mkdtempSync(join(tmpdir(), "auditor-proj-"));
  t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(proj, { recursive: true, force: true }); });

  const r = run(["--offline", "--no-share", "--project"], { cwd: proj, home });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /No MCP configuration files found in this project/);
});

test("without --project the home directory is still scanned (default unchanged)", (t) => {
  const home = fakeHome();
  const proj = mkdtempSync(join(tmpdir(), "auditor-proj-"));
  t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(proj, { recursive: true, force: true }); });

  const r = run(["--offline", "--json"], { cwd: proj, home });
  const report = JSON.parse(r.stdout);
  assert.ok(report.high.some((s) => s.name === "home-only-risky"));
});

test("--project with a missing directory exits 2 instead of passing", (t) => {
  const home = mkdtempSync(join(tmpdir(), "auditor-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const r = run(["--offline", "--no-share", "--project", join(home, "no-such-dir")], { cwd: home, home });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /is not a directory/);
});
