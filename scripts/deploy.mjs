#!/usr/bin/env node
/**
 * CartBase deployment CLI.
 *
 * Idempotent: re-running reuses the Worker, D1 database and
 * existing secrets instead of creating new resources or overwriting data.
 *
 * Usage:
 *   node scripts/deploy.mjs
 *   node scripts/deploy.mjs --new-store --name cartbase-fashion
 *   node scripts/deploy.mjs --name cartbase-fashion
 *   node scripts/deploy.mjs --check          # non-mutating environment check
 *   node scripts/deploy.mjs --skip-build
 *   node scripts/deploy.mjs --no-open        # do not open the browser
 */
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { stripJsonComments } from "./lib/jsonc-edit.mjs";
import { bindDatabase, dbBinding, listDatabases, newStoreConfig, planDeployment, workerSecrets } from "./lib/deployment.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const CONFIG_PATH = path.join(ROOT, "wrangler.jsonc");
const STATE_DIR = path.join(ROOT, ".cartbase");
const WRANGLER = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const args = process.argv.slice(2).filter((arg) => arg !== "--");

const flags = new Set(args.filter((arg) => arg.startsWith("--")));
const nameArgIndex = args.indexOf("--name");
const nameArg = nameArgIndex !== -1 ? args[nameArgIndex + 1] : null;

function log(message) {
  process.stdout.write(`\n${message}\n`);
}

function step(message) {
  process.stdout.write(`\n▸ ${message}\n`);
}

