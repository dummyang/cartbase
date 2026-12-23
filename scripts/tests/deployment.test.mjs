import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { bindDatabase, planDeployment } from "../lib/deployment.mjs";
import { stripJsonComments } from "../lib/jsonc-edit.mjs";

const config = {
  name: "shop",
  main: "apps/worker/src/index.ts",
  d1_databases: [
    { binding: "ANALYTICS", database_id: "metrics-id", database_name: "metrics" },
    { binding: "DB", database_id: "shop-id", database_name: "store-data", migrations_dir: "migrations", preview_database_id: "preview" },
  ],
  r2_buckets: [{ binding: "MEDIA", bucket_name: "my-media" }],
  routes: ["example.com/*"],
};
const state = { workerName: "shop", d1Id: "shop-id", d1Name: "store-data" };
const source = JSON.stringify(config, null, 2).replace("{", "{\n  // retain this comment");
const reply = (data) => ({ status: 0, stdout: JSON.stringify(data), stderr: "" });
const database = { name: "store-data", uuid: "shop-id" };
const tables = [{ name: "installation_state" }, { name: "admins" }];
const secrets = [{ name: "APP_MASTER_KEY", type: "secret_text" }];

function inspect(responses, saved = state) {
  const calls = [];
  const run = (args) => {
    calls.push(args.slice(0, 2).join(" "));
    const response = responses.shift();
    if (!response) throw new Error("Unexpected Wrangler command");
    return response;
  };
  return { calls, plan: () => planDeployment(run, config, saved, false) };
}

describe("deployment preflight", () => {
  it.each([
    { status: 1, stdout: "[]", stderr: "permission denied" },
    { status: 1, stdout: "", stderr: "404 not found" },
    { status: 0, stdout: "invalid", stderr: "" },
    reply({}), reply([{}]), reply([null]),
  ])("stops on an unverifiable secret list", (result) => {
    const { calls, plan } = inspect([result]);
    expect(plan).toThrow(/secret/i);
    expect(calls).toEqual(["secret list"]);
  });

  it("rejects another store's saved DB before making any request", () => {
    const { calls, plan } = inspect([], { ...state, d1Id: "wrong" });
    expect(plan).toThrow(/disagree/);
    expect(calls).toEqual([]);
  });

  it("will not recreate a missing Worker from a saved deployment", () => {
    const { calls, plan } = inspect([{
      status: 1,
      stderr: 'Worker "shop" not found. If this is a new Worker, run `wrangler deploy` first to create it.',
    }]);
    expect(plan).toThrow(/saved Worker is missing/);
    expect(calls).toEqual(["secret list"]);
  });

  it("does not substitute a similarly named D1 database or parse table output", () => {
    for (const list of [reply([{ name: "shop", uuid: "another" }]), { status: 1, stdout: "shop shop-id" }]) {
      const { calls, plan } = inspect([reply(secrets), list]);
      expect(plan).toThrow(/D1|DB/);
      expect(calls).toEqual(["secret list", "d1 list"]);
    }
  });

  it("refuses to generate a replacement master key for an installed shop", () => {
    const { plan } = inspect([reply([]), reply([database]), reply([{ success: true, results: tables }]),
      reply([{ success: true, results: [{ installed: 1, has_admin: 1 }] }])]);
    expect(plan).toThrow(/APP_MASTER_KEY/);
  });

  it("stops on unknown installation state", () => {
    for (const result of [reply([]), reply([{ success: false, results: [] }]), reply([{ success: true, results: [{ name: "another_app" }] }])]) {
      const { plan } = inspect([reply(secrets), reply([database]), result]);
      expect(plan).toThrow(/installation/);
    }
  });

  it("updates only the DB binding and preserves R2, extra D1 fields and routing", () => {
    expect(bindDatabase(source, { name: database.name, id: database.uuid })).toBe(source);
    const next = bindDatabase(source, { name: "renamed", id: "shop-id" });
    expect(next).toContain("// retain this comment");
    expect(JSON.parse(stripJsonComments(next))).toEqual({
      ...config, d1_databases: [config.d1_databases[0], { ...config.d1_databases[1], database_name: "renamed" }],
    });
  });
});

// Run the real entry point against a local stub. No Cloudflare credentials,
// CLI installation, account, real deployment state or network are involved.
const fakeWrangler = `
const fs = require("node:fs");
const args = process.argv.slice(2);
const command = args.slice(0, 2).join(" ");
fs.appendFileSync("calls", command + "\\n");
if (args[0] === "--version" || args[0] === "whoami") process.exit(0);
if (command === "secret list") {
  if (process.env.MODE === "denied") process.exit(1);
  if (args.includes("second")) {
    console.error('Worker "second" not found.\\nIf this is a new Worker, run \`wrangler deploy\` first to create it.');
    process.exit(1);
  }
  const names = ${JSON.stringify(secrets)};
  if (process.env.MODE === "uninstalled") names.push({ name: "SETUP_TOKEN", type: "secret_text" });
  console.log(JSON.stringify(names));
} else if (command === "d1 list") {
  const databases = [${JSON.stringify(database)}];
  if (fs.existsSync("created")) databases.push({name: "second", uuid: "second-id"});
  console.log(JSON.stringify(databases));
} else if (command === "d1 execute") {
  const query = args[args.indexOf("--command") + 1];
  const installed = process.env.MODE === "uninstalled" ? 0 : 1;
  const results = query.includes("sqlite_schema") ? ${JSON.stringify(tables)}
    : query.includes("has_data") ? [{has_data: 0}] : [{installed, has_admin: installed}];
  console.log(JSON.stringify([{success: true, results}]));
} else if (command === "d1 create" && args[2] === "second") {
  fs.writeFileSync("created", "1");
} else if (command === "d1 migrations") {
  if (args[3] !== "DB" || !args.includes("--remote")) process.exit(2);
} else if (args[0] === "deploy") {
  const name = args[args.indexOf("--name") + 1];
  if (args.includes("--secrets-file")) {
    const data = JSON.parse(fs.readFileSync(args[args.indexOf("--secrets-file") + 1]));
    fs.writeFileSync("secret-names", JSON.stringify(Object.keys(data)));
  }
  console.log("https://" + name + ".test.workers.dev");
} else process.exit(3);
`;

