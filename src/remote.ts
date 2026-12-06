/**
 * Minimal MCP client for remote servers: initialize, then tools/list.
 *
 * It only ever makes HTTP requests to the URL it is given (and, for the legacy
 * SSE transport, to a message endpoint on the same origin). It never starts a
 * process: there is no child_process import in this file or its callers, and a
 * test runs the CLI with child_process stubbed to fail.
 *
 * Transports: Streamable HTTP (current spec), falling back to the legacy
 * HTTP+SSE transport when the POST is refused, as the spec recommends.
 */
import { CLI_VERSION } from "./version.js";
import type { McpTool } from "./tokens.js";

const PROTOCOL_VERSION = "2025-06-18";
const MAX_BYTES = 5 * 1024 * 1024; // a tool list larger than this is not a tool list
const MAX_PAGES = 20;

export type Transport = "streamable-http" | "sse";

export interface RemoteResult {
  transport: Transport;
  serverInfo?: { name?: string; version?: string };
  protocolVersion?: string;
  tools: McpTool[];
}

export type RemoteErrorCode = "INVALID_URL" | "AUTH" | "HTTP" | "PROTOCOL" | "TIMEOUT" | "NETWORK";

export class RemoteError extends Error {
  constructor(message: string, public code: RemoteErrorCode) {
    super(message);
  }
}

export interface RemoteOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** For tests. */
  fetch?: typeof fetch;
}

/** Accept only http(s) URLs. Anything else (a command, a path) is refused, never run. */
export function parseServerUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new RemoteError(`Not a URL: ${raw.slice(0, 80)}. --server takes the http(s) address of a remote MCP server.`, "INVALID_URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new RemoteError(`Only http(s) URLs are supported, got ${u.protocol}`, "INVALID_URL");
  }
  return u;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  result?: any;
  error?: { code?: number; message?: string };
  method?: string;
}

// --- body reading -----------------------------------------------------------

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let out = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new RemoteError("Response larger than 5 MB", "PROTOCOL");
    }
    out += dec.decode(value, { stream: true });
  }
  return out + dec.decode();
}

interface SseEvent {
  event: string;
  data: string;
}

/** Parses a text/event-stream body into events. Pull with next(); cancel() when done. */
function sseReader(res: Response) {
  if (!res.body) throw new RemoteError("Empty event stream", "PROTOCOL");
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let bytes = 0;
  const queue: SseEvent[] = [];

  function parseBlocks() {
    buf = buf.replace(/\r\n/g, "\n");
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      let event = "message";
      const data: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith(":")) continue;
        const c = line.indexOf(":");
        const field = c < 0 ? line : line.slice(0, c);
        const value = c < 0 ? "" : line.slice(c + 1).replace(/^ /, "");
        if (field === "event") event = value;
        else if (field === "data") data.push(value);
      }
      if (data.length) queue.push({ event, data: data.join("\n") });
    }
  }

  return {
    async next(): Promise<SseEvent | null> {
      while (queue.length === 0) {
        const { done, value } = await reader.read();
        if (done) {
          buf += dec.decode() + "\n\n";
          parseBlocks();
          return queue.shift() ?? null;
        }
        bytes += value.byteLength;
        if (bytes > MAX_BYTES) throw new RemoteError("Event stream larger than 5 MB", "PROTOCOL");
        buf += dec.decode(value, { stream: true });
        parseBlocks();
      }
      return queue.shift()!;
    },
    cancel: () => reader.cancel().catch(() => {}),
  };
}

