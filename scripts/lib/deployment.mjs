import { stripVTControlCharacters } from "node:util";
import { setTopLevel, stripJsonComments } from "./jsonc-edit.mjs";

function jsonList(result, label) {
  if (result.status !== 0) throw new Error(`Could not read ${label}. Check the account and Wrangler permissions.`);
  let rows;
  try {
    rows = JSON.parse(result.stdout);
  } catch {
    throw new Error(`Invalid JSON while reading ${label}.`);
  }
  if (!Array.isArray(rows)) throw new Error(`Unexpected response while reading ${label}.`);
  return rows;
}

export function workerSecrets(run, name) {
  const result = run(["secret", "list", "--name", name, "--format", "json"]);
  // Wrangler 4 maps the provider's Worker-not-found error to this diagnostic.
  // No other failure (including a generic 404) is proof of a fresh install.
  const diagnostic = stripVTControlCharacters(result.stderr ?? "").replace(/\s+/g, " ");
  if (result.status === 1 && diagnostic.includes(`Worker "${name}" not found.`) &&
      diagnostic.includes("If this is a new Worker, run `wrangler deploy` first to create it.")) {
    return null;
  }
  const rows = jsonList(result, "Worker secrets");
  if (rows.some((row) => typeof row?.name !== "string" || !row.name.trim())) {
    throw new Error("Invalid Worker secret list.");
  }
  return new Set(rows.map((row) => row.name));
}

export function listDatabases(run) {
  const rows = jsonList(run(["d1", "list", "--json"]), "D1 databases");
  return rows.map((row) => {
    const id = row?.uuid || row?.id;
    if (typeof row?.name !== "string" || !row.name || typeof id !== "string" || !id) {
      throw new Error("Invalid D1 database list.");
    }
    return { name: row.name, id };
  });
}

function query(run, sql) {
  const results = jsonList(run(["d1", "execute", "DB", "--remote", "--json", "--command", sql]), "D1 installation state");
  if (results.length !== 1 || results[0]?.success !== true || !Array.isArray(results[0].results)) {
    throw new Error("Could not verify the D1 installation state.");
  }
  return results[0].results;
}

function installation(run) {
  const tables = query(run, "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'");
  if (!tables.length) return "empty";
  if (!["installation_state", "admins"].every((name) => tables.some((row) => row?.name === name))) {
    throw new Error("The DB binding points to a non-empty database without the CartBase installation tables.");
  }
  const rows = query(run, "SELECT EXISTS(SELECT 1 FROM installation_state WHERE id = 1 AND installed_at IS NOT NULL) AS installed, EXISTS(SELECT 1 FROM admins) AS has_admin");
  if (rows.length !== 1 || ![0, 1].includes(rows[0]?.installed) || rows[0].installed !== rows[0].has_admin) {
    throw new Error("Inconsistent CartBase installation state. Check this database before deploying.");
  }
  if (rows[0].installed) return "installed";
  // A failed first deploy may have created the schema without a Worker.
  // Permit recovery only if there are no orders or encrypted plugin settings.
  const data = query(run, "SELECT EXISTS(SELECT 1 FROM orders) OR EXISTS(SELECT 1 FROM plugin_settings WHERE encrypted = 1) AS has_data");
  if (data.length !== 1 || data[0]?.has_data !== 0) {
    throw new Error("Uninstalled database contains store data or cannot be verified. Check the installation before proceeding.");
  }
  return "uninstalled";
}

export function dbBinding(config) {
  const bindings = (config.d1_databases ?? []).filter((item) => item.binding === "DB");
  if (bindings.length > 1) throw new Error("Multiple D1 bindings named DB.");
  return bindings[0];
}

/** A named store starts with app code and defaults, never another shop's routes or storage. */
export function newStoreConfig(config, name) {
  const { $schema, main, compatibility_date, compatibility_flags, assets, triggers, observability, account_id } = config;
  return JSON.stringify({
    $schema, name, main, compatibility_date, compatibility_flags, workers_dev: true,
    assets, triggers, observability, account_id,
    vars: { APP_ENV: "production", STORE_NAME: "CartBase", STORE_CURRENCY: "USD", STORE_TIMEZONE: "UTC" },
  }, null, 2) + "\n";
}

export function bindDatabase(source, database) {
  const config = JSON.parse(stripJsonComments(source));
  const current = dbBinding(config);
  const binding = {
    migrations_dir: "migrations", ...current, binding: "DB",
    database_name: database.name, database_id: database.id,
  };
  // Most redeploys should not touch the file at all, including inline comments.
  if (current?.database_id === database.id && current.database_name === database.name && current.migrations_dir) {
    return source;
  }
  const bindings = current
    ? config.d1_databases.map((item) => item === current ? binding : item)
    : [...(config.d1_databases ?? []), binding];
  const updated = setTopLevel(source, "d1_databases", bindings);
  const parsed = JSON.parse(stripJsonComments(updated));
  if (JSON.stringify(parsed) !== JSON.stringify({ ...config, d1_databases: bindings })) {
    throw new Error("Could not update the DB binding safely.");
  }
  return updated;
}

// All remote reads are completed before creating resources, building, writing
// configuration, applying migrations or publishing a Worker.
export function planDeployment(run, config, state, newStore, refreshSetup = false) {
  const name = config.name;
  const binding = dbBinding(config);
  if (state && (state.workerName !== name || !state.d1Id || state.d1Id !== binding?.database_id)) {
    throw new Error("Saved deployment and Worker/DB binding disagree. Restore the matching configuration first.");
  }
  const secrets = workerSecrets(run, name);
  if (newStore && (state || secrets)) throw new Error("A new store requires an unused Worker name.");
  if (!secrets && state) throw new Error("The saved Worker is missing. Check the active account before deploying.");
  const databases = listDatabases(run);
  const bound = databases.find((entry) => entry.id === binding?.database_id);
  const sameName = databases.find((entry) => entry.name === name);
  if (!bound && (binding?.database_id || sameName || secrets || state)) {
    throw new Error("Cannot verify the DB binding. Check the account and database_id, or use --new-store --name <unused-name>.");
  }
  if (newStore && bound) throw new Error("A new store cannot reuse a database.");
  const status = bound ? installation(run) : "empty";
  const installed = status === "installed";
  const createMaster = !secrets?.has("APP_MASTER_KEY");
  if (createMaster && (installed || state || (secrets && (!process.env.WORKERS_CI || secrets.size > 0)))) {
    throw new Error("APP_MASTER_KEY is missing on an existing deployment. Restore the original secret before proceeding.");
  }
  if (refreshSetup && (installed || !secrets?.has("SETUP_TOKEN"))) {
    throw new Error("Only an uninstalled store with an existing setup token can refresh its link.");
  }
  return {
    workerName: name, database: bound ?? { name, id: null }, installed,
    createMaster, createSetup: !installed && (refreshSetup || !secrets?.has("SETUP_TOKEN")),
    secrets,
  };
}
