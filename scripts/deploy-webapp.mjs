#!/usr/bin/env node
/**
 * Pushes code via clasp and updates your existing live Web App deployment
 * IN PLACE so the Google Sites embed URL never changes and no extra
 * "Untitled" deployments are created.
 *
 * Usage:
 *   npm run deploy-webapp -- --id AKfycb... -d "Update discussion board"
 *   LIVE_DEPLOYMENT_ID=AKfycb... npm run deploy-webapp -- -d "Update discussion board"
 *   npm run deploy-webapp -- --id AKfycb... --no-push --dry-run
 */

import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

const CLASP_BIN = process.env.CLASP_BIN || "clasp";

function printUsage() {
  console.log(`Usage:
  node scripts/deploy-webapp.mjs --id <deploymentId> [-d "<description>"] [--no-push] [--dry-run]

Options:
  --id, -i <id>           Existing live deployment ID to update in place.
                          Can also be set via the LIVE_DEPLOYMENT_ID env var.
  --description, -d <msg> Description for the new version (default: timestamped note).
  --no-push               Skip running "clasp push" before updating the deployment.
  --dry-run, -n           Print the clasp commands without running them.
  --help, -h              Show this help message.`);
}

export function parseDeployArgs(argv, env = process.env) {
  let deploymentId = (env.LIVE_DEPLOYMENT_ID || "").split(",")[0].trim();
  let description = "";
  let push = true;
  let dryRun = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--dry-run" || arg === "-n") {
      dryRun = true;
    } else if (arg === "--no-push") {
      push = false;
    } else if (arg === "--id" || arg === "-i") {
      const next = argv[++i];
      if (!next || next.startsWith("-")) throw new Error(`${arg} requires a deployment ID.`);
      deploymentId = next.trim();
    } else if (arg.startsWith("--id=")) {
      deploymentId = arg.slice("--id=".length).trim();
    } else if (arg === "--description" || arg === "-d") {
      const next = argv[++i];
      if (!next) throw new Error(`${arg} requires a description.`);
      description = next.trim();
    } else if (arg.startsWith("--description=")) {
      description = arg.slice("--description=".length).trim();
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!description) {
    description = `Web app update (${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC)`;
  }

  return { deploymentId, description, push, dryRun, help };
}

function runClaspInherited(args) {
  return spawnSync(CLASP_BIN, args, {
    stdio: "inherit",
    shell: process.platform === "win32"
  });
}

function runClaspCapture(args) {
  return spawnSync(CLASP_BIN, args, {
    encoding: "utf8",
    shell: process.platform === "win32"
  });
}

function main() {
  let opts;
  try {
    opts = parseDeployArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}\n`);
    printUsage();
    process.exit(1);
  }

  if (opts.help) {
    printUsage();
    process.exit(0);
  }

  if (!opts.deploymentId) {
    console.error("Error: Provide your live deployment ID with --id <deploymentId> (or set LIVE_DEPLOYMENT_ID).\n");
    console.error('Run "npm run deployments" first to see your active deployment IDs.');
    process.exit(1);
  }

  const pushArgs = ["push"];
  const deployArgs = ["deploy", "-i", opts.deploymentId, "-d", opts.description];

  if (opts.dryRun) {
    if (opts.push) console.log(`[dry-run] ${CLASP_BIN} ${pushArgs.join(" ")}`);
    console.log(`[dry-run] ${CLASP_BIN} ${deployArgs.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}`);
    return;
  }

  if (opts.push) {
    console.log("Pushing code with clasp...");
    const pushRes = runClaspInherited(pushArgs);
    if (pushRes.error && pushRes.error.code === "ENOENT") {
      throw new Error(`Could not find "${CLASP_BIN}" on PATH. Install clasp first.`);
    }
    if (pushRes.status !== 0) {
      process.exit(pushRes.status || 1);
    }
  }

  console.log(`Updating deployment ${opts.deploymentId} in place...`);
  let deployRes = runClaspCapture(deployArgs);
  if (deployRes.status !== 0) {
    // Fallback for clasp v3 command name if `deploy -i` is unavailable
    const fallbackRes = runClaspCapture([
      "update-deployment",
      opts.deploymentId,
      "-d",
      opts.description
    ]);
    if (fallbackRes.status === 0) {
      if (fallbackRes.stdout) process.stdout.write(fallbackRes.stdout);
      console.log("Live deployment updated in place (URL unchanged).");
      return;
    }
    if (deployRes.stdout) process.stdout.write(deployRes.stdout);
    if (deployRes.stderr) process.stderr.write(deployRes.stderr);
    process.exit(deployRes.status || 1);
  }

  if (deployRes.stdout) process.stdout.write(deployRes.stdout);
  console.log("Live deployment updated in place (URL unchanged).");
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
