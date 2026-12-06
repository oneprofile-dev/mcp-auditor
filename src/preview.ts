/**
 * `--server <url>`: a maker's pre-review of one remote MCP server.
 * `--deep`: token cost of the remote servers already in your configs.
 *
 * Both connect only to remote (http/https) servers, over HTTP. Neither starts
 * a local command: stdio servers in your configs are listed as "not started".
 */
import type { MCPServerEntry } from "./types.js";
import type { Catalog } from "./catalog.js";
import { checkEndpoint, endpointsOf, normalizeEndpoint, redactEndpoint, type EndpointFinding } from "./endpoints.js";
import { listRemoteTools, parseHeaderArg, resolveHeaderValue, RemoteError, type RemoteOptions, type Transport } from "./remote.js";
import { checkToolUrls, formatTokens, pinTools, serverCost, CHARS_PER_TOKEN, type ServerCost, type ToolPin, type ToolUrlFinding } from "./tokens.js";

const SITE = "https://www.curatedmcp.com";
const BADGE_UTM = "utm_source=badge&utm_medium=readme&utm_campaign=server_preview";

// ---------------------------------------------------------------------------
// Badges

/** shields.io static badge URL. In the path, "-" and "_" must be doubled. */
export function shieldsBadgeUrl(label: string, message: string, color: string): string {
  const esc = (s: string) => encodeURIComponent(s.replace(/-/g, "--").replace(/_/g, "__"));
  return `https://img.shields.io/badge/${esc(label)}-${esc(message)}-${color}`;
}

export interface Badge {
  /** "catalog": live badge served by curatedmcp.com/api/badge/<slug>. "static": a shields.io image with the numbers baked in. */
  kind: "catalog" | "static";
  imageUrl: string;
  linkUrl: string;
  markdown: string;
}

export function serverBadge(cost: ServerCost, catalogSlug?: string): Badge {
  if (catalogSlug) {
    const imageUrl = `${SITE}/api/badge/${encodeURIComponent(catalogSlug)}`;
    const linkUrl = `${SITE}/marketplace/${encodeURIComponent(catalogSlug)}?${BADGE_UTM}`;
    return { kind: "catalog", imageUrl, linkUrl, markdown: `[![Listed on CuratedMCP](${imageUrl})](${linkUrl})` };
  }
  const tools = `${cost.toolCount} tool${cost.toolCount === 1 ? "" : "s"}`;
  const imageUrl = shieldsBadgeUrl("MCP pre-review", `${tools} · ${formatTokens(cost.tokensPerMessage)} tokens/msg`, "6366f1");
  const linkUrl = `${SITE}/auditor?${BADGE_UTM}`;
  return { kind: "static", imageUrl, linkUrl, markdown: `[![MCP pre-review by CuratedMCP](${imageUrl})](${linkUrl})` };
}

/** The opt-in share card for `--deep --share`: a shields.io image carrying only the total. */
export function tokenCardUrl(totalTokens: number): string {
  return shieldsBadgeUrl("my MCP setup", `${formatTokens(totalTokens)} tokens per message`, "6366f1");
}

// ---------------------------------------------------------------------------
// --server

export interface ServerPreview {
  url: string; // redacted: scheme, host, path
  transport: Transport;
  serverInfo?: { name?: string; version?: string };
  protocolVersion?: string;
  cost: ServerCost;
  pin: ToolPin;
  /** Checks on the server's own address. */
  endpointFindings: EndpointFinding[];
  /** Checks on URLs inside tool descriptions and schemas. */
  toolFindings: ToolUrlFinding[];
  catalogSlug?: string;
  /** Withheld while there are findings: fix them first. */
  badge?: Badge;
  /** Set with --share: curatedmcp.com's own check and live badge. */
  liveBadge?: LiveBadge;
}

export async function previewServer(rawUrl: string, catalog: Catalog, opts: RemoteOptions = {}): Promise<ServerPreview> {
  const remote = await listRemoteTools(rawUrl, opts);
  const cost = serverCost(remote.tools);
  const endpointFinding = checkEndpoint(rawUrl.trim());
  const toolFindings = checkToolUrls(remote.tools);
  const norm = normalizeEndpoint(rawUrl);
  const catalogSlug = norm ? catalog.byUrl.get(norm)?.slug : undefined;
  const clean = !endpointFinding && toolFindings.length === 0;
  return {
    url: redactEndpoint(rawUrl.trim()),
    transport: remote.transport,
    ...(remote.serverInfo ? { serverInfo: remote.serverInfo } : {}),
    ...(remote.protocolVersion ? { protocolVersion: remote.protocolVersion } : {}),
    cost,
    pin: pinTools(remote.tools),
    endpointFindings: endpointFinding ? [endpointFinding] : [],
    toolFindings,
    ...(catalogSlug ? { catalogSlug } : {}),
    ...(clean ? { badge: serverBadge(cost, catalogSlug) } : {}),
  };
}

