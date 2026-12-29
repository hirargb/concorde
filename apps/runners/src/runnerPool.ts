import * as NodeCrypto from "node:crypto";
import * as NodeTimersPromises from "node:timers/promises";

import type { GitHub } from "./github.ts";
import { readFinishedJob } from "./jobLog.ts";
import type { Machine, Records } from "./records.ts";
import { RequestError } from "./request.ts";
import type { RunnerRelease } from "./runnerRelease.ts";
import type { SandboxHost } from "./sandboxHost.ts";
import { FILES, installScript, startScript, waitScript } from "./scripts.ts";
import type { RepositorySettings } from "./settings.ts";

const INSTALL_SECONDS = 300;
const START_SECONDS = 30;
const WAIT_SECONDS = 90;
/** About 10 minutes. A restart of the sandbox host must not cost a job. */
const MAX_SILENCE = 120;

export interface RunnerPoolOptions {
  readonly host: SandboxHost;
  readonly github: GitHub;
  readonly records: Records;
  readonly release: RunnerRelease;
  readonly labels: readonly string[];
  readonly log: (line: string) => void;
  /** Ends `run`. The machines stay, so that no job is lost. */
  readonly signal: AbortSignal;
  /** The pause after a failure. It doubles with each failure in a row. */
  readonly retryMs?: number;
  readonly maxRetryMs?: number;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Keeps machines ready. Each one takes one job and is then deleted. */
export class RunnerPool {
  readonly #options: RunnerPoolOptions;
  readonly #undeleted = new Set<Machine>();

  constructor(options: RunnerPoolOptions) {
    this.#options = options;
  }

  /** Machines of an earlier process continue with the job that they have. */
  async run(repositories: readonly RepositorySettings[]): Promise<void> {
    const earlier = [...this.#options.records.machines];
    const places: Promise<void>[] = [];
    for (const { repository, machines } of repositories) {
      for (let place = 0; place < machines; place += 1) {
        const index = earlier.findIndex((m) => m.repository === repository && m.folder !== null);
        const [machine] = index < 0 ? [] : earlier.splice(index, 1);
        places.push(this.#keepPlace(repository, machine));
      }
    }
    await Promise.all([...places, ...earlier.map((machine) => this.#retire(machine))]);
  }

  /** Deletes every machine, also one that has a job now. False when some could not be deleted. */
  async removeAll(): Promise<boolean> {
    await Promise.all(this.#options.records.machines.map((machine) => this.#retire(machine)));
    return this.#undeleted.size === 0;
  }

  async #keepPlace(repository: string, earlier: Machine | undefined): Promise<void> {
    const { log, signal, retryMs = 5_000, maxRetryMs = 300_000 } = this.#options;
    let machine = earlier;
    let failures = 0;
    while (!signal.aborted) {
      try {
        machine ??= await this.#prepare(repository);
        const finished = await this.#serve(machine);
        if (!finished) return;
        failures = 0;
      } catch (error) {
        const pause = Math.min(retryMs * 2 ** failures, maxRetryMs);
        failures += 1;
        log(`${repository}: ${messageOf(error)}. The next try is in ${Math.ceil(pause / 1_000)} s`);
        await this.#pause(pause);
      }
      machine = undefined;
    }
  }

  async #prepare(repository: string): Promise<Machine> {
    const { host, github, records, release, labels, log } = this.#options;
    const undeleted = [...this.#undeleted];
    this.#undeleted.clear();
    await Promise.all(undeleted.map((machine) => this.#retire(machine)));
    const key = NodeCrypto.randomBytes(8).toString("hex");
    const name = `concorde-${key}`;
    let machine: Machine = { id: `sbx_${key}`, name, repository, runnerId: null, folder: null };
    // The record comes first: a crash after it can leave no machine that nobody knows.
    records.save(machine);
    const started = performance.now();
    try {
      await host.create(machine.id);
      const folder = await this.#command(machine, installScript(release), INSTALL_SECONDS);
      const { runnerId, jitConfig } = await github.register(repository, name, labels);
      machine = { ...machine, runnerId };
      records.save(machine);
      await host.write(machine.id, `${folder}/${FILES.secret}`, jitConfig);
      await this.#command(machine, startScript(folder), START_SECONDS);
      machine = { ...machine, folder };
      records.save(machine);
    } catch (error) {
      await this.#retire(machine);
      throw error;
    }
    const seconds = ((performance.now() - started) / 1_000).toFixed(1);
    log(`${repository}: ${name} waits for a job (ready in ${seconds} s)`);
    return machine;
  }

  /** Waits for the end of the job and deletes the machine. False when the signal came first. */
  async #serve(machine: Machine): Promise<boolean> {
    const { host, records, log } = this.#options;
    const { id, name, repository, folder } = machine;
    if (folder === null) throw new Error(`${name} has no runner`);
    const state = await this.#waitForEnd(machine, folder);
    if (state === "running") return false;
    try {
      if (state === "gone") throw new Error(`${name} does not answer or does not exist`);
      const text = await host.read(id, `${folder}/${FILES.log}`);
      records.saveLog(machine, text);
      const job = readFinishedJob(text);
      if (!job) throw new Error(`${name} ended without a job (${state}), see its log`);
      records.addJob({ at: new Date().toISOString(), repository, machine: name, ...job });
      log(`${repository}: ${job.job} ended with ${job.result} on ${name}`);
    } finally {
      await this.#retire(machine);
    }
    return true;
  }

  async #waitForEnd(machine: Machine, folder: string): Promise<string> {
    const { signal, retryMs = 5_000 } = this.#options;
    let silence = 0;
    while (!signal.aborted) {
      try {
        const state = await this.#command(machine, waitScript(folder), WAIT_SECONDS);
        if (state !== "running") return state;
        silence = 0;
      } catch (error) {
        silence += 1;
        const isGone = error instanceof RequestError && error.status === 404;
        if (isGone || silence === MAX_SILENCE) return "gone";
        await this.#pause(retryMs);
      }
    }
    return "running";
  }

  async #command({ id, name }: Machine, script: string, seconds: number): Promise<string> {
    const { exitCode, stdout, stderr } = await this.#options.host.run(id, script, seconds);
    if (exitCode === 0) return stdout.trim();
    const reason = stderr.trim().slice(-300) || `exit code ${exitCode}`;
    throw new Error(`a command in ${name} failed: ${reason}`);
  }

  /** A failure keeps the record. The next machine or the next start tries it again. */
  async #retire(machine: Machine): Promise<void> {
    const { host, github, records, log } = this.#options;
    const { id, name, repository, runnerId } = machine;
    try {
      await host.delete(id);
      if (runnerId !== null) await github.remove(repository, runnerId);
      records.forget(machine);
    } catch (error) {
      this.#undeleted.add(machine);
      log(`${repository}: cannot delete ${name}: ${messageOf(error)}`);
    }
  }

  async #pause(ms: number): Promise<void> {
    try {
      await NodeTimersPromises.setTimeout(ms, undefined, { signal: this.#options.signal });
    } catch {
      // The signal ended the pause.
    }
  }
}
