#!/usr/bin/env node
/**
 * Safely archives/undeploys old active Apps Script deployments via clasp
 * while protecting @HEAD and your live Web App deployment ID(s).
 *
 * Usage:
 *   # 1. Inspect all active deployments (safe preview — makes no changes):
 *   npm run cleanup-deployments
 *
 *   # 2. Preview keeping a specific live deployment ID (recommended):
 *   npm run cleanup-deployments -- --keep AKfycb... --dry-run
 *
 *   # 3. Undeploy everything except @HEAD and your live deployment ID:
 *   npm run cleanup-deployments -- --keep AKfycb...
 *
 *   # 4. Or keep only the highest-numbered versioned deployment (+ @HEAD):
 *   npm run cleanup-deployments -- --keep-latest
 *
 * Tip: You can also set LIVE_DEPLOYMENT_ID in your environment instead of
 * passing --keep every time.
 */

import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

const CLASP_BIN = process.env.CLASP_BIN || "clasp";

function printUsage() {
  console.log(`Usage:
  node scripts/cleanup-deployments.mjs [--keep <id>[,<id2>...]] [--keep-latest] [--dry-run]

Options:
  --keep <id>    Deployment ID(s) to preserve (repeatable or comma-separated).
                 Can also be set via the LIVE_DEPLOYMENT_ID env var.
  --keep-latest  Preserve only the highest-numbered versioned deployment (plus @HEAD).
  --dry-run, -n  Show what would be kept vs. undeployed without making changes.
  --help, -h     Show this help message.

Safety:
  - @HEAD is always preserved.
  - Running with neither --keep nor --keep-latest defaults to a read-only preview.
  - Every --keep ID must match an existing deployment; otherwise the script aborts.`);
}

export function parseArgs(argv, env = process.env) {
  const keepIds = new Set();
  let keepLatest = false;
  let dryRun = false;
  let help = false;

  if (env.LIVE_DEPLOYMENT_ID) {
    for (const part of env.LIVE_DEPLOYMENT_ID.split(",")) {
      const trimmed = part.trim();
      if (trimmed) keepIds.add(trimmed);
    }
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--dry-run" || arg === "-n") {
      dryRun = true;
    } else if (arg === "--keep-latest") {
      keepLatest = true;
    } else if (arg === "--keep") {
      const next = argv[++i];
      if (!next || next.startsWith("-")) {
        throw new Error("--keep requires a deployment ID.");
      }
      for (const part of next.split(",")) {
        const trimmed = part.trim();
        if (trimmed) keepIds.add(trimmed);
      }
    } else if (arg.startsWith("--keep=")) {
      const val = arg.slice("--keep=".length);
      for (const part of val.split(",")) {
        const trimmed = part.trim();
        if (trimmed) keepIds.add(trimmed);
      }
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { keepIds, keepLatest, dryRun, help };
}

/**
 * Parses `clasp deployments` / `clasp list-deployments` stdout lines like:
 *   - AKfycb... @HEAD
 *   - AKfycb... @18
 *   - AKfycb... @18 - Version 1.0.0
 */
export function parseDeploymentsOutput(stdout) {
  const deployments = [];
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = line.match(/^-\s+(\S+)\s+@(HEAD|\d+)(?:\s+-\s+(.*))?$/);
    if (!match) continue;

    const id = match[1];
    const versionRaw = match[2];
    const isHead = versionRaw === "HEAD";
    const version = isHead ? null : Number(versionRaw);
    const description = (match[3] || "").trim();

    deployments.push({ id, isHead, version, description });
  }
  return deployments;
}

/**
 * Computes which deployments to keep and which to undeploy.
 */
export function planCleanup(deployments, { keepIds, keepLatest }) {
  const byId = new Map(deployments.map((d) => [d.id, d]));

  for (const id of keepIds) {
    if (!byId.has(id)) {
      throw new Error(
        `Deployment ID "${id}" from --keep was not found in active deployments. Aborting so nothing is deleted by mistake.`
      );
    }
  }

  const resolvedKeep = new Set(keepIds);

  // Always protect @HEAD.
  for (const d of deployments) {
    if (d.isHead) resolvedKeep.add(d.id);
  }

  // If --keep-latest was requested, also protect the highest-numbered version.
  if (keepLatest) {
    const versioned = deployments
      .filter((d) => !d.isHead && typeof d.version === "number")
      .sort((a, b) => b.version - a.version);
    if (versioned.length > 0) {
      resolvedKeep.add(versioned[0].id);
    }
  }

  const keep = deployments.filter((d) => resolvedKeep.has(d.id));
  const remove = deployments.filter((d) => !resolvedKeep.has(d.id));
  return { keep, remove };
}

