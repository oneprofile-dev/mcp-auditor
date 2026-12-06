// The remote MCP client against a local fixture server, and --deep target selection.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { listRemoteTools, parseServerUrl, resolveHeaderValue, parseHeaderArg, RemoteError } from "../dist/remote.js";
import { previewServer, remoteTarget, deepScan, headersFromArgs } from "../dist/preview.js";
import { buildCatalog, EMPTY_CATALOG } from "../dist/catalog.js";
import { startFixture, RISKY_TOOLS, CLEAN_TOOLS } from "./fixtures/mcp-server.mjs";

let fx;
before(async () => { fx = await startFixture(); });
after(async () => { await fx.close(); });

const entry = (o) => ({ name: "x", sourceFile: "/tmp/mcp.json", client: "Cursor", ...o });

test("Streamable HTTP with JSON replies, session id and pagination", async () => {
  const r = await listRemoteTools(`${fx.base}/mcp`);
  assert.equal(r.transport, "streamable-http");
  assert.equal(r.serverInfo.name, "fixture");
  assert.deepEqual(r.tools.map((t) => t.name), RISKY_TOOLS.map((t) => t.name));
  const later = fx.requests.filter((q) => q.path === "/mcp" && q.method === "POST").slice(1);
  assert.ok(later.every((q) => q.headers["mcp-session-id"] === "sess-1"), "session id is sent after initialize");
  assert.ok(later.every((q) => q.headers["mcp-protocol-version"]), "protocol version header is sent");
});

test("Streamable HTTP with event-stream replies skips unrelated messages", async () => {
  const r = await listRemoteTools(`${fx.base}/mcp-stream`);
  assert.equal(r.tools.length, RISKY_TOOLS.length);
});

test("falls back to the legacy SSE transport", async () => {
  const r = await listRemoteTools(`${fx.base}/sse`);
  assert.equal(r.transport, "sse");
  assert.deepEqual(r.tools.map((t) => t.name), CLEAN_TOOLS.map((t) => t.name));
});

test("legacy SSE endpoint on another origin is refused, headers never sent there", async () => {
  await assert.rejects(listRemoteTools(`${fx.base}/sse-evil`, { headers: { Authorization: "Bearer secret" } }), (e) => e instanceof RemoteError && /another origin/.test(e.message));
});

test("401 is reported as needing sign-in; --header gets through", async () => {
  await assert.rejects(listRemoteTools(`${fx.base}/auth`), (e) => e.code === "AUTH");
  const r = await listRemoteTools(`${fx.base}/auth`, { headers: headersFromArgs(["--header", "Authorization: Bearer let-me-in"]) });
  assert.equal(r.tools.length, 2);
});

test("unreachable server is a NETWORK error, not a crash", async () => {
  await assert.rejects(listRemoteTools("http://127.0.0.1:1/mcp", { timeoutMs: 3000 }), (e) => e.code === "NETWORK" || e.code === "TIMEOUT");
});

test("--server refuses anything that is not an http(s) URL", () => {
  for (const bad of ["npx -y evil-mcp", "/usr/bin/evil", "file:///etc/passwd", "ws://example.com/mcp", ""]) {
    assert.throws(() => parseServerUrl(bad), (e) => e.code === "INVALID_URL", bad);
  }
  assert.equal(parseServerUrl(" https://example.com/mcp ").href, "https://example.com/mcp");
});

test("previewServer: findings withhold the badge; clean listed server gets the live badge", async () => {
  const risky = await previewServer(`${fx.base}/mcp`, EMPTY_CATALOG);
  assert.equal(risky.cost.toolCount, 3);
  assert.equal(risky.toolFindings.length, 3);
  assert.equal(risky.badge, undefined);

  const catalog = buildCatalog([{ slug: "fixture-clean", name: "Fixture", url: `${fx.base}/clean` }]);
  const clean = await previewServer(`${fx.base}/clean/`, catalog);
  assert.equal(clean.toolFindings.length, 0);
  assert.equal(clean.endpointFindings.length, 0);
  assert.equal(clean.badge.kind, "catalog");
  assert.equal(clean.catalogSlug, "fixture-clean");
});

test("header values: env references resolve or the header is dropped", () => {
  assert.equal(resolveHeaderValue("Bearer ${TOK}", { TOK: "abc" }), "Bearer abc");
  assert.equal(resolveHeaderValue("${env:TOK}", { TOK: "abc" }), "abc");
  assert.equal(resolveHeaderValue("Bearer ${MISSING}", {}), null);
  assert.deepEqual(parseHeaderArg("Authorization:Bearer x"), ["Authorization", "Bearer x"]);
  assert.equal(parseHeaderArg("no colon"), null);
});

test("--deep targets: url servers and bridge URLs, never local commands", () => {
  assert.equal(remoteTarget(entry({ command: "node", args: ["server.js"] })), null);
  assert.equal(remoteTarget(entry({ command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] })), null);
  assert.equal(remoteTarget(entry({ url: "https://a.example/mcp", headers: { Authorization: "Bearer lit" } })).headers.Authorization, "Bearer lit");
  const bridged = remoteTarget(entry({ command: "npx", args: ["-y", "mcp-remote@latest", "https://b.example/mcp", "--header", "Authorization:Bearer ${T}"], env: { T: "t1" } }));
  assert.equal(bridged.url, "https://b.example/mcp");
  assert.equal(bridged.headers.Authorization, "Bearer t1");
  assert.equal(remoteTarget(entry({ command: "mcp-remote", args: ["https://c.example/mcp"] })).url, "https://c.example/mcp");
});

test("deepScan ranks by cost per message, dedupes, and lists local servers as not started", async () => {
  const d = await deepScan([
    entry({ name: "clean", url: `${fx.base}/clean` }),
    entry({ name: "risky", url: `${fx.base}/mcp` }),
    entry({ name: "clean-again", client: "Claude Code", url: `${fx.base}/clean/` }),
    entry({ name: "locked", url: `${fx.base}/auth` }),
    entry({ name: "local", command: "node", args: ["server.js"] }),
  ]);
  assert.deepEqual(d.servers.map((s) => `${s.name}:${s.status}`), ["risky:ok", "clean:ok", "locked:auth"]);
  assert.ok(d.servers[0].tokensPerMessage > d.servers[1].tokensPerMessage);
  assert.equal(d.totalTokensPerMessage, d.servers[0].tokensPerMessage + d.servers[1].tokensPerMessage);
  assert.equal(d.totalTools, 5);
  assert.deepEqual(d.notStarted, ["local"]);
  assert.equal(d.servers[0].toolFindings.length, 3);
});
