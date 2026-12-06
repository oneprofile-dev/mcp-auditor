// --server --share: the opt-in live badge from curatedmcp.com.
// A fake preview endpoint stands in for the site and records what it receives.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startFixture } from "./fixtures/mcp-server.mjs";
import { liveBadgeBlocker, requestLiveBadge } from "../dist/preview.js";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

let fx, site, siteBase, home;
const received = [];
let siteMode = "ok"; // ok | auth | down | other-pin

before(async () => {
  fx = await startFixture();
  site = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      received.push({ path: req.url, headers: req.headers, body: b });
      if (siteMode === "down") return res.writeHead(404, { "Content-Type": "text/html" }).end("<html>not found</html>");
      const body = JSON.parse(b);
      const common = { ok: true, slug: "abc123", url: body.url, toolCount: 2, tokensPerMessage: 52 };
      const out =
        siteMode === "auth"
          ? { ...common, status: "AUTH_REQUIRED", reason: "HTTP 401", badge: null }
          : {
              ...common,
              status: "OK",
              pinHash: siteMode === "other-pin" ? "sha256:" + "0".repeat(64) : undefined,
              badge: {
                imageUrl: "https://www.curatedmcp.com/api/v1/preview/badge/abc123",
                linkUrl: "https://www.curatedmcp.com/auditor?utm_source=badge",
                markdown: "[![MCP pre-review by CuratedMCP](https://www.curatedmcp.com/api/v1/preview/badge/abc123)](https://www.curatedmcp.com/auditor?utm_source=badge)",
              },
            };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(out));
    });
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  siteBase = `http://127.0.0.1:${site.address().port}`;
  home = mkdtempSync(join(tmpdir(), "auditor-livebadge-"));
  mkdirSync(join(home, "p"));
  // A fresh, empty catalog cache: the CLI uses it instead of downloading.
  mkdirSync(join(home, ".curatedmcp"));
  writeFileSync(join(home, ".curatedmcp", "catalog-v2.json"), JSON.stringify({ fetchedAt: Date.now(), servers: [] }));
});
after(async () => {
  await fx.close();
  await new Promise((r) => { site.closeAllConnections(); site.close(r); });
});

function run(args) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      {
        cwd: join(home, "p"),
        env: { PATH: process.env.PATH, HOME: home, NO_COLOR: "1", CURATEDMCP_PREVIEW_URL: `${siteBase}/api/v1/preview` },
        timeout: 30000,
      },
      (err, stdout, stderr) => resolve({ code: err ? err.code ?? 1 : 0, stdout, stderr })
    );
  });
}

// --offline would skip the live badge, so these runs load the catalog; the
// seeded cache in the temp HOME means nothing is downloaded.
const reset = (mode) => { siteMode = mode; received.length = 0; };

test("without --share nothing is sent to curatedmcp.com, and the hint says what --share sends", async () => {
  reset("ok");
  const r = await run(["--server", `${fx.base}/clean`]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(received.length, 0);
  assert.match(r.stdout, /re-run with --share \(sends the server URL only\)/);
  assert.match(r.stdout, /static, numbers from this run/);
});

test("--share sends only the URL and prints the live badge", async () => {
  reset("ok");
  const r = await run(["--server", `${fx.base}/clean`, "--share", "--header", "Authorization: Bearer secret-token"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(received.length, 1);
  assert.deepEqual(JSON.parse(received[0].body), { url: `${fx.base}/clean`, source: "cli" });
  assert.equal(received[0].headers.authorization, undefined, "the maker's token never goes to curatedmcp.com");
  assert.doesNotMatch(received[0].body, /secret-token/);
  assert.match(r.stdout, /README badge \(live: curatedmcp\.com checked the server itself/);
  assert.match(r.stdout, /api\/v1\/preview\/badge\/abc123/);
  assert.doesNotMatch(r.stdout, /img\.shields\.io/);
});

test("--share with a different tool list on the site says so", async () => {
  reset("other-pin");
  const r = await run(["--server", `${fx.base}/clean`, "--share"]);
  assert.match(r.stdout, /saw a different tool list/);
});

test("--share when the site needs sign-in falls back to the static badge with the reason", async () => {
  reset("auth");
  const r = await run(["--server", `${fx.base}/clean`, "--share"]);
  assert.match(r.stdout, /No live badge: the server needs sign-in/);
  assert.match(r.stdout, /img\.shields\.io/);
});

test("--share when the endpoint is not deployed falls back to the static badge", async () => {
  reset("down");
  const r = await run(["--server", `${fx.base}/clean`, "--share"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Live badge unavailable: curatedmcp.com answered HTTP 404/);
  assert.match(r.stdout, /img\.shields\.io/);
});

test("--share --offline and --share with findings send nothing", async () => {
  reset("ok");
  await run(["--server", `${fx.base}/clean`, "--share", "--offline"]);
  const risky = await run(["--server", `${fx.base}/mcp`, "--share"]);
  assert.equal(risky.code, 1);
  assert.equal(received.length, 0);
});

test("--share --json carries the site's answer", async () => {
  reset("ok");
  const r = await run(["--server", `${fx.base}/clean`, "--share", "--json"]);
  const j = JSON.parse(r.stdout);
  assert.equal(j.liveBadge.ok, true);
  assert.equal(j.liveBadge.status, "OK");
  assert.match(j.liveBadge.badge.imageUrl, /preview\/badge\/abc123/);
});

test("URLs with credentials or a query string are never sent", async () => {
  assert.match(liveBadgeBlocker("https://x.example/mcp?api_key=abc"), /query string/);
  assert.match(liveBadgeBlocker("https://u:p@x.example/mcp"), /credentials/);
  assert.equal(liveBadgeBlocker("https://x.example/mcp"), null);
  const sent = [];
  const r = await requestLiveBadge("https://x.example/mcp?api_key=abc", "sha256:x", { fetch: (...a) => { sent.push(a); return Promise.reject(new Error("no")); } });
  assert.equal(r.ok, false);
  assert.equal(sent.length, 0);
});