function runClasp(args) {
  return spawnSync(CLASP_BIN, args, {
    encoding: "utf8",
    shell: process.platform === "win32"
  });
}

function listDeployments() {
  let res = runClasp(["deployments"]);
  if (res.error && res.error.code === "ENOENT") {
    throw new Error(
      `Could not find "${CLASP_BIN}" on PATH. Install clasp (npm install -g @google/clasp) and run "clasp login" first.`
    );
  }
  if (res.status !== 0) {
    // Fallback for clasp v3 setups if alias isn't available
    const fallback = runClasp(["list-deployments"]);
    if (fallback.status === 0) {
      res = fallback;
    } else {
      const errOut = (res.stderr || res.stdout || "").trim();
      throw new Error(`Failed to list deployments via clasp:\n${errOut}`);
    }
  }
  return parseDeploymentsOutput(res.stdout);
}

function undeployOne(id) {
  let res = runClasp(["undeploy", id]);
  if (res.status !== 0) {
    const fallback = runClasp(["delete-deployment", id]);
    if (fallback.status === 0) {
      return { ok: true };
    }
    const errOut = (res.stderr || res.stdout || fallback.stderr || fallback.stdout || "").trim();
    return { ok: false, error: errOut || `exit code ${res.status}` };
  }
  return { ok: true };
}

function formatDeployment(d) {
  const ver = d.isHead ? "@HEAD" : `@${d.version}`;
  const desc = d.description ? ` — ${d.description}` : " — (Untitled)";
  return `  ${d.id}  ${ver.padEnd(6)}${desc}`;
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}\n`);
    printUsage();
    process.exit(1);
  }

  if (opts.help) {
    printUsage();
    process.exit(0);
  }

  const deployments = listDeployments();
  if (deployments.length === 0) {
    console.log("No deployments found.");
    return;
  }

  const explicitTargetProvided = opts.keepIds.size > 0 || opts.keepLatest;
  if (!explicitTargetProvided) {
    console.log(`Active deployments (${deployments.length}):\n`);
    for (const d of deployments) {
      console.log(formatDeployment(d));
    }
    const nonHead = deployments.filter((d) => !d.isHead);
    if (nonHead.length === 0) {
      console.log("\nOnly @HEAD exists — nothing to clean up.");
      return;
    }
    const newest = [...nonHead].sort((a, b) => (b.version || 0) - (a.version || 0))[0];
    console.log(`
No changes made (preview mode). To archive old deployments while keeping your live Web App URL:

  # Keep a specific deployment ID (recommended — check which URL is embedded in Google Sites):
  npm run cleanup-deployments -- --keep ${newest.id}

  # Or keep only the latest version (@${newest.version}) plus @HEAD:
  npm run cleanup-deployments -- --keep-latest

Add --dry-run to either command to preview first.`);
    return;
  }

  let plan;
  try {
    plan = planCleanup(deployments, opts);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }

  console.log(`Keeping (${plan.keep.length}):`);
  for (const d of plan.keep) console.log(formatDeployment(d));

  if (plan.remove.length === 0) {
    console.log("\nNothing to undeploy — all active deployments are in the keep list.");
    return;
  }

  console.log(`\n${opts.dryRun ? "Would undeploy" : "Undeploying"} (${plan.remove.length}):`);
  for (const d of plan.remove) console.log(formatDeployment(d));

  if (opts.dryRun) {
    console.log("\nDry run complete — no changes made.");
    return;
  }

  console.log("");
  let succeeded = 0;
  let failed = 0;
  for (let i = 0; i < plan.remove.length; i++) {
    const d = plan.remove[i];
    const ver = d.isHead ? "@HEAD" : `@${d.version}`;
    process.stdout.write(`[${i + 1}/${plan.remove.length}] Undeploying ${d.id} (${ver})... `);
    const result = undeployOne(d.id);
    if (result.ok) {
      console.log("done");
      succeeded++;
    } else {
      console.log(`FAILED (${result.error})`);
      failed++;
    }
  }

  console.log(`\nFinished: ${succeeded} undeployed, ${failed} failed, ${plan.keep.length} kept.`);
  if (succeeded > 0) {
    console.log(
      "Tip: To also remove the unlinked old version snapshots, open Apps Script -> Project History -> Bulk delete versions."
    );
  }

  if (failed > 0) {
    process.exit(1);
  }
}

const isDirectRun =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  try {
    main();
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}