function fail(message) {
  console.error(`\n✖ ${message}\n`);
  process.exit(1);
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    cwd: ROOT,
    encoding: "utf8",
    shell: command === "pnpm" && process.platform === "win32",
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    maxBuffer: 20 * 1024 * 1024,
  });
  if (options.capture) {
    return {
      status: result.status ?? 1,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  }
  if (result.status !== 0) {
    if (result.stderr) process.stderr.write(result.stderr);
    fail(`Command failed: ${command} ${commandArgs.join(" ")}`);
  }
  return { status: 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function wrangler(args) {
  return run(process.execPath, [WRANGLER, ...args], { capture: true });
}

function loadState(file) {
  if (!fs.existsSync(file)) return null;
  try {
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof state?.workerName !== "string" || typeof state?.d1Id !== "string") throw new Error();
    return state;
  } catch {
    throw new Error("Invalid deployment state. Restore the matching state file before deploying.");
  }
}

function saveState(file, state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

function target() {
  const supported = ["--name", "--new-store", "--skip-build", "--no-open", "--check", "--dry-run", "--refresh-setup-token"];
  if (args.some((arg, index) => !(nameArgIndex >= 0 && index === nameArgIndex + 1) && !supported.includes(arg)) ||
      args.filter((arg) => arg === "--name").length > 1) {
    throw new Error("Unexpected deployment arguments. Use --name <worker> to select a target.");
  }
  const rootSource = fs.readFileSync(CONFIG_PATH, "utf8");
  const root = JSON.parse(stripJsonComments(rootSource));
  const newStore = flags.has("--new-store");
  const name = nameArgIndex !== -1 ? nameArg : (process.env.CARTBASE_NAME || root.name);
  if (!name || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name) || name.startsWith("--")) {
    throw new Error("Provide a valid Worker name with --name. Use lowercase letters, digits or hyphens.");
  }
  const named = name !== root.name;
  const file = named ? path.join(ROOT, `wrangler.cartbase-${name}.jsonc`) : CONFIG_PATH;
  const stateFile = path.join(STATE_DIR, named ? `deploy-${name}.json` : "deploy.json");
  if (newStore && (!named || fs.existsSync(file))) {
    throw new Error("Use --new-store --name <unused-name> to create a separate store.");
  }
  if (!newStore && named && !fs.existsSync(file)) {
    throw new Error("No configuration for this name. Use --new-store --name <unused-name> to create a separate store.");
  }
  const source = newStore ? newStoreConfig(root, name) : fs.readFileSync(file, "utf8");
  const config = JSON.parse(stripJsonComments(source));
  if (config.name !== name) throw new Error("The requested Worker does not match the selected configuration.");
  if (named && dbBinding(config)?.database_id && dbBinding(config).database_id === dbBinding(root)?.database_id) {
    throw new Error("A separate store cannot share the primary store's DB binding.");
  }
  return { file, source, config, stateFile, newStore, state: loadState(stateFile) };
}

function randomSecret(bytes) {
  return crypto.randomBytes(bytes).toString("base64url");
}

/**
 * A local interactive deployment can open the store in the user's browser.
 * Deploy to Cloudflare runs this script inside Workers Builds, where there is
 * no user browser to open; those deployments rely on the build log and the
 * dashboard's Visit link instead.
 */
function shouldOpenBrowser() {
  if (flags.has("--no-open") || process.env.CARTBASE_NO_OPEN) return false;
  if (process.env.CI || process.env.WORKERS_CI || process.env.GITHUB_ACTIONS) return false;
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  if (process.platform === "win32" || process.platform === "darwin") return true;
  return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

function openInBrowser(url) {
  const child = process.platform === "win32"
    ? spawn("cmd", ["/c", "start", "", url], { stdio: "ignore", detached: true })
    : process.platform === "darwin"
      ? spawn("open", [url], { stdio: "ignore", detached: true })
      : spawn("xdg-open", [url], { stdio: "ignore", detached: true });
  child.on("error", () => {
    // A missing browser launcher must never fail an otherwise successful deploy.
  });
  child.unref();
  return true;
}

async function main() {
  log("CartBase → Cloudflare Workers deployment");
  const { file, source, config, stateFile, newStore, state } = target();
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 12)) fail("Node.js 22.12 or newer is required. Node 24 is recommended.");
  step("Checking Wrangler and Cloudflare authentication");
  const version = wrangler(["--version"]);
  if (version.status !== 0) fail("Wrangler is not available. Run `pnpm install` first.");
  const whoami = wrangler(["whoami"]);
  if (whoami.status !== 0 || /not authenticated|not logged in/i.test(whoami.stdout + whoami.stderr)) {
    fail("Sign in to Cloudflare with `pnpm exec wrangler login` and try again.");
  }
  const preflight = (args) => wrangler([...args, "--config", newStore ? CONFIG_PATH : file]);
  const refreshSetup = flags.has("--refresh-setup-token");
  const plan = planDeployment(preflight, config, state, newStore, refreshSetup);
  const { workerName, database, installed, createMaster, createSetup } = plan;
  step("Deployment plan");
  console.log(`  Worker: ${workerName} (${plan.secrets ? "update" : "create"})`);
  console.log(`  Config: ${path.basename(file)}`);
  console.log(`  DB: ${database.name} (${database.id ?? "create"})`);
  console.log(`  R2: ${(config.r2_buckets ?? []).map((entry) => entry.binding + " → " + entry.bucket_name).join(", ") || "none"} (unchanged)`);
  console.log(`  Master key: ${createMaster ? "generate for first installation" : "preserve"}`);
  console.log(`  Setup token: ${refreshSetup ? "replace" : createSetup ? "generate" : "preserve"}`);
  if (flags.has("--check") || flags.has("--dry-run")) {
    log("Environment check passed. No resources were changed.");
    return;
  }

  if (!flags.has("--skip-build")) {
    step("Building the storefront and admin UI");
    run("pnpm", ["run", "build"]);
  }
  // Recheck after a potentially lengthy build, before any resource changes.
  if (!newStore && fs.readFileSync(file, "utf8") !== source) fail("Deployment configuration changed during the build.");
  const current = workerSecrets(preflight, workerName);
  if (Boolean(current) !== Boolean(plan.secrets) ||
      current?.has("APP_MASTER_KEY") !== plan.secrets?.has("APP_MASTER_KEY") ||
      current?.has("SETUP_TOKEN") !== plan.secrets?.has("SETUP_TOKEN")) {
    fail("Worker secrets changed during the build. Review the deployment plan again.");
  }

  if (!database.id) {
    step("Creating D1 database");
    const creation = preflight(["d1", "create", database.name, "--no-update-config"]);
    if (creation.status !== 0) fail("D1 creation failed. Verify the database list before retrying.");
    database.id = listDatabases(preflight).find((entry) => entry.name === database.name)?.id;
    if (!database.id) fail("The new D1 database id could not be verified.");
  }
  const updated = bindDatabase(source, database);
  if (newStore || updated !== source) {
    fs.writeFileSync(file, updated, { encoding: "utf8", flag: newStore ? "wx" : "w" });
  }
  const runTarget = (args) => wrangler([...args, "--config", file]);
  step("Applying database migrations (remote)");
  const migration = runTarget(["d1", "migrations", "apply", "DB", "--remote"]);
  if (migration.status !== 0) {
    process.stderr.write(migration.stderr);
    fail("Database migrations failed. No Worker was deployed.");
  }

  // Upload only brand-new secrets together with the version. Existing values
  // never leave Cloudflare and a failed secret lookup can never rotate a key.
  const masterKey = createMaster ? randomSecret(32) : state?.appMasterKey ?? null;
  const setupToken = installed ? null : createSetup ? randomSecret(32) : state?.setupToken ?? null;
  const secrets = {};
  if (createMaster) secrets.APP_MASTER_KEY = masterKey;
  if (createSetup) secrets.SETUP_TOKEN = setupToken;
  const deployArgs = ["deploy", "--name", workerName, "--keep-vars"];
  step("Deploying the Worker");
  let secretsFile;
  let deploy;
  try {
    if (Object.keys(secrets).length) {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      secretsFile = path.join(STATE_DIR, `secrets-${crypto.randomUUID()}.json`);
      fs.writeFileSync(secretsFile, JSON.stringify(secrets), { encoding: "utf8", mode: 0o600, flag: "wx" });
      deployArgs.push("--secrets-file", secretsFile);
    }
    deploy = runTarget(deployArgs);
  } finally {
    if (secretsFile) fs.rmSync(secretsFile, { force: true });
  }
  if (deploy.status !== 0) {
    process.stderr.write(deploy.stderr);
    fail("Worker deployment failed. Check the deployment status before retrying.");
  }
  const workerUrl = deploy.stdout.match(/https:\/\/[a-z0-9.-]+\.workers\.dev\b/i)?.[0] ?? null;
  saveState(stateFile, {
    workerName, d1Name: database.name, d1Id: database.id, workerUrl,
    appMasterKey: masterKey, setupToken, deployedAt: new Date().toISOString(),
  });
  if (!workerUrl) {
    log("Deployment complete. Use the Worker URL in the Cloudflare dashboard. Keep the saved deployment state private.");
    return;
  }
  if (!installed && !setupToken) {
    log("The existing setup token was preserved. Use the private link from the original installation.");
  }

  const setupLink = setupToken
    ? `${workerUrl}/setup?token=${encodeURIComponent(setupToken)}`
    : null;
  const browserUrl = setupLink ?? `${workerUrl}/admin`;

  log("============================================================");
  console.log("  YOUR STORE IS READY / 商城已部署");
  console.log("");
  console.log(`  Website / 网站:  ${workerUrl}`);
  console.log(`  Admin / 后台:    ${workerUrl}/admin`);
  if (setupLink) {
    console.log("");
    console.log("  Finish setup / 打开下面链接创建管理员（一次性，请勿分享）:");
    console.log(`  ${setupLink}`);
  }
  log("============================================================");
  if (setupLink) {
    console.log("The one-time setup link stops working permanently after the first administrator is created.");
  }
  console.log(`Deployment state (including generated secrets) was saved to ${path.relative(ROOT, stateFile)} — keep it private.`);

  if (shouldOpenBrowser()) {
    try {
      openInBrowser(browserUrl);
      console.log("Opened the store in your browser. If it did not open, copy the Website link above.");
    } catch {
      console.log("Could not open a browser automatically — copy the Website link above.");
    }
  } else {
    console.log("Cloudflare Workers Builds runs remotely and cannot open your browser. Use the Website link above, or Dashboard → Workers & Pages → your project → Visit.");
  }
  log("Done.");
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
