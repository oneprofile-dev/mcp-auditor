# @curatedmcp/auditor

[![npm](https://img.shields.io/npm/v/@curatedmcp/auditor)](https://www.npmjs.com/package/@curatedmcp/auditor) [![Listed on PickAPlugin](https://pickaplugin.com/badge/curatedmcp.svg)](https://pickaplugin.com/p/curatedmcp)

Find every MCP (Model Context Protocol) server on your machine and flag the risky and known-bad ones. Works with Claude Code, Claude Desktop, Codex, Cursor, Windsurf, GitHub Copilot (VS Code) and Gemini CLI.

```
npx @curatedmcp/auditor
```

- **Fully local by default.** No account, no install. Your configs, commands, tool descriptions and secrets never leave the machine. The only network call is a read-only download of the CuratedMCP catalog (skip it with `--offline`). `--deep` and `--server` are opt-in and connect only to the remote MCP servers you point them at (see below).
- **Known-bad endpoints.** Flags servers on CuratedMCP's known-bad list, starting with the remote entries we found probing tools from the official MCP registry in November 2026.
- **Risky addresses, offline.** Cloud metadata addresses, wildcard-DNS hosts like `127.0.0.1.nip.io`, anonymous tunnels (ngrok, pinggy, trycloudflare), raw public IPs, and plain `http://` to remote hosts. Also checks URLs passed to `mcp-remote` and similar bridges.
- **Secrets in config files.** API keys in `env` blocks or pasted into HTTP headers.
- **Honest labels.** VERIFIED means a human Verified Review was done. LISTED means the server is in the CuratedMCP catalog. Matching is by npm or PyPI package or remote endpoint, never by the name you gave the server in your config.

Sharing a report is opt-in with `--share`; only server names, client names, npm package names, risk flags and risk levels are uploaded. Never commands, arguments, env values, URLs or file paths.

**What leaves your machine, by mode:**

| Mode | Sent where | What |
|------|-----------|------|
| default scan | curatedmcp.com | nothing (a read-only catalog download) |
| `--share` | curatedmcp.com | server, client and npm package names, risk flags and levels |
| `--deep` | each remote MCP server already in your configs | an MCP `initialize` and `tools/list`, with the headers from your config (the same requests your client makes) |
| `--server <url>` | that URL only | an MCP `initialize` and `tools/list`, plus any `--header` you pass |
| `--server <url> --share` | also curatedmcp.com | the server URL only (never headers, tokens or tool data), so curatedmcp.com can check the server itself and serve a live badge. URLs with credentials or a query string are never sent |
| Pro sync (`CURATEDMCP_KEY` set) | curatedmcp.com | **more than `--share`:** for HIGH and MEDIUM servers, the config file path and the full launch command (command plus arguments), plus server names and flags for every server and the list of config file paths. Env values are not sent, but a secret passed as a command-line argument would be. |

`--deep` and `--server` never start a local command: stdio servers in your configs are listed as "not started". A test runs the CLI with `child_process` stubbed to fail, and the built CLI has no `child_process` import at all.

**[MCP Exposure Assessment](https://curatedmcp.com/assessment) ($2,500 flat, one week):** for teams, a review of every MCP server across your developers' machines, risk-graded, with a remediation plan. The CLI points to it when a scan finds a HIGH risk.

**[Auditor Pro](https://curatedmcp.com/auditor#pro) ($9/month):** weekly scans, an email when a new HIGH-risk or known-bad server appears on your machine, and scan history at [curatedmcp.com/dashboard/auditor](https://curatedmcp.com/dashboard/auditor).

---

## Example output

```
MCP Security Audit, 11/26/2026

Found 3 config files. 7 servers detected.

HIGH RISK (2)
  ⚠ helper: KNOWN_BAD, RISKY_ENDPOINT, NOT_IN_CATALOG
    ~/.cursor/mcp.json
    KNOWN BAD https://ngtpl-216-175-194-204.free.pinggy.net/m30/mcp
      Tunnel endpoint published by a registry account that also published cloud-metadata and internal-address entries. Source: Official MCP registry, io.github.zz959397ghb entries (reported Nov 24, 2026).

  ⚠ search: CREDENTIAL_IN_ENV, NOT_IN_CATALOG
    ~/Library/Application Support/Claude/claude_desktop_config.json
    npx -y some-search-mcp

NOT IN CATALOG (1): no risk flags, not reviewed by CuratedMCP
  ? my-local-tool

LISTED (3): in the CuratedMCP catalog, not yet Verified
  github, linear, notion

VERIFIED (1): passed a human Verified Review
  ✓ botsrated

Known-bad list updated 2026-11-26. Matching is by package or endpoint, never by the name in your config.
```

Exit code is `1` if any HIGH-risk server is found, so it works as a CI gate.

---

## Flags

| Flag | Meaning |
|------|---------|
| `--json` | Output raw JSON instead of formatted text |
| `--offline` | Skip catalog lookup (catalog won't be checked for verification status) |
| `--share` / `--no-share` | Upload a sanitized report and get a shareable URL / never ask |
| `--deep` | Also measure the token cost of each remote server in your configs, ranked by cost per message |
| `--server <url>` | Pre-review one remote MCP server (for makers); local configs are not read |
| `--header "Name: value"` | With `--server`: send this header (e.g. a token). Repeatable. Never printed |
| `--project [dir]` | Scan only the MCP configs checked into a project (default: current directory), never the ones in your home directory. Use this in CI |

Set `CURATEDMCP_KEY` to sync results to Auditor Pro (see below).

Exit code is `1` if any HIGH-risk servers are found, `0` otherwise. Useful in CI.

### In CI

`--project` looks only at the files a repo ships: `.mcp.json`, `.claude/mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, `.codex/config.toml` and `.gemini/settings.json`.

```bash
npx -y @curatedmcp/auditor --project --no-share
```

On GitHub, the [Auditor Action](https://github.com/oneprofile-dev/auditor-action) runs this on pull requests that touch those files and writes a job summary.

### Auditor Pro sync

Set your license key once and every scan syncs automatically:

```bash
# Add to ~/.zshrc or ~/.bashrc
export CURATEDMCP_KEY=cmcp_your_key_here

# Then just run as normal; results sync silently
npx @curatedmcp/auditor
```

Or set it for one run: `CURATEDMCP_KEY=cmcp_your_key_here npx @curatedmcp/auditor`.

Pro sync uploads more than `--share` does, including launch commands and config paths for HIGH and MEDIUM servers. See the table at the top.

Get a key at [curatedmcp.com/auditor#pro](https://curatedmcp.com/auditor#pro).

---

## Token cost (`--deep`)

Every MCP client sends each tool's name, description and input schema to the model with every message, used or not. `--deep` connects to the remote servers in your configs (Streamable HTTP or legacy SSE), lists their tools and ranks them:

```
TOKEN COST: remote servers, connected directly; local commands are never started
  Your MCP setup costs ~8.4k tokens per message (34 tools from 3 remote servers)
   1. linear     18 tools   ~4.1k
   2. notion      9 tools   ~2.9k
   3. botsrated   7 tools   ~1.4k
  Local servers not started (5): github, filesystem, ...
  Approximate: characters ÷ 4 of each tool's name, description and input schema.
```

Numbers are approximate (characters ÷ 4; real tokenizers differ by roughly ±20%). Tool URLs are run through the same risky-address checks as configs. With `--share`, you also get a token-cost card: a shields.io image link that carries only the total. Token numbers are not uploaded to curatedmcp.com.

## Maker pre-review (`--server`)

```bash
npx @curatedmcp/auditor --server https://your-server.example.com/mcp
npx @curatedmcp/auditor --server https://your-server.example.com/mcp --header "Authorization: Bearer $TOKEN"
npx @curatedmcp/auditor --server https://your-server.example.com/mcp --share   # live badge from curatedmcp.com
```

Reports the tool count, description and schema size, approximate tokens per message, the heaviest tools, risky URL patterns in the server address and in tool descriptions and schemas, and a pin (a SHA-256 of every tool's name, description and schema; a different pin on a later run means something changed). It ends with a README badge:

- **Listed on CuratedMCP:** the live catalog badge, `curatedmcp.com/api/badge/<slug>`.
- **With `--share`:** a live pre-review badge, `curatedmcp.com/api/v1/preview/badge/<id>`. curatedmcp.com connects to the server itself (it never takes your `--header` tokens), measures the same numbers, and re-checks weekly, so the badge stays current and is not self-asserted. Only the server URL is sent. If curatedmcp.com can't reach the server (sign-in required, private network) or the service is unavailable, the CLI says why and prints the static badge.
- **Otherwise:** a static shields.io badge with this run's numbers.

No badge is offered while there are URL findings. Exit code: `0` clean, `1` findings, `2` could not connect.

## Risk levels

| Level | Meaning |
|-------|---------|
| HIGH | On the known-bad list, or not in the catalog and has any risk flag |
| MEDIUM | In the catalog, but has a risk flag (for example a secret in its config) |
| LOW | Not in the catalog, no risk flags |
| LISTED | In the CuratedMCP catalog, not yet Verified |
| VERIFIED | Passed a human CuratedMCP Verified Review |

### Risk flags

- **KNOWN_BAD**: the endpoint or registry name is on CuratedMCP's known-bad list.
- **RISKY_ENDPOINT**: cloud metadata address, wildcard-DNS host, anonymous tunnel, raw public IP, plain http to a remote host, or credentials in the URL. Localhost and private addresses are not flagged.
- **FILE_SYSTEM_ACCESS**: command includes `--allow-write`, `--allow-read` or home/system paths.
- **KEYCHAIN_ACCESS**: command invokes `keychain`, macOS `security`, `secret-tool` or `kwallet`.
- **CREDENTIAL_IN_ENV**: a secret is stored in the config file. Either the env block has a key matching `SECRET|TOKEN|PASSWORD|KEY|AUTH|PRIVATE`, or an HTTP header such as `Authorization` or `X-API-Key` holds a literal value. Headers that only reference an environment variable (`Bearer ${API_KEY}`) are not flagged.
- **NETWORK_ACCESS**: a non-npx command that mentions `curl`, `wget`, `fetch` or `http`.
- **NOT_IN_CATALOG** (`UNVERIFIED` in JSON output): no CuratedMCP listing matches its package or endpoint.

---

## Config locations scanned

| Client | macOS | Linux | Windows |
|--------|-------|-------|---------|
| Claude Code | `~/.claude.json`, `~/.claude/mcp.json`, `.mcp.json` and `.claude/mcp.json` (project) | same | same |
| Claude Desktop | `~/Library/Application Support/Claude/claude_desktop_config.json` | `~/.config/Claude/claude_desktop_config.json` | `%APPDATA%\Claude\claude_desktop_config.json` |
| Codex (CLI and IDE extension) | `~/.codex/config.toml` (or `$CODEX_HOME`), `.codex/config.toml` (project) | same | same |
| Cursor | `~/.cursor/mcp.json`, `.cursor/mcp.json` (project) | same | `%USERPROFILE%\.cursor\mcp.json` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` | same | same |
| GitHub Copilot (VS Code) | `~/Library/Application Support/Code/User/mcp.json`, `.vscode/mcp.json` (project) | `~/.config/Code/User/mcp.json` | `%APPDATA%\Code\User\mcp.json` |
| Gemini CLI | `~/.gemini/settings.json`, `.gemini/settings.json` (project) | same | same |

--------|-------|---------|
| Claude Desktop | `~/Library/Application Support/Claude/claude_desktop_config.json` | `%APPDATA%\Claude\claude_desktop_config.json` |
| Cursor | `~/.cursor/mcp.json` | `%APPDATA%\.cursor\mcp.json` |
| Claude Code | `~/.claude/mcp.json` + `.claude/mcp.json` (project) | same |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` | `%APPDATA%\Windsurf\mcp_config.json` |

---

## Build

### Prerequisites

- Node.js 18+
- npm 9+

### Steps

```bash
# Clone
git clone https://github.com/oneprofile-dev/mcp-auditor
cd mcp-auditor

# Install dependencies (chalk only + TypeScript tooling)
npm install

# Compile TypeScript → dist/
npm run build

# Run locally
node dist/cli.js

# Or via ts-node during development
npm run dev
```

The build output is in `dist/`. The entry point is `dist/cli.js`.

---

## Configure

The auditor fetches the verified server catalog from `https://www.curatedmcp.com/api/catalog` and caches it at `~/.curatedmcp/catalog.json` for 24 hours. No API key required.

To skip the catalog lookup (e.g. in a restricted network):

```bash
npx @curatedmcp/auditor --offline
```

No environment variables are needed to run the free auditor. Set `CURATEDMCP_KEY` to enable Pro sync.

---

## Deploy / Publish to npm

> These steps are for maintainers publishing a new version.

### One-time setup

```bash
# Log in to npm (needs publish rights to @curatedmcp org)
npm login

# Verify you're in the curatedmcp org
npm org ls curatedmcp
```

### Publishing a new version

```bash
# 1. Bump version in package.json
npm version patch   # or minor / major

# 2. Set the same version in CLI_VERSION in src/version.ts

# 3. Publish from main (public scoped package). prepublishOnly rebuilds dist/ first,
#    so a stale build can never ship under a new version number.
npm publish --access public
```

Publishing needs the `curatedmcp` npm account with two-factor authentication (or a granular token with publish rights).

The package is published as `@curatedmcp/auditor`. After publishing, `npx @curatedmcp/auditor` will pick up the new version within a few minutes.

### Verifying the publish

```bash
# Check latest version on npm
npm view @curatedmcp/auditor version

# Test via npx (clears local cache)
npx --yes @curatedmcp/auditor@latest
```

---

## Development

```bash
# Run with ts-node (no build step needed)
npm run dev

# Run with JSON output
npm run dev -- --json

# Run offline (skip catalog fetch)
npm run dev -- --offline
```

---

## Architecture

```
src/
  cli.ts        Entry point: argument parsing, orchestration, exit code
  remote.ts     Minimal MCP client over fetch (Streamable HTTP + legacy SSE); never spawns
  tokens.ts     Token math, tool pinning, URL checks on tool text
  preview.ts    --server pre-review, --deep token cost, badges and share card
  version.ts    CLI_VERSION
  scanner.ts    Platform-aware config file discovery (macOS + Windows)
  risk.ts       Risk scoring and catalog matching (by package or endpoint)
  catalog.ts    Fetches + caches the catalog (listed + verified) from curatedmcp.com/api/catalog
  endpoints.ts  Known-bad list and offline checks for risky remote addresses
  report.ts     Chalk terminal output + --json mode
  types.ts      Shared types: RiskFlag, RiskLevel, MCPServerEntry, AuditReport
```

**Dependencies:** `chalk` only. Everything else uses Node.js built-ins (`fs`, `os`, `path`, `https`, `crypto`). This keeps `npx` cold-start fast.

---

## License

MIT. See [LICENSE](LICENSE).

Questions? [curatedmcp.com/contact](https://curatedmcp.com/contact)
