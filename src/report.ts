import type { AuditReport, AnalyzedServer } from "./types.js";
import { KNOWN_BAD_UPDATED } from "./endpoints.js";
import type { DeepReport, ServerPreview } from "./preview.js";
import { formatTokens } from "./tokens.js";

// Chalk is ESM-only in v5, we import dynamically
let chalk: typeof import("chalk").default;

async function getChalk() {
  if (!chalk) {
    const m = await import("chalk");
    chalk = m.default;
  }
  return chalk;
}

const FLAG_LABELS: Record<string, string> = {
  FILE_SYSTEM_ACCESS: "FILE_SYSTEM_ACCESS",
  KEYCHAIN_ACCESS:    "KEYCHAIN_ACCESS",
  CREDENTIAL_IN_ENV:  "CREDENTIAL_IN_ENV",
  NETWORK_ACCESS:     "NETWORK_ACCESS",
  KNOWN_BAD:          "KNOWN_BAD",
  RISKY_ENDPOINT:     "RISKY_ENDPOINT",
  UNVERIFIED:         "NOT_IN_CATALOG",
};

// UTM tags let curatedmcp.com analytics attribute Pro signups to the CLI.
// `campaign` says which nudge was shown.
function proUrl(campaign: "high_risk" | "no_high_risk"): string {
  return `https://curatedmcp.com/auditor?utm_source=cli&utm_medium=auditor&utm_campaign=${campaign}#pro`;
}

// Teams are the paid path: one assessment covers every developer's machine.
export const ASSESSMENT_URL =
  "https://curatedmcp.com/assessment?utm_source=cli&utm_medium=auditor&utm_campaign=high_risk&utm_content=assessment";

export async function printReport(report: AuditReport, opts: { offline?: boolean; project?: boolean } = {}): Promise<void> {
  const c = await getChalk();

  console.log("\n" + c.bold("MCP Security Audit") + c.dim(`, ${report.scannedAt}`));
  console.log(c.dim("━".repeat(50)));
  console.log();

  if (report.configFiles.length === 0) {
    if (opts.project) {
      console.log(c.yellow("No MCP configuration files found in this project."));
      console.log(c.dim("Looked for .mcp.json, .claude/mcp.json, .cursor/mcp.json, .vscode/mcp.json, .codex/config.toml and .gemini/settings.json."));
    } else {
      console.log(c.yellow("No MCP configuration files found on this machine."));
      console.log(c.dim("Install Claude Desktop, Cursor, or Claude Code to get started."));
    }
    console.log();
    return;
  }

  console.log(c.dim(`Found ${report.configFiles.length} config file${report.configFiles.length !== 1 ? "s" : ""}. ${report.totalServers} server${report.totalServers !== 1 ? "s" : ""} detected.`));
  for (const f of report.configFiles) {
    console.log(c.dim(`  ✓ ${f}`));
  }
  console.log();

  if (report.high.length > 0) {
    console.log(c.red.bold(`HIGH RISK (${report.high.length})`));
    for (const s of report.high) {
      printServer(c, s, "red");
    }
    console.log();
  }

  if (report.medium.length > 0) {
    console.log(c.yellow.bold(`MEDIUM RISK (${report.medium.length})`));
    for (const s of report.medium) {
      printServer(c, s, "yellow");
    }
    console.log();
  }

  if (report.unverified.length > 0) {
    console.log(c.dim(`NOT IN CATALOG (${report.unverified.length}): no risk flags, not reviewed by CuratedMCP`));
    for (const s of report.unverified) {
      console.log(c.dim(`  ? ${s.name}`));
      console.log(c.dim(`    ${s.sourceFile}`));
    }
    console.log();
  }

  if (report.listed.length > 0) {
    console.log(c.cyan(`LISTED (${report.listed.length}): in the CuratedMCP catalog, not yet Verified`));
    console.log(c.dim(`  ${report.listed.map((s) => s.name).join(", ")}`));
    console.log();
  }

  if (report.verified.length > 0) {
    console.log(c.green(`VERIFIED (${report.verified.length}): passed a human Verified Review`));
    const names = report.verified.map((s) => s.name).join(", ");
    console.log(c.dim(`  ✓ ${names}`));
    console.log();
  }

  console.log(
    c.dim(`Known-bad list updated ${KNOWN_BAD_UPDATED}. Matching is by package or endpoint, never by the name in your config.`)
  );
  if (opts.offline) console.log(c.dim("Offline: catalog not checked, so nothing can show as Listed or Verified."));
  console.log();

  // Upgrade prompt — shown when HIGH risks exist. Pro for one machine, the
  // assessment for a team.
  const licenseKey = process.env.CURATEDMCP_KEY ?? process.env.MCP_AUDITOR_KEY;
  if (report.high.length > 0) {
    console.log(c.dim("─".repeat(50)));
    if (!licenseKey) {
      console.log(
        c.yellow.bold("  ⚡ Auditor Pro ($9/month)") +
          c.dim(": weekly scans, an email when a new HIGH risk or known-bad server appears")
      );
      console.log(
        c.dim("  Set up automated monitoring: ") +
          c.cyan(proUrl("high_risk"))
      );
    }
    console.log(
      c.bold("  For a team: MCP Exposure Assessment ($2,500 flat, one week)") +
        c.dim(": every MCP server across your developers' machines, risk-graded, with a remediation plan")
    );
    console.log(c.dim("  ") + c.cyan(ASSESSMENT_URL));
    console.log(c.dim("─".repeat(50)));
  }
  if (licenseKey) {
    console.log(c.dim("Syncing scan results…"));
    await syncResults(report, licenseKey).catch(() => {
      console.log(c.dim("Sync skipped (offline or invalid key)."));
    });
  } else if (report.high.length === 0) {
    console.log(
      c.dim("Automate this scan ($9/month): ") +
        c.cyan(proUrl("no_high_risk"))
    );
  }
  console.log();
}