function parseMessage(s: string): JsonRpcMessage | null {
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

function unwrap(msg: JsonRpcMessage, method: string): any {
  if (msg.error) throw new RemoteError(`${method} failed: ${msg.error.message ?? "error " + msg.error.code}`, "PROTOCOL");
  if (msg.result === undefined) throw new RemoteError(`${method}: response has no result`, "PROTOCOL");
  return msg.result;
}

function httpError(res: Response, what: string): RemoteError {
  if (res.status === 401 || res.status === 403) {
    return new RemoteError(`${what}: HTTP ${res.status}, the server needs sign-in (pass a token with --header)`, "AUTH");
  }
  return new RemoteError(`${what}: HTTP ${res.status}`, "HTTP");
}

function toTools(result: any): { tools: McpTool[]; nextCursor?: string } {
  const raw = Array.isArray(result?.tools) ? result.tools : null;
  if (!raw) throw new RemoteError("tools/list: result has no tools array", "PROTOCOL");
  const tools: McpTool[] = raw
    .filter((t: any) => t && typeof t.name === "string")
    .map((t: any) => ({
      name: t.name,
      ...(typeof t.description === "string" ? { description: t.description } : {}),
      ...(t.inputSchema !== undefined ? { inputSchema: t.inputSchema } : {}),
    }));
  return { tools, nextCursor: typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined };
}

const initializeParams = () => ({
  protocolVersion: PROTOCOL_VERSION,
  capabilities: {},
  clientInfo: { name: "curatedmcp-auditor", version: CLI_VERSION },
});

// --- Streamable HTTP --------------------------------------------------------

class FallbackToSse extends Error {
  constructor(public status?: number) {
    super("fallback to SSE");
  }
}

async function viaStreamableHttp(url: URL, headers: Record<string, string>, f: typeof fetch, signal: AbortSignal): Promise<RemoteResult> {
  let sessionId: string | undefined;
  let negotiated: string | undefined;
  let nextId = 1;

  const send = (body: object): Promise<Response> =>
    f(url, {
      method: "POST",
      signal,
      headers: {
        ...headers,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
        ...(negotiated ? { "MCP-Protocol-Version": negotiated } : {}),
      },
      body: JSON.stringify(body),
    });

  const call = async (method: string, params: object): Promise<any> => {
    const id = nextId++;
    const res = await send({ jsonrpc: "2.0", id, method, params });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      // The spec's backwards-compatibility rule: a 4xx on the first POST means
      // the server may only speak the older HTTP+SSE transport.
      if (method === "initialize" && res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 403) {
        throw new FallbackToSse(res.status);
      }
      throw httpError(res, method);
    }
    if (method === "initialize") sessionId = res.headers.get("mcp-session-id") ?? undefined;
    const type = (res.headers.get("content-type") ?? "").toLowerCase();
    if (type.includes("text/event-stream")) {
      const sse = sseReader(res);
      try {
        for (let ev = await sse.next(); ev; ev = await sse.next()) {
          const msg = parseMessage(ev.data);
          if (msg && msg.id === id) return unwrap(msg, method);
        }
      } finally {
        sse.cancel();
      }
      throw new RemoteError(`${method}: stream ended without a response`, "PROTOCOL");
    }
    const text = await readCapped(res);
    let msg = parseMessage(text);
    // A JSON-RPC batch reply is an array; pick ours out of it.
    if (Array.isArray(msg)) msg = (msg as JsonRpcMessage[]).find((m) => m && m.id === id) ?? null;
    if (!msg) {
      if (method === "initialize") throw new FallbackToSse();
      throw new RemoteError(`${method}: response is not JSON-RPC`, "PROTOCOL");
    }
    return unwrap(msg, method);
  };

  const init = await call("initialize", initializeParams());
  negotiated = typeof init?.protocolVersion === "string" ? init.protocolVersion : PROTOCOL_VERSION;

  const notifyRes = await send({ jsonrpc: "2.0", method: "notifications/initialized" });
  await notifyRes.body?.cancel().catch(() => {});

  const tools: McpTool[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const r = toTools(await call("tools/list", cursor ? { cursor } : {}));
    tools.push(...r.tools);
    if (!r.nextCursor) break;
    cursor = r.nextCursor;
  }

  if (sessionId) {
    // Courtesy: end the session. Failure is irrelevant.
    await f(url, { method: "DELETE", signal, headers: { ...headers, "Mcp-Session-Id": sessionId } })
      .then((r) => r.body?.cancel())
      .catch(() => {});
  }

  return { transport: "streamable-http", serverInfo: init?.serverInfo, protocolVersion: negotiated, tools };
}

// --- legacy HTTP+SSE --------------------------------------------------------

