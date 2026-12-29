import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ProjectError } from "#shared/errors";
import type { DurableObjectClass } from "#workers-runtime/durableObjects/durableObjects";
import type { QueueConsumer } from "#workers-runtime/queue";

import { parseJsonc } from "./jsonc.ts";
import type { WorkersPoolOptions } from "./vitestConfig.ts";

export interface WorkerConfig {
  /** The absolute path of the Worker's entry file. */
  readonly main: string | null;
  readonly isolatedStorage: boolean;
  readonly vars: Readonly<Record<string, unknown>>;
  readonly d1Bindings: readonly string[];
  readonly r2Bindings: readonly string[];
  readonly kvBindings: readonly string[];
  readonly queueProducers: readonly QueueProducer[];
  readonly queueConsumers: Readonly<Record<string, QueueConsumer>>;
  /** Without this, a queue message keeps types that JSON does not have, such as Date. */
  readonly hasJsonQueues: boolean;
  readonly durableObjects: readonly DurableObjectBinding[];
}

interface QueueProducer {
  readonly binding: string;
  readonly queue: string;
  /** In seconds. */
  readonly delay: number;
}

interface DurableObjectBinding extends DurableObjectClass {
  readonly binding: string;
}

type Wrangler = Readonly<Record<string, unknown>>;

/** A named environment does not get these from the top level of the file. */
const PER_ENVIRONMENT = [
  "vars",
  "d1_databases",
  "r2_buckets",
  "kv_namespaces",
  "queues",
  "durable_objects",
];
const UNSUPPORTED_BINDINGS = [
  "analytics_engine_datasets",
  "browser",
  "containers",
  "dispatch_namespaces",
  "hyperdrive",
  "images",
  "pipelines",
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
  "kvNamespaces",
  "queueProducers",
  "queueConsumers",
  "durableObjects",
];
/** From this date on, or with this flag, queue messages are JSON. */
const JSON_QUEUES = {
  date: "2024-03-18",
  on: "queues_json_messages",
  off: "no_queues_json_messages",
};

export function readWorkerConfig(root: string, pool: WorkersPoolOptions): WorkerConfig {
  const miniflare = pool.miniflare ?? {};
  rejectUnknown("poolOptions.workers", pool, POOL_OPTIONS);
  rejectUnknown("poolOptions.workers.miniflare", miniflare, MINIFLARE_OPTIONS);
  const wrangler = pool.wrangler?.configPath
    ? readWrangler(NodePath.resolve(root, pool.wrangler.configPath), pool.wrangler.environment)
    : {};

  const unsupported = UNSUPPORTED_BINDINGS.filter((key) => !isEmpty(wrangler[key]));
  if (unsupported.length > 0) {
    throw new ProjectError(`ffci cannot simulate these bindings: ${unsupported.join(", ")}`);
  }
  const main = pool.main ?? wrangler["main"];
  return {
    main: typeof main === "string" ? NodePath.resolve(root, main) : null,
    isolatedStorage: pool.isolatedStorage !== false,
    vars: { ...asRecord(wrangler["vars"]), ...asRecord(miniflare["bindings"]) },
    d1Bindings: [...bindingsOf(wrangler["d1_databases"]), ...namesOf(miniflare["d1Databases"])],
    r2Bindings: [...bindingsOf(wrangler["r2_buckets"]), ...namesOf(miniflare["r2Buckets"])],
    kvBindings: [...bindingsOf(wrangler["kv_namespaces"]), ...namesOf(miniflare["kvNamespaces"])],
    queueProducers: readQueueProducers(wrangler, miniflare),
    queueConsumers: readQueueConsumers(wrangler, miniflare),
    hasJsonQueues: hasJsonQueues(wrangler, miniflare),
    durableObjects: readDurableObjects(wrangler, miniflare),
  };
}

function readQueueProducers(wrangler: Wrangler, miniflare: Wrangler): QueueProducer[] {
  const own = listOf(asRecord(wrangler["queues"])["producers"]).map((producer) => ({
    binding: String(producer["binding"]),
    queue: String(producer["queue"]),
    delay: Number(producer["delivery_delay"] ?? 0),
  }));
  // Miniflare takes a list of queue names, or an object from binding name to queue.
  const option = miniflare["queueProducers"];
  const more = Array.isArray(option)
    ? option.map((name) => ({ binding: String(name), queue: String(name), delay: 0 }))
    : Object.entries(asRecord(option)).map(([binding, value]) => {
        const { queueName, deliveryDelay } = asRecord(
          typeof value === "string" ? { queueName: value } : value,
        );
        return { binding, queue: String(queueName), delay: Number(deliveryDelay ?? 0) };
      });
  return [...own, ...more];
}

