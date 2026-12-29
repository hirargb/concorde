import * as NodeUtil from "node:util";

import type { ProjectConfig } from "#project/config";
import { ProjectError } from "#shared/errors";
import { importFromVitest } from "#shared/projectRequire";
import { realTime } from "#virtual-time/virtualClock";

import { rememberGlobals } from "./globals.ts";
import { type FileScope, NO_ISOLATION, type Platform } from "./platform.ts";

interface Environment {
  setup(
    global: typeof globalThis,
    options: object,
  ): Promise<{ teardown(global: typeof globalThis): unknown }>;
}

type Timer = NodeJS.Timeout | NodeJS.Immediate;

async function loadEnvironment(root: string, name: string): Promise<Environment> {
  const load = (id: string) => importFromVitest(root, id);
  const { builtinEnvironments } = await load("vitest/runtime")
    .then((module) => ("builtinEnvironments" in module ? module : load("vitest/environments")))
    .catch(() => load("vitest/environments"));
  const environment = builtinEnvironments[name];
  if (!environment) throw new ProjectError(`ffci lacks the environment "${name}"`);
  return environment;
}

/** Makes the first DOM, because jsdom takes long to load and is then ready for each test file. */
export async function warmEnvironment(root: string, name: string): Promise<void> {
  if (name === "node") return;
  const environment = await loadEnvironment(root, name);
  const { teardown } = await environment.setup(globalThis, {});
  await teardown(globalThis);
}

/** Node itself, with real time and the environments of vitest, such as jsdom. */
export class NodePlatform implements Platform {
  readonly #root: string;
  readonly #options: ProjectConfig["environmentOptions"];
  readonly #timers = new Set<Timer>();
  readonly #restoreGlobals: () => void;
  readonly #processEnv: NodeJS.ProcessEnv;

  constructor(root: string, { environmentOptions, env }: ProjectConfig) {
    this.#root = root;
    this.#options = environmentOptions;
    process.chdir(root);
    Object.assign(process.env, env);
    this.#processEnv = { ...process.env };
    this.#trackTimers();
    this.#restoreGlobals = rememberGlobals();
  }

  async open(name: string): Promise<FileScope> {
    const environment = name === "node" ? null : await loadEnvironment(this.#root, name);
    const active = await environment?.setup(globalThis, this.#options);
    return {
      isolation: NO_ISOLATION,
      modules: new Map(),
      close: async () => {
        // In vitest the process ends with the file, and its timers end with it.
        for (const timer of this.#timers) realTime.clearTimeout(timer as NodeJS.Timeout);
        this.#timers.clear();
        await active?.teardown(globalThis);
        this.#restoreGlobals();
        this.#restoreProcessEnv();
      },
    };
  }

  #restoreProcessEnv(): void {
    for (const name of Object.keys(process.env)) {
      if (!(name in this.#processEnv)) Reflect.deleteProperty(process.env, name);
    }
    Object.assign(process.env, this.#processEnv);
  }

  #trackTimers(): void {
    const track = <Create extends (...args: never[]) => Timer>(create: Create) => {
      const tracked = (...args: Parameters<Create>) => {
        const timer = create(...args);
        this.#timers.add(timer);
        return timer;
      };
      const promisified: unknown = Reflect.get(create, NodeUtil.promisify.custom);
      return promisified
        ? Object.assign(tracked, { [NodeUtil.promisify.custom]: promisified })
        : tracked;
    };
    Object.assign(globalThis, {
      setTimeout: track(realTime.setTimeout),
      setInterval: track(realTime.setInterval),
    });
  }
}