async function viaSse(url: URL, headers: Record<string, string>, f: typeof fetch, signal: AbortSignal): Promise<RemoteResult> {
  const res = await f(url, { method: "GET", signal, headers: { ...headers, Accept: "text/event-stream" } });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw httpError(res, "GET (SSE transport)");
  }
  if (!(res.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")) {
    await res.body?.cancel().catch(() => {});
    throw new RemoteError("Server speaks neither Streamable HTTP nor the SSE transport", "PROTOCOL");
  }
  const sse = sseReader(res);
  try {
    let endpoint: URL | undefined;
    for (let ev = await sse.next(); ev; ev = await sse.next()) {
      if (ev.event === "endpoint") {
        endpoint = new URL(ev.data.trim(), url);
        break;
      }
    }
    if (!endpoint) throw new RemoteError("SSE transport: no endpoint event", "PROTOCOL");
    // Never send the caller's headers (which may hold a token) to another origin.
    if (endpoint.origin !== url.origin) {
      throw new RemoteError(`SSE transport: server asked to post to another origin (${endpoint.origin}), refused`, "PROTOCOL");
    }

    let nextId = 1;
    const post = async (body: object) => {
      const r = await f(endpoint!, {
        method: "POST",
        signal,
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      await r.body?.cancel().catch(() => {});
      if (!r.ok) throw httpError(r, "POST (SSE transport)");
    };
    const call = async (method: string, params: object) => {
      const id = nextId++;
      await post({ jsonrpc: "2.0", id, method, params });
      for (let ev = await sse.next(); ev; ev = await sse.next()) {
        if (ev.event !== "message") continue;
        const msg = parseMessage(ev.data);
        if (msg && msg.id === id) return unwrap(msg, method);
      }
      throw new RemoteError(`${method}: stream ended without a response`, "PROTOCOL");
    };

    const init = await call("initialize", initializeParams());
    await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = toTools(await call("tools/list", cursor ? { cursor } : {}));
      tools.push(...r.tools);
      if (!r.nextCursor) break;
      cursor = r.nextCursor;
    }
    return { transport: "sse", serverInfo: init?.serverInfo, protocolVersion: init?.protocolVersion, tools };
  } finally {
    sse.cancel();
  }
}

// --- entry point ------------------------------------------------------------

/** Connect to a remote MCP server and list its tools. Makes HTTP requests only. */
export async function listRemoteTools(rawUrl: string, opts: RemoteOptions = {}): Promise<RemoteResult> {
  const url = parseServerUrl(rawUrl);
  const f = opts.fetch ?? fetch;
  const headers = opts.headers ?? {};
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 15000);
  try {
    try {
      return await viaStreamableHttp(url, headers, f, ctrl.signal);
    } catch (e) {
      if (!(e instanceof FallbackToSse)) throw e;
      try {
        return await viaSse(url, headers, f, ctrl.signal);
      } catch (sseErr) {
        // Neither transport worked: say what the POST got, which is the useful part.
        if (sseErr instanceof RemoteError && sseErr.code === "HTTP" && e.status) {
          throw new RemoteError(`POST returned HTTP ${e.status} and the SSE transport did not answer either. Is this the server's MCP endpoint URL?`, "HTTP");
        }
        throw sseErr;
      }
    }
  } catch (e) {
    if (e instanceof RemoteError) throw e;
    if (ctrl.signal.aborted) throw new RemoteError(`No answer within ${Math.round((opts.timeoutMs ?? 15000) / 1000)}s`, "TIMEOUT");
    const cause = (e as any)?.cause?.code ?? (e as Error)?.message ?? String(e);
    throw new RemoteError(`Could not connect: ${cause}`, "NETWORK");
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Header values in configs often reference env vars: "Bearer ${API_KEY}" or
 * "${env:API_KEY}". Resolve them from the server's env block, then the process
 * environment. Returns null when a reference cannot be resolved, so the header
 * is dropped instead of sending a literal "${API_KEY}".
 */
export function resolveHeaderValue(value: string, env: Record<string, string | undefined>): string | null {
  let missing = false;
  const out = value.replace(/\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
    const v = env[name];
    if (v === undefined || v === "") {
      missing = true;
      return "";
    }
    return v;
  });
  return missing ? null : out;
}

/** "Authorization: Bearer x" -> ["Authorization", "Bearer x"]. Accepts "Name:value" too (mcp-remote style). */
export function parseHeaderArg(s: string): [string, string] | null {
  const i = s.indexOf(":");
  if (i <= 0) return null;
  const name = s.slice(0, i).trim();
  if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) return null;
  return [name, s.slice(i + 1).trim()];
}