export async function printShareResult(
  result: import("./share.js").ShareResult | null
): Promise<void> {
  const c = await getChalk();
  if (!result) {
    console.log(c.dim("Could not generate the web report (offline or server unavailable)."));
    console.log();
    return;
  }
  console.log(c.bold("Shareable report") + c.dim(`: grade ${result.grade}`));
  console.log("  " + c.cyan(result.url));
  console.log(c.dim("  Unlisted URL: paste it in Slack or send it to your security lead."));
  if (result.badgeUrl) {
    console.log(c.dim(`  README badge: ${result.badgeUrl}`));
  }
  console.log();
}

export async function printShareHint(): Promise<void> {
  const c = await getChalk();
  console.log(
    c.dim("Tip: re-run with ") +
      c.cyan("--share") +
      c.dim(" to get a shareable web report (server names + risk flags only).")
  );
  console.log();
}

async function syncResults(
  report: AuditReport,
  key: string
): Promise<void> {
  const payload = {
    key,
    scannedAt: report.scannedAt,
    totalServers: report.totalServers,
    configFiles: report.configFiles,
    high: report.high.map((s) => ({
      name: s.name,
      flags: s.flags,
      command: s.command ?? null,
      sourceFile: s.sourceFile,
    })),
    medium: report.medium.map((s) => ({
      name: s.name,
      flags: s.flags,
      command: s.command ?? null,
      sourceFile: s.sourceFile,
    })),
    unverified: report.unverified.map((s) => ({ name: s.name, sourceFile: s.sourceFile })),
    verified: report.verified.map((s) => ({ name: s.name })),
    listed: report.listed.map((s) => ({ name: s.name })),
  };

  const res = await fetch("https://curatedmcp.com/api/v1/auditor/sync", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000),
  });

  if (res.ok) {
    const c = await getChalk();
    console.log(c.green("  ✓ Scan synced. Check your email for any new risk alerts."));
  }
}