/** `--header "Name: value"` arguments; repeated. Values are used, never printed. */
export function headersFromArgs(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    let v: string | undefined;
    if (args[i] === "--header" || args[i] === "-H") v = args[++i];
    else if (args[i].startsWith("--header=")) v = args[i].slice("--header=".length);
    if (v === undefined) continue;
    const h = parseHeaderArg(v);
    if (!h) throw new RemoteError(`Bad --header (expected "Name: value"): ${v.split(":")[0].slice(0, 40)}`, "INVALID_URL");
    out[h[0]] = h[1];
  }
  return out;
}

// ---------------------------------------------------------------------------
// --deep

export interface DeepServer {
  name: string;
  client: string;
  url: string; // redacted
  status: "ok" | "auth" | "error";
  error?: string;
  transport?: Transport;
  toolCount?: number;
  tokensPerMessage?: number;
  pin?: ToolPin;
  toolFindings?: ToolUrlFinding[];
}

export interface DeepReport {
  /** Sum over servers that answered. */
  totalTokensPerMessage: number;
  totalTools: number;
  /** Measured servers, most expensive first, then the ones that failed. */
  servers: DeepServer[];
  /** Local (stdio) servers: never started, so not measured. */
  notStarted: string[];
  method: string;
}

const BRIDGES = new Set(["mcp-remote", "supergateway", "mcp-proxy"]);

/**
 * Where to connect for a configured server, or null for a local command.
 * A bridge such as `npx mcp-remote https://...` is measured by connecting to
 * the URL it is given, without running the bridge.
 */
export function remoteTarget(s: MCPServerEntry): { url: string; headers: Record<string, string>; unresolved: number } | null {
  const env: Record<string, string | undefined> = { ...process.env, ...(s.env ?? {}) };
  let url: string | undefined;
  const raw: [string, string][] = [];
  if (s.url && /^https?:\/\//i.test(s.url.trim())) {
    url = s.url.trim();
    raw.push(...Object.entries(s.headers ?? {}));
  } else if (
    BRIDGES.has((s.command ?? "").split(/[\\/]/).pop()!.replace(/\.(cmd|exe)$/i, "")) ||
    s.args?.some((a) => BRIDGES.has(a.replace(/(.)@[^/]*$/, "$1")))
  ) {
    url = endpointsOf(undefined, s.args)[0];
    const args = s.args ?? [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--header" && args[i + 1]) {
        const h = parseHeaderArg(args[++i]);
        if (h) raw.push(h);
      }
    }
  }
  if (!url) return null;
  const headers: Record<string, string> = {};
  let unresolved = 0;
  for (const [k, v] of raw) {
    const r = resolveHeaderValue(v, env);
    if (r === null) unresolved++;
    else headers[k] = r;
  }
  return { url, headers, unresolved };
}

async function pool<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

export async function deepScan(entries: MCPServerEntry[], opts: Pick<RemoteOptions, "fetch" | "timeoutMs"> = {}): Promise<DeepReport> {
  const notStarted: string[] = [];
  const targets: { s: MCPServerEntry; t: NonNullable<ReturnType<typeof remoteTarget>> }[] = [];
  // The same remote server configured in two clients is measured once.
  const seen = new Set<string>();
  for (const s of entries) {
    const t = remoteTarget(s);
    if (!t) {
      if (!notStarted.includes(s.name)) notStarted.push(s.name);
      continue;
    }
    const key = normalizeEndpoint(t.url) ?? t.url;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({ s, t });
  }

  const servers = await pool(targets, 4, async ({ s, t }): Promise<DeepServer> => {
    const base = { name: s.name, client: s.client, url: redactEndpoint(t.url) };
    try {
      const r = await listRemoteTools(t.url, { headers: t.headers, timeoutMs: opts.timeoutMs ?? 10000, fetch: opts.fetch });
      const cost = serverCost(r.tools);
      return {
        ...base,
        status: "ok",
        transport: r.transport,
        toolCount: cost.toolCount,
        tokensPerMessage: cost.tokensPerMessage,
        pin: pinTools(r.tools),
        toolFindings: checkToolUrls(r.tools),
      };
    } catch (e) {
      const err = e instanceof RemoteError ? e : new RemoteError(String(e), "NETWORK");
      const hint = err.code === "AUTH" && t.unresolved ? " (its auth header references an env var that is not set)" : "";
      return { ...base, status: err.code === "AUTH" ? "auth" : "error", error: err.message + hint };
    }
  });

  const ok = servers.filter((s) => s.status === "ok").sort((a, b) => b.tokensPerMessage! - a.tokensPerMessage!);
  const failed = servers.filter((s) => s.status !== "ok");
  return {
    totalTokensPerMessage: ok.reduce((n, s) => n + s.tokensPerMessage!, 0),
    totalTools: ok.reduce((n, s) => n + s.toolCount!, 0),
    servers: [...ok, ...failed],
    notStarted,
    method: `characters ÷ ${CHARS_PER_TOKEN} of each tool's name, description and input schema`,
  };
}

