import * as fs from "node:fs";
import * as path from "node:path";

import { ProjectError } from "../errors.ts";
import { parseJsonc } from "./jsonc.ts";
import type { WorkersPoolOptions } from "./vitestConfig.ts";

export interface WorkerConfig {
  /** The absolute path of the Worker's entry file. */
  readonly main: string | null;
  readonly isolatedStorage: boolean;
  readonly vars: Readonly<Record<string, unknown>>;
  readonly d1Bindings: readonly string[];
  readonly r2Bindings: readonly string[];
}

type Wrangler = Readonly<Record<string, unknown>>;

/** A named environment does not get these from the top level of the file. */
const PER_ENVIRONMENT = ["vars", "d1_databases", "r2_buckets"];
const UNSUPPORTED_BINDINGS = [
  "analytics_engine_datasets",
  "browser",
  "containers",
  "dispatch_namespaces",
  "durable_objects",
  "hyperdrive",
  "images",
  "kv_namespaces",
  "pipelines",
  "queues",
  "secrets_store_secrets",
  "send_email",
  "services",
  "vectorize",
  "workflows",
];
const POOL_OPTIONS = ["main", "isolatedStorage", "wrangler", "miniflare", "singleWorker"];
const MINIFLARE_OPTIONS = [
  "bindings",
  "compatibilityDate",
  "compatibilityFlags",
  "d1Databases",
  "r2Buckets",
];

export function readWorkerConfig(root: string, pool: WorkersPoolOptions): WorkerConfig {
  const miniflare = pool.miniflare ?? {};
  rejectUnknown("poolOptions.workers", pool, POOL_OPTIONS);
  rejectUnknown("poolOptions.workers.miniflare", miniflare, MINIFLARE_OPTIONS);
  const wrangler = pool.wrangler?.configPath
    ? readWrangler(path.resolve(root, pool.wrangler.configPath), pool.wrangler.environment)
    : {};

  const unsupported = UNSUPPORTED_BINDINGS.filter((key) => !isEmpty(wrangler[key]));
  if (unsupported.length > 0) {
    throw new ProjectError(`ffci cannot simulate these bindings: ${unsupported.join(", ")}`);
  }
  const main = pool.main ?? wrangler["main"];
  return {
    main: typeof main === "string" ? path.resolve(root, main) : null,
    isolatedStorage: pool.isolatedStorage !== false,
    vars: { ...asRecord(wrangler["vars"]), ...asRecord(miniflare["bindings"]) },
    d1Bindings: [...bindingsOf(wrangler["d1_databases"]), ...namesOf(miniflare["d1Databases"])],
    r2Bindings: [...bindingsOf(wrangler["r2_buckets"]), ...namesOf(miniflare["r2Buckets"])],
  };
}

function readWrangler(file: string, environment: string | undefined): Wrangler {
  if (!/\.jsonc?$/.test(file)) throw new ProjectError(`ffci reads only JSON, not ${file}`);
  const wrangler = asRecord(parseJsonc(fs.readFileSync(file, "utf8")));
  if (environment === undefined) return wrangler;
  const selected = asRecord(wrangler["env"])[environment];
  if (!selected) throw new ProjectError(`${file} has no environment "${environment}"`);
  const inherited = Object.entries(wrangler).filter(
    ([key]) => ![...PER_ENVIRONMENT, ...UNSUPPORTED_BINDINGS].includes(key),
  );
  return { ...Object.fromEntries(inherited), ...asRecord(selected) };
}

function rejectUnknown(where: string, options: object, known: readonly string[]): void {
  const unknown = Object.keys(options).filter((key) => !known.includes(key));
  if (unknown.length > 0) throw new ProjectError(`ffci lacks ${where}: ${unknown.join(", ")}`);
}

const asRecord = (value: unknown): Readonly<Record<string, unknown>> => Object(value ?? {});

const isEmpty = (value: unknown) => Object.keys(asRecord(value)).length === 0;

const bindingsOf = (list: unknown) =>
  Array.isArray(list) ? list.map((entry: { readonly binding: string }) => entry.binding) : [];

/** Miniflare takes a list of binding names, or an object from binding name to id. */
const namesOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(String) : Object.keys(asRecord(value));