function printServer(
  c: typeof import("chalk").default,
  s: AnalyzedServer,
  color: "red" | "yellow"
): void {
  const flagStr = s.flags.map((f) => FLAG_LABELS[f]).join(", ");
  console.log(c[color](`  ⚠ ${s.name}`) + c.dim(`: ${flagStr}`));
  console.log(c.dim(`    ${s.sourceFile}`));
  if (s.command) console.log(c.dim(`    ${s.command}`));
  for (const f of s.findings ?? []) {
    const label = f.kind === "KNOWN_BAD" ? c.red.bold("    KNOWN BAD ") : c.yellow("    risky endpoint ");
    console.log(label + c.dim(`${f.url}`));
    console.log(c.dim(`      ${f.reason}`));
  }
}

export function printJson(report: AuditReport & { deep?: unknown }): void {
  console.log(JSON.stringify(report, null, 2));
}

// ---------------------------------------------------------------------------
// --server and --deep

const n = (x: number) => x.toLocaleString("en-US");

export async function printServerPreview(p: ServerPreview, opts: { offline?: boolean; share?: boolean } = {}): Promise<void> {
  const c = await getChalk();
  const name = [p.serverInfo?.name, p.serverInfo?.version].filter(Boolean).join(" ");
  console.log("\n" + c.bold("MCP Server Pre-review") + c.dim(`, ${new Date().toLocaleString()}`));
  console.log(c.dim("━".repeat(50)));
  console.log(c.dim("Server   ") + p.url);
  console.log(c.dim("Answered ") + (name || "(no serverInfo)") + c.dim(` · ${p.transport === "sse" ? "legacy SSE" : "Streamable HTTP"}`));
  console.log();
  console.log(c.bold(`Tools    ${p.cost.toolCount}`));
  console.log(
    c.dim("Size     ") +
      `${n(p.cost.descriptionChars)} chars of descriptions + ${n(p.cost.schemaChars)} chars of input schemas`
  );
  console.log(
    c.bold(`Cost     ${formatTokens(p.cost.tokensPerMessage)} tokens per message`) +
      c.dim(" (every tool definition is sent with every message; characters ÷ 4, approximate)")
  );
  const heavy = p.cost.tools.slice(0, 5);
  if (heavy.length > 1) {
    console.log(c.dim("Heaviest tools"));
    const w = Math.max(...heavy.map((t) => t.name.length));
    for (const t of heavy) console.log(c.dim(`  ${t.name.padEnd(w)}  ${formatTokens(t.tokens).padStart(6)}`));
  }
  console.log();

  const findings = [...p.endpointFindings.map((f) => ({ where: "server address", ...f })), ...p.toolFindings.map((f) => ({ where: `tool ${f.tool}`, ...f }))];
  if (findings.length === 0) {
    console.log(c.green("✓ URL checks: no known-bad or risky URL patterns") + c.dim(" (server address, tool descriptions and schemas)"));
  } else {
    console.log(c.red.bold(`URL checks: ${findings.length} finding${findings.length === 1 ? "" : "s"}`));
    for (const f of findings) {
      const label = f.kind === "KNOWN_BAD" ? c.red.bold("  KNOWN BAD ") : c.yellow("  risky URL ");
      console.log(label + c.dim(`in ${f.where}: ${f.url}`));
      console.log(c.dim(`    ${f.reason}`));
    }
  }
  console.log();
  console.log(c.dim("Pin      ") + p.pin.hash);
  console.log(c.dim("         Re-run later and compare: a different pin means a tool description or schema changed."));
  console.log();

  if (!p.badge) {
    console.log(c.yellow("No badge until the URL findings above are fixed."));
  } else if (p.badge.kind === "catalog") {
    console.log(c.bold("README badge") + c.dim(" (live, served by curatedmcp.com for your listing):"));
    console.log("  " + c.cyan(p.badge.markdown));
  } else if (p.liveBadge?.ok && p.liveBadge.badge) {
    const lb = p.liveBadge;
    console.log(c.bold("README badge") + c.dim(" (live: curatedmcp.com checked the server itself and re-checks it weekly):"));
    console.log("  " + c.cyan(lb.badge!.markdown));
    if (lb.pinDiffers) {
      console.log(
        c.yellow("  Note: ") +
          c.dim(`curatedmcp.com saw a different tool list (${lb.toolCount ?? "?"} tools, ${formatTokens(lb.tokensPerMessage ?? 0)} tokens). Tools that depend on sign-in or on the caller differ.`)
      );
    }
  } else {
    console.log(c.bold("README badge") + c.dim(" (static, numbers from this run):"));
    console.log("  " + c.cyan(p.badge.markdown));
    const lb = p.liveBadge;
    if (lb && !lb.ok) {
      console.log(c.dim(`  Live badge unavailable: ${lb.error}.`));
    } else if (lb && lb.ok) {
      const why =
        lb.status === "AUTH_REQUIRED" ? "the server needs sign-in, and curatedmcp.com never takes tokens"
        : lb.status === "UNREACHABLE" ? `curatedmcp.com could not reach it${lb.reason ? ` (${lb.reason})` : ""}`
        : lb.status === "FINDINGS" ? "curatedmcp.com's own check found a risky address"
        : `curatedmcp.com returned ${lb.status}`;
      console.log(c.dim(`  No live badge: ${why}.`));
    } else if (!opts.offline && !opts.share) {
      console.log(
        c.dim("  For a live badge that curatedmcp.com checks itself and re-checks weekly, re-run with ") +
          c.cyan("--share") +
          c.dim(" (sends the server URL only).")
      );
    }
    console.log(
      c.dim(opts.offline ? "  Offline: catalog not checked. " : "  Not listed on CuratedMCP yet. ") +
        c.dim("List it free at ") +
        c.cyan("https://curatedmcp.com/publish?utm_source=cli&utm_medium=auditor&utm_campaign=server_preview") +
        c.dim(" to appear in the catalog.")
    );
  }
  console.log();
}