// ---------------------------------------------------------------------------
// Live badge (opt-in with --share): ask curatedmcp.com to pre-review the server
// itself and serve a badge it re-checks weekly. Sends the server URL and
// nothing else: no headers, no tokens, no tool data.

const PREVIEW_URL = process.env.CURATEDMCP_PREVIEW_URL ?? `${SITE}/api/v1/preview`;

export type LiveBadge =
  | {
      ok: true;
      /** The site's own result: OK, FINDINGS, AUTH_REQUIRED or UNREACHABLE. */
      status: string;
      reason?: string;
      toolCount?: number;
      tokensPerMessage?: number;
      pinHash?: string;
      /** Present only when the site's check came out clean. */
      badge?: { imageUrl: string; linkUrl: string; markdown: string };
      /** The site saw a different tool list than this run (e.g. tools that depend on sign-in). */
      pinDiffers?: boolean;
    }
  | { ok: false; error: string };

/** Why a URL must not be sent, or null if it may be. The site refuses these too; we never send them. */
export function liveBadgeBlocker(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl.trim());
    if (u.username || u.password) return "the URL contains credentials";
    if (u.search) return "the URL has a query string, which often carries a key";
    return null;
  } catch {
    return "not a URL";
  }
}

export async function requestLiveBadge(rawUrl: string, localPin: string, opts: { fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<LiveBadge> {
  const blocked = liveBadgeBlocker(rawUrl);
  if (blocked) return { ok: false, error: `not sent: ${blocked}` };
  const f = opts.fetch ?? fetch;
  try {
    const res = await f(PREVIEW_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: rawUrl.trim(), source: "cli" }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 25000),
    });
    const json = (await res.json().catch(() => null)) as Record<string, any> | null;
    if (!res.ok || !json || typeof json.status !== "string") {
      // Only a 400 carries a message meant for the user (e.g. "remove the query string").
      const why =
        res.status === 429 ? "rate limited, try again in an hour"
        : res.status === 400 && typeof json?.error === "string" ? json.error
        : `curatedmcp.com answered HTTP ${res.status}`;
      return { ok: false, error: why };
    }
    const badge =
      json.badge && typeof json.badge.markdown === "string" && typeof json.badge.imageUrl === "string"
        ? { imageUrl: json.badge.imageUrl, linkUrl: String(json.badge.linkUrl ?? ""), markdown: json.badge.markdown }
        : undefined;
    return {
      ok: true,
      status: json.status,
      ...(typeof json.reason === "string" ? { reason: json.reason } : {}),
      ...(typeof json.toolCount === "number" ? { toolCount: json.toolCount } : {}),
      ...(typeof json.tokensPerMessage === "number" ? { tokensPerMessage: json.tokensPerMessage } : {}),
      ...(typeof json.pinHash === "string" ? { pinHash: json.pinHash, pinDiffers: json.pinHash !== localPin } : {}),
      ...(badge ? { badge } : {}),
    };
  } catch (e) {
    const name = (e as Error)?.name;
    return { ok: false, error: name === "TimeoutError" || name === "AbortError" ? "curatedmcp.com did not answer in time" : "could not reach curatedmcp.com" };
  }
}

/** Whether --share should ask for a live badge for this preview. */
export function wantsLiveBadge(p: ServerPreview): boolean {
  return !!p.badge && p.badge.kind === "static";
}