function fixture(test) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cartbase-deploy-test-"));
  const read = (file) => fs.readFileSync(path.join(dir, file), "utf8");
  const write = (file, value) => fs.writeFileSync(path.join(dir, file), value);
  try {
    for (const folder of ["scripts/lib", ".cartbase", "node_modules/wrangler/bin"]) {
      fs.mkdirSync(path.join(dir, folder), { recursive: true });
    }
    for (const file of ["deploy.mjs", "lib/jsonc-edit.mjs", "lib/deployment.mjs"]) {
      fs.copyFileSync(path.resolve(import.meta.dirname, "..", file), path.join(dir, "scripts", file));
    }
    write("node_modules/wrangler/bin/wrangler.js", fakeWrangler);
    write("wrangler.jsonc", source);
    write(".cartbase/deploy.json", JSON.stringify(state));
    write("calls", "");
    const run = (args, mode = "") => spawnSync(process.execPath, ["scripts/deploy.mjs", "--no-open", "--skip-build", ...args], {
      cwd: dir, encoding: "utf8", env: { CI: "1", MODE: mode, SystemRoot: process.env.SystemRoot },
    });
    test({ dir, read, run });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("offline deployment CLI", () => {
  it("cannot silently deploy a new name against an existing shop", () => fixture(({ run, read }) => {
    expect(run(["--name", "second"]).status).toBe(1);
    expect(run(["--name=second"]).status).toBe(1);
    expect(read("calls")).toBe("");
    expect(read("wrangler.jsonc")).toBe(source);
  }));

  it("aborts a failed secret lookup before all writes", () => fixture(({ run, read }) => {
    expect(run([], "denied").status).toBe(1);
    expect(read("calls")).toContain("secret list");
    expect(read("calls")).not.toMatch(/d1 |deploy |secret put/);
    expect(read("wrangler.jsonc")).toBe(source);
  }));

  it("keeps a dry run for a new store completely read-only", () => fixture(({ dir, run, read }) => {
    const result = run(["--dry-run", "--new-store", "--name", "second"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Worker: second (create)");
    expect(read("calls")).not.toMatch(/d1 create|d1 migrations|deploy |secret put/);
    expect(fs.existsSync(path.join(dir, "wrangler.cartbase-second.jsonc"))).toBe(false);
    expect(read("wrangler.jsonc")).toBe(source);
    expect(fs.readdirSync(path.join(dir, ".cartbase"))).toEqual(["deploy.json"]);
  }));

  it("preserves a setup link by default and replaces only that token on request", () => fixture(({ dir, run, read }) => {
    const existing = run([], "uninstalled");
    expect(existing.status, existing.stderr).toBe(0);
    expect(fs.existsSync(path.join(dir, "secret-names"))).toBe(false);
    const reset = run(["--refresh-setup-token"], "uninstalled");
    expect(reset.status, reset.stderr).toBe(0);
    expect(JSON.parse(read("secret-names"))).toEqual(["SETUP_TOKEN"]);
    expect(fs.readdirSync(path.join(dir, ".cartbase"))).toEqual(["deploy.json"]);
  }));

  it("cannot issue a new setup link for an installed store", () => fixture(({ run, read }) => {
    expect(run(["--refresh-setup-token"]).status).toBe(1);
    expect(read("calls")).not.toMatch(/d1 create|d1 migrations|deploy |secret put/);
    expect(JSON.parse(read(".cartbase/deploy.json"))).toEqual(state);
  }));

  it("preserves existing bindings and secrets across a check and deployment", () => fixture(({ dir, run, read }) => {
    expect(run(["--check"]).status).toBe(0);
    expect(read("calls")).not.toMatch(/d1 create|d1 migrations|deploy |secret put/);
    expect(run([]).status).toBe(0);
    expect(read("calls")).toMatch(/d1 migrations\ndeploy /);
    expect(fs.existsSync(path.join(dir, "secret-names"))).toBe(false);
    expect(read("wrangler.jsonc")).toBe(source);
  }));

  it("isolates a fresh store, keeps the original configuration and removes temporary secrets", () => fixture(({ dir, run, read }) => {
    const result = run(["--new-store", "--name", "second"]);
    expect(result.status, result.stderr).toBe(0);
    expect(read("wrangler.jsonc")).toBe(source);
    expect(JSON.parse(read(".cartbase/deploy.json"))).toEqual(state);
    const second = JSON.parse(read("wrangler.cartbase-second.jsonc"));
    expect(second.name).toBe("second");
    expect(second.d1_databases).toEqual([{ binding: "DB", database_id: "second-id", database_name: "second", migrations_dir: "migrations" }]);
    expect(second.r2_buckets).toBeUndefined();
    expect(second.routes).toBeUndefined();
    expect(JSON.parse(read("secret-names"))).toEqual(["APP_MASTER_KEY", "SETUP_TOKEN"]);
    expect(fs.readdirSync(path.join(dir, ".cartbase")).sort()).toEqual(["deploy-second.json", "deploy.json"]);
  }));
});
