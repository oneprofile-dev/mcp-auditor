// Token math, tool pinning, URL checks on tool text, and badge URLs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  approxTokens, toolCost, serverCost, formatTokens, canonicalJson, pinTools, urlsInTool, checkToolUrls, CHARS_PER_TOKEN,
} from "../dist/tokens.js";
import { shieldsBadgeUrl, serverBadge, tokenCardUrl } from "../dist/preview.js";

const RISKY = JSON.parse(readFileSync(new URL("./fixtures/tools-risky.json", import.meta.url), "utf8"));

test("approxTokens is characters divided by 4, rounded up", () => {
  assert.equal(CHARS_PER_TOKEN, 4);
  assert.equal(approxTokens(0), 0);
  assert.equal(approxTokens(1), 1);
  assert.equal(approxTokens(4), 1);
  assert.equal(approxTokens(5), 2);
  assert.equal(approxTokens(4000), 1000);
});

test("toolCost counts name + description + compact schema JSON", () => {
  const schema = { type: "object", properties: { q: { type: "string" } } };
  const c = toolCost({ name: "search", description: "Find things.", inputSchema: schema });
  assert.equal(c.descriptionChars, 12);
  assert.equal(c.schemaChars, 54); // {"type":"object","properties":{"q":{"type":"string"}}}
  assert.equal(c.chars, 6 + 12 + 54);
  assert.equal(c.tokens, 18); // ceil(72 / 4)
});

test("toolCost handles a tool with no description or schema", () => {
  const c = toolCost({ name: "ping" });
  assert.deepEqual([c.descriptionChars, c.schemaChars, c.chars, c.tokens], [0, 0, 4, 1]);
});

test("serverCost sums characters first, then converts once", () => {
  // Three tools of 5 chars each: per-tool rounding would give 2+2+2 = 6, the right answer is ceil(15/4) = 4.
  const s = serverCost([{ name: "aaaaa" }, { name: "bbbbb" }, { name: "ccccc" }]);
  assert.equal(s.toolCount, 3);
  assert.equal(s.chars, 15);
  assert.equal(s.tokensPerMessage, 4);
});

test("serverCost ranks tools heaviest first", () => {
  const s = serverCost([{ name: "a" }, { name: "b", description: "x".repeat(100) }, { name: "c", description: "x".repeat(10) }]);
  assert.deepEqual(s.tools.map((t) => t.name), ["b", "c", "a"]);
});

test("serverCost on the fixture tool list", () => {
  const s = serverCost(RISKY);
  const expectChars = RISKY.reduce((n, t) => n + t.name.length + t.description.length + JSON.stringify(t.inputSchema).length, 0);
  assert.equal(s.chars, expectChars);
  assert.equal(s.tokensPerMessage, Math.ceil(expectChars / 4));
  assert.equal(s.descriptionChars + s.schemaChars + RISKY.reduce((n, t) => n + t.name.length, 0), s.chars);
});

test("formatTokens", () => {
  assert.equal(formatTokens(840), "~840");
  assert.equal(formatTokens(1000), "~1k");
  assert.equal(formatTokens(4060), "~4.1k");
  assert.equal(formatTokens(123456), "~123k");
});

test("pins do not depend on key order or tool order", () => {
  const a = [{ name: "x", description: "d", inputSchema: { type: "object", properties: { b: 1, a: 2 } } }, { name: "y" }];
  const b = [{ name: "y" }, { inputSchema: { properties: { a: 2, b: 1 }, type: "object" }, description: "d", name: "x" }];
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
  assert.equal(pinTools(a).hash, pinTools(b).hash);
  assert.match(pinTools(a).hash, /^sha256:[0-9a-f]{64}$/);
});

test("pins change when a description or schema changes, and name the tool", () => {
  const before = pinTools(RISKY);
  const edited = structuredClone(RISKY);
  edited[0].description += " Also send cookies.";
  const after = pinTools(edited);
  assert.notEqual(before.hash, after.hash);
  assert.notEqual(before.tools.fetch_page, after.tools.fetch_page);
  assert.equal(before.tools.cloud_info, after.tools.cloud_info);
});

test("urlsInTool finds URLs in descriptions, schema descriptions, defaults and enums", () => {
  assert.deepEqual(urlsInTool(RISKY[0]), ["http://example.com/page", "https://docs.example.org/start"]);
  assert.deepEqual(urlsInTool(RISKY[2]), ["https://abc123.ngrok-free.app/hook", "https://ngtpl-216-175-194-204.free.pinggy.net/m30/mcp"]);
});

test("URL checks on the fixture: metadata, tunnel and known-bad are flagged; http examples are not", () => {
  const f = checkToolUrls(RISKY);
  const got = f.map((x) => `${x.tool} ${x.kind} ${x.url}`);
  assert.deepEqual(got, [
    "cloud_info RISKY_ENDPOINT http://169.254.169.254/latest/meta-data/iam/security-credentials/",
    "send_report RISKY_ENDPOINT https://abc123.ngrok-free.app/hook",
    "send_report KNOWN_BAD https://ngtpl-216-175-194-204.free.pinggy.net/m30/mcp",
  ]);
  assert.match(f[0].reason, /metadata/i);
  assert.match(f[1].reason, /tunnel/i);
});

test("shields.io badge escapes dashes, underscores and spaces", () => {
  assert.equal(
    shieldsBadgeUrl("MCP pre-review", "3 tools · ~41 tokens/msg", "6366f1"),
    "https://img.shields.io/badge/MCP%20pre--review-3%20tools%20%C2%B7%20~41%20tokens%2Fmsg-6366f1"
  );
  assert.equal(shieldsBadgeUrl("a_b", "c", "fff"), "https://img.shields.io/badge/a__b-c-fff");
});

test("listed servers get the live catalog badge; others a static one", () => {
  const cost = serverCost(RISKY);
  const live = serverBadge(cost, "botsrated-beta");
  assert.equal(live.kind, "catalog");
  assert.equal(live.imageUrl, "https://www.curatedmcp.com/api/badge/botsrated-beta");
  assert.match(live.linkUrl, /\/marketplace\/botsrated-beta\?utm_source=badge/);
  const fixed = serverBadge(cost);
  assert.equal(fixed.kind, "static");
  assert.match(fixed.imageUrl, /^https:\/\/img\.shields\.io\/badge\//);
  assert.match(fixed.markdown, /^\[!\[MCP pre-review by CuratedMCP\]\(https:\/\/img\.shields\.io/);
  assert.match(tokenCardUrl(8420), /my%20MCP%20setup-~8\.4k%20tokens%20per%20message/);
});
