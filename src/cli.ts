#!/usr/bin/env node
import * as fs from "fs";
import { scanConfigs } from "./scanner.js";
import { analyzeServer } from "./risk.js";
import { getCatalog, EMPTY_CATALOG } from "./catalog.js";
import { printReport, printJson, printShareResult, printShareHint, printServerPreview, printDeep, printTokenCard } from "./report.js";
import { uploadReport, confirmShare } from "./share.js";
import { previewServer, headersFromArgs, deepScan, tokenCardUrl, requestLiveBadge, wantsLiveBadge, type DeepReport } from "./preview.js";
import { RemoteError } from "./remote.js";
import type { AuditReport, AnalyzedServer, MCPServerEntry } from "./types.js";

function flagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i >= 0) return args[i + 1];
  const eq = args.find((a) => a.startsWith(name + "="));
  return eq?.slice(name.length + 1);
}

/**
 * `--server <url>`: pre-review one remote MCP server. Connects to that URL
 * only; local configs are not read and nothing is started.
 * With --share (and not --offline), also asks curatedmcp.com for a live badge:
 * that sends the server URL, nothing else.
 * Exit 0 clean, 1 URL findings, 2 could not connect or bad arguments.
 */
async function runServerMode(args: string[], url: string | undefined, jsonMode: boolean, noFetch: boolean, share: boolean) {
  if (!url || url.startsWith("-")) {
    console.error("--server needs the http(s) URL of a remote MCP server, e.g. --server https://example.com/mcp");
    process.exitCode = 2;
    return;
  }
  try {
    const headers = headersFromArgs(args);
    const catalog = noFetch ? EMPTY_CATALOG : await getCatalog();
    const preview = await previewServer(url, catalog, { headers });
    if (share && !noFetch && wantsLiveBadge(preview)) {
      preview.liveBadge = await requestLiveBadge(url, preview.pin.hash);
    }
    if (jsonMode) console.log(JSON.stringify(preview, null, 2));
    else await printServerPreview(preview, { offline: noFetch, share });
    if (preview.endpointFindings.length || preview.toolFindings.length) process.exitCode = 1;
  } catch (e) {
    if (!(e instanceof RemoteError)) throw e;
    if (jsonMode) console.log(JSON.stringify({ error: e.message, code: e.code }, null, 2));
    else console.error(`Pre-review failed: ${e.message}`);
    process.exitCode = 2;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const jsonMode = args.includes("--json");
  const noFetch = args.includes("--offline");
  const shareFlag = args.includes("--share");
  const noShare = args.includes("--no-share");
  const deep = args.includes("--deep");
  const projectDir = parseProjectDir(args);
  // A mistyped --project path must not pass CI by finding nothing.
  if (projectDir !== undefined && !isDirectory(projectDir)) {
    console.error(`--project: "${projectDir}" is not a directory.`);
    process.exitCode = 2;
    return;
  }

  if (args.includes("--server") || args.some((a) => a.startsWith("--server="))) {
    await runServerMode(args, flagValue(args, "--server"), jsonMode, noFetch, shareFlag);
    return;
  }

  // Load catalog (skip fetch in offline mode)
  const catalog = noFetch ? EMPTY_CATALOG : await getCatalog();

  // Scan all config files
  const configFiles = scanConfigs({ projectDir });

  const allServers: AnalyzedServer[] = [];
  const entries: MCPServerEntry[] = [];
  const foundFiles: string[] = [];

  for (const { filePath, servers } of configFiles) {
    if (servers.length > 0) foundFiles.push(filePath);
    for (const server of servers) {
      entries.push(server);
      allServers.push(analyzeServer(server, catalog));
    }
  }

  const report: AuditReport = {
    scannedAt: new Date().toLocaleString(),
    configFiles: foundFiles,
    totalServers: allServers.length,
    high:       allServers.filter((s) => s.level === "HIGH"),
    medium:     allServers.filter((s) => s.level === "MEDIUM"),
    verified:   allServers.filter((s) => s.level === "VERIFIED"),
    listed:     allServers.filter((s) => s.level === "LISTED"),
    unverified: allServers.filter((s) => s.level === "LOW"),
  };

  // --deep: connect to the remote servers in the configs and measure their
  // tool lists. Local (stdio) servers are never started.
  const deepReport: DeepReport | undefined = deep ? await deepScan(entries) : undefined;

  if (jsonMode) {
    printJson(deepReport ? { ...report, deep: deepReport } : report);
  } else {
    await printReport(report, { offline: noFetch, project: projectDir !== undefined });
    if (deepReport) await printDeep(deepReport);
  }

  // Shareable web report — opt-in. `--share` skips the prompt; in a TTY we
  // ask; non-interactive runs (CI, pipes) never upload without --share.
  const canShare = !noFetch && !noShare && !jsonMode && report.totalServers > 0;
  if (canShare) {
    const wantShare = shareFlag || (process.stdin.isTTY ? await confirmShare() : false);
    if (wantShare) {
      const result = await uploadReport(report);
      await printShareResult(result);
      // The token card is built locally; nothing about tokens is uploaded.
      if (deepReport && deepReport.totalTools > 0) await printTokenCard(tokenCardUrl(deepReport.totalTokensPerMessage));
    } else if (!shareFlag) {
      await printShareHint();
    }
  }

  // Exit with non-zero if high risk servers found
  if (report.high.length > 0 && !jsonMode) {
    process.exitCode = 1;
  }
}

// `--project` scans only the configs inside a project directory (for CI on a
// repo checkout). Forms: `--project` (current directory), `--project <dir>`,
// `--project=<dir>`.
function parseProjectDir(args: string[]): string | undefined {
  const i = args.findIndex((a) => a === "--project" || a.startsWith("--project="));
  if (i === -1) return undefined;
  const a = args[i];
  if (a.startsWith("--project=")) return a.slice("--project=".length) || ".";
  const next = args[i + 1];
  return next !== undefined && !next.startsWith("-") ? next : ".";
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

main().catch((err) => {
  console.error("Audit failed:", err);
  process.exit(1);
});