export async function printDeep(d: DeepReport): Promise<void> {
  const c = await getChalk();
  console.log(c.bold("TOKEN COST") + c.dim(": remote servers, connected directly; local commands are never started"));
  const ok = d.servers.filter((s) => s.status === "ok");
  if (ok.length === 0) {
    console.log(c.dim("  No remote server answered, so nothing to measure."));
  } else {
    console.log(
      c.bold(`  Your MCP setup costs ${formatTokens(d.totalTokensPerMessage)} tokens per message`) +
        c.dim(` (${d.totalTools} tools from ${ok.length} remote server${ok.length === 1 ? "" : "s"})`)
    );
    const w = Math.max(...ok.map((s) => s.name.length));
    ok.forEach((s, i) => {
      console.log(
        c.dim(`  ${String(i + 1).padStart(2)}. `) +
          s.name.padEnd(w) +
          c.dim(`  ${String(s.toolCount).padStart(3)} tools  `) +
          formatTokens(s.tokensPerMessage!).padStart(6)
      );
    });
  }
  for (const s of d.servers.filter((x) => x.status !== "ok")) {
    console.log(c.dim(`   -  ${s.name}: not measured, ${s.error}`));
  }
  if (d.notStarted.length) {
    console.log(c.dim(`  Local servers not started (${d.notStarted.length}): ${d.notStarted.join(", ")}`));
  }
  for (const s of ok) {
    for (const f of s.toolFindings ?? []) {
      const label = f.kind === "KNOWN_BAD" ? c.red.bold("  KNOWN BAD ") : c.yellow("  risky URL ");
      console.log(label + c.dim(`in ${s.name}/${f.tool}: ${f.url}. ${f.reason}`));
    }
  }
  console.log(c.dim(`  Approximate: ${d.method}.`));
  console.log();
}

export async function printTokenCard(url: string): Promise<void> {
  const c = await getChalk();
  console.log(c.bold("Token-cost card") + c.dim(": an image link that carries only your total"));
  console.log("  " + c.cyan(url));
  console.log(c.dim("  Token numbers are not uploaded to curatedmcp.com."));
  console.log();
}
