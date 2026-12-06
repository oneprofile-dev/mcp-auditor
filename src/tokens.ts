/**
 * Token cost, tool pinning and URL checks for the tools a remote MCP server
 * lists. Pure functions: nothing here touches the network or the disk.
 *
 * Why tokens per message: an MCP client puts every tool's name, description
 * and input schema into the model's context on every request, whether or not
 * a tool is used. So the size of a server's tool list is a fixed cost paid on
 * every message.
 */
import { createHash } from "crypto";
import { checkEndpoint, redactEndpoint } from "./endpoints.js";

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

/**
 * Characters per token. A common rule of thumb for English text and JSON
 * with current tokenizers; real counts vary by model by roughly ±20%, so
 * every number derived from it is reported as approximate (~).
 */
export const CHARS_PER_TOKEN = 4;

export interface ToolCost {
  name: string;
  descriptionChars: number;
  schemaChars: number;
  /** name + description + compact JSON of the input schema */
  chars: number;
  tokens: number;
}

export interface ServerCost {
  toolCount: number;
  descriptionChars: number;
  schemaChars: number;
  chars: number;
  /** Approximate tokens this server's tool list adds to every message. */
  tokensPerMessage: number;
  /** Heaviest first. */
  tools: ToolCost[];
}

export function approxTokens(chars: number): number {
  return chars <= 0 ? 0 : Math.ceil(chars / CHARS_PER_TOKEN);
}

export function toolCost(t: McpTool): ToolCost {
  const descriptionChars = (t.description ?? "").length;
  const schemaChars = t.inputSchema === undefined ? 0 : JSON.stringify(t.inputSchema).length;
  const chars = t.name.length + descriptionChars + schemaChars;
  return { name: t.name, descriptionChars, schemaChars, chars, tokens: approxTokens(chars) };
}

/** The total is computed from the summed characters, not by adding rounded per-tool numbers. */
export function serverCost(tools: McpTool[]): ServerCost {
  const costs = tools.map(toolCost);
  const sum = (k: "descriptionChars" | "schemaChars" | "chars") => costs.reduce((n, c) => n + c[k], 0);
  const chars = sum("chars");
  return {
    toolCount: costs.length,
    descriptionChars: sum("descriptionChars"),
    schemaChars: sum("schemaChars"),
    chars,
    tokensPerMessage: approxTokens(chars),
    tools: [...costs].sort((a, b) => b.chars - a.chars || a.name.localeCompare(b.name)),
  };
}

/** "~840" below a thousand, "~4.1k" above. */
export function formatTokens(n: number): string {
  if (n < 1000) return `~${n}`;
  const k = n / 1000;
  return `~${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, "")}k`;
}

// ---------------------------------------------------------------------------
// Pinning: a stable hash of what the model is told about each tool, so a later
// run can tell whether a server changed its tool descriptions or schemas.

/** JSON with object keys sorted at every level, so key order never changes a hash. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

const sha256 = (s: string) => "sha256:" + createHash("sha256").update(s, "utf8").digest("hex");

export interface ToolPin {
  /** Hash of the whole tool list; changes if any tool is added, removed or edited. */
  hash: string;
  /** Per-tool hash, keyed by tool name, to say which tool changed. */
  tools: Record<string, string>;
}

export function pinTools(tools: McpTool[]): ToolPin {
  const per: Record<string, string> = {};
  for (const t of tools) {
    per[t.name] = sha256(canonicalJson({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema ?? null }));
  }
  const lines = Object.keys(per).sort().map((n) => `${n}\t${per[n]}`);
  return { hash: sha256(lines.join("\n")), tools: per };
}

// ---------------------------------------------------------------------------
// URL checks inside tool definitions: a description or schema default that
// points the model at a metadata address, a wildcard-DNS host or a tunnel.

export interface ToolUrlFinding {
  tool: string;
  url: string;
  kind: "KNOWN_BAD" | "RISKY_ENDPOINT";
  reason: string;
}

const URL_IN_TEXT = /https?:\/\/[^\s"'<>`)\]}]+/gi;

function stringsIn(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => stringsIn(x, out));
  else if (v && typeof v === "object") Object.values(v as Record<string, unknown>).forEach((x) => stringsIn(x, out));
  return out;
}

/** Every http(s) URL in a tool's description and schema, deduplicated, in order of appearance. */
export function urlsInTool(t: McpTool): string[] {
  const seen = new Set<string>();
  for (const s of [t.description ?? "", ...stringsIn(t.inputSchema)]) {
    for (const m of s.match(URL_IN_TEXT) ?? []) seen.add(m.replace(/[.,;:!?]+$/, ""));
  }
  return [...seen];
}

/**
 * Runs the same offline checks as the config scan (endpoints.ts) on URLs found
 * in tool text. One exception: plain http is not flagged here, because tool
 * descriptions routinely give http example URLs; every other pattern is.
 */
export function checkToolUrls(tools: McpTool[]): ToolUrlFinding[] {
  const out: ToolUrlFinding[] = [];
  for (const t of tools) {
    for (const url of urlsInTool(t)) {
      const f = checkEndpoint(url.replace(/^http:/i, "https:"));
      if (f) out.push({ tool: t.name, url: redactEndpoint(url), kind: f.kind, reason: f.reason });
    }
  }
  return out;
}