function readQueueConsumers(
  wrangler: Wrangler,
  miniflare: Wrangler,
): Readonly<Record<string, QueueConsumer>> {
  const own = listOf(asRecord(wrangler["queues"])["consumers"])
    .filter(({ type }) => type !== "http_pull")
    .map((consumer): [string, QueueConsumer] => [
      String(consumer["queue"]),
      withoutUndefined({
        maxBatchSize: consumer["max_batch_size"],
        maxBatchTimeout: consumer["max_batch_timeout"],
        maxRetries: consumer["max_retries"],
        deadLetterQueue: consumer["dead_letter_queue"],
        retryDelay: consumer["retry_delay"],
      }),
    ]);
  const option = miniflare["queueConsumers"];
  const more = Array.isArray(option)
    ? option.map((name): [string, QueueConsumer] => [String(name), {}])
    : Object.entries(asRecord(option)).map(([name, value]): [string, QueueConsumer] => [
        name,
        withoutUndefined(asRecord(value)),
      ]);
  return Object.fromEntries([...own, ...more]);
}

function hasJsonQueues(wrangler: Wrangler, miniflare: Wrangler): boolean {
  const flags = [wrangler["compatibility_flags"], miniflare["compatibilityFlags"]].flat();
  if (flags.includes(JSON_QUEUES.on)) return true;
  if (flags.includes(JSON_QUEUES.off)) return false;
  const date = miniflare["compatibilityDate"] ?? wrangler["compatibility_date"] ?? "";
  return String(date) >= JSON_QUEUES.date;
}

function readDurableObjects(wrangler: Wrangler, miniflare: Wrangler): DurableObjectBinding[] {
  const withSql = classesWithSql(wrangler["migrations"]);
  const bindings = listOf(asRecord(wrangler["durable_objects"])["bindings"]);
  const own = bindings.map((entry) => {
    const [binding, className] = [String(entry["name"]), String(entry["class_name"])];
    if (entry["script_name"] !== undefined) {
      throw new ProjectError(`ffci cannot simulate ${binding}: its class is in another Worker`);
    }
    return { binding, className, hasSql: withSql.has(className) };
  });
  const more = Object.entries(asRecord(miniflare["durableObjects"])).map(([binding, value]) => {
    const options = asRecord(typeof value === "string" ? { className: value } : value);
    if (options["scriptName"] !== undefined) {
      throw new ProjectError(`ffci cannot simulate ${binding}: its class is in another Worker`);
    }
    const className = String(options["className"]);
    return { binding, className, hasSql: options["useSQLite"] === true || withSql.has(className) };
  });
  return [...own, ...more];
}

function classesWithSql(migrations: unknown): Set<string> {
  const classes = new Set<string>();
  for (const migration of listOf(migrations)) {
    for (const name of [migration["new_sqlite_classes"] ?? []].flat()) classes.add(String(name));
    for (const { from, to } of listOf(migration["renamed_classes"])) {
      if (classes.delete(String(from))) classes.add(String(to));
    }
  }
  return classes;
}

function readWrangler(file: string, environment: string | undefined): Wrangler {
  if (!/\.jsonc?$/.test(file)) throw new ProjectError(`ffci reads only JSON, not ${file}`);
  const wrangler = asRecord(parseJsonc(NodeFS.readFileSync(file, "utf8")));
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

const listOf = (value: unknown): Readonly<Record<string, unknown>>[] =>
  Array.isArray(value) ? value.map(asRecord) : [];

/** An option without a value must not hide a default. */
const withoutUndefined = (options: object): QueueConsumer =>
  Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));

const isEmpty = (value: unknown) => Object.keys(asRecord(value)).length === 0;

const bindingsOf = (list: unknown) =>
  Array.isArray(list) ? list.map((entry: { readonly binding: string }) => entry.binding) : [];

/** Miniflare takes a list of binding names, or an object from binding name to id. */
const namesOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(String) : Object.keys(asRecord(value));
