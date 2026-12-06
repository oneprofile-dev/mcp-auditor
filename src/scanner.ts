import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { ClientLabel, MCPServerEntry } from "./types.js";
import { parseCodexToml } from "./toml.js";

interface ConfigFile {
  filePath: string;
  servers: MCPServerEntry[];
}

// "claude-code" = ~/.claude.json, which nests servers globally AND per-project.
// "codex-toml"  = Codex config.toml, servers under [mcp_servers.<name>].
type ConfigFormat = "claude-code" | "codex-toml";

interface ConfigLocation {
  filePath: string;
  client: ClientLabel;
  format?: ConfigFormat;
}

// Config files that live inside a project and are usually checked into its
// repo. Relative to the project directory; `--project` scans only these.
function projectLocations(dir: string): ConfigLocation[] {
  return [
    // Claude Code: project-shared config, plus the legacy .claude/mcp.json
    { filePath: path.join(dir, ".mcp.json"), client: "Claude Code" },
    { filePath: path.join(dir, ".claude", "mcp.json"), client: "Claude Code" },
    // Cursor
    { filePath: path.join(dir, ".cursor", "mcp.json"), client: "Cursor" },
    // VS Code / GitHub Copilot
    { filePath: path.join(dir, ".vscode", "mcp.json"), client: "GitHub Copilot" },
    // OpenAI Codex CLI and IDE extension (TOML)
    { filePath: path.join(dir, ".codex", "config.toml"), client: "Codex", format: "codex-toml" },
    // Gemini CLI
    { filePath: path.join(dir, ".gemini", "settings.json"), client: "Gemini CLI" },
  ];
}

// All known MCP config locations, keyed by platform
function getConfigLocations(): ConfigLocation[] {
  const home = os.homedir();
  const platform = process.platform;
  const appdata = process.env.APPDATA ?? "";
  const xdg = process.env.XDG_CONFIG_HOME ?? path.join(home, ".config");
  const codexHome = process.env.CODEX_HOME ?? path.join(home, ".codex");

  const locations: ConfigLocation[] = [
    // Project-level configs for the current directory
    ...projectLocations(process.cwd()),
    // Claude Code: legacy user-level config, and the current one (global + per-project servers)
    { filePath: path.join(home, ".claude", "mcp.json"), client: "Claude Code" },
    { filePath: path.join(home, ".claude.json"), client: "Claude Code", format: "claude-code" },
    // Gemini CLI
    { filePath: path.join(home, ".gemini", "settings.json"), client: "Gemini CLI" },
    // Cursor uses ~/.cursor on every OS (%USERPROFILE%\.cursor on Windows)
    { filePath: path.join(home, ".cursor", "mcp.json"), client: "Cursor" },
    // Windsurf
    { filePath: path.join(home, ".codeium", "windsurf", "mcp_config.json"), client: "Windsurf" },
    // OpenAI Codex CLI and IDE extension: user-level TOML
    { filePath: path.join(codexHome, "config.toml"), client: "Codex", format: "codex-toml" },
  ];

  if (platform === "darwin") {
    locations.push(
      { filePath: path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json"), client: "Claude Desktop" },
      { filePath: path.join(home, "Library", "Application Support", "Code", "User", "mcp.json"), client: "GitHub Copilot" },
    );
  }

  if (platform === "linux") {
    locations.push(
      { filePath: path.join(xdg, "Claude", "claude_desktop_config.json"), client: "Claude Desktop" },
      { filePath: path.join(xdg, "Code", "User", "mcp.json"), client: "GitHub Copilot" },
    );
  }

  if (platform === "win32") {
    locations.push(
      { filePath: path.join(appdata, "Claude", "claude_desktop_config.json"), client: "Claude Desktop" },
      { filePath: path.join(appdata, "Code", "User", "mcp.json"), client: "GitHub Copilot" },
    );
  }

  // The same file can appear twice (e.g. cwd is the home directory)
  const seen = new Set<string>();
  return locations.filter((l) => !seen.has(l.filePath) && seen.add(l.filePath));
}

function stringRecord(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === "string") out[k] = val;
  }
  return Object.keys(out).length ? out : undefined;
}

function entriesFrom(
  servers: Record<string, unknown>,
  filePath: string,
  client: ClientLabel
): MCPServerEntry[] {
  return Object.entries(servers).map(([name, def]: [string, unknown]) => {
      const d = def as Record<string, unknown>;
      return {
        name,
        command: typeof d.command === "string" ? d.command : undefined,
        args: Array.isArray(d.args) ? (d.args as string[]) : undefined,
        env: typeof d.env === "object" && d.env !== null
          ? (d.env as Record<string, string>)
          : undefined,
        url: typeof d.url === "string" ? d.url : undefined,
        headers: stringRecord(d.headers ?? d.http_headers),
        type: typeof d.type === "string" ? d.type : undefined,
        sourceFile: filePath,
        client,
      };
    });
}

function parseConfig(
  filePath: string,
  client: ClientLabel,
  format?: ConfigFormat
): MCPServerEntry[] {
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    if (format === "codex-toml") return entriesFrom(parseCodexToml(raw), filePath, client);
    const json = JSON.parse(raw);

    if (format === "claude-code") {
      // ~/.claude.json — global mcpServers plus per-project mcpServers blocks.
      // De-dupe by server name: the same server registered in several projects
      // is still one server on this machine.
      const merged: Record<string, unknown> = { ...(json.mcpServers ?? {}) };
      const projects = (json.projects ?? {}) as Record<string, { mcpServers?: Record<string, unknown> }>;
      for (const proj of Object.values(projects)) {
        for (const [name, def] of Object.entries(proj?.mcpServers ?? {})) {
          if (!(name in merged)) merged[name] = def;
        }
      }
      return entriesFrom(merged, filePath, client);
    }

    // VS Code's mcp.json nests under "servers"; everything else uses "mcpServers"
    const servers = json.mcpServers ?? json.servers ?? {};
    return entriesFrom(servers, filePath, client);
  } catch {
    return [];
  }
}

export interface ScanOptions {
  // Scan only the config files inside this directory (a repo checkout),
  // never the user-level ones in the home directory.
  projectDir?: string;
}

export function scanConfigs(opts: ScanOptions = {}): ConfigFile[] {
  const results: ConfigFile[] = [];
  const locations = opts.projectDir !== undefined
    ? projectLocations(path.resolve(opts.projectDir))
    : getConfigLocations();
  for (const { filePath, client, format } of locations) {
    if (fs.existsSync(filePath)) {
      const servers = parseConfig(filePath, client, format);
      results.push({ filePath, servers });
    }
  }
  return results;
}
