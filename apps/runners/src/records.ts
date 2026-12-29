import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface Machine {
  /** The id at the sandbox host. */
  readonly id: string;
  readonly name: string;
  readonly repository: string;
  readonly runnerId: number | null;
  /** The folder of the runner in the machine. Null until the runner started. */
  readonly folder: string | null;
}

export interface JobEntry {
  readonly at: string;
  readonly repository: string;
  readonly machine: string;
  readonly job: string;
  readonly result: string;
}

/** What must outlive this process: the machines that exist, the finished jobs and their logs. */
export class Records {
  readonly #directory: string;
  readonly #machines = new Map<string, Machine>();

  constructor(directory: string) {
    this.#directory = directory;
    NodeFS.mkdirSync(NodePath.join(directory, "logs"), { recursive: true, mode: 0o700 });
    if (!NodeFS.existsSync(this.#machinesFile)) return;
    const machines: Machine[] = JSON.parse(NodeFS.readFileSync(this.#machinesFile, "utf8"));
    for (const machine of machines) this.#machines.set(machine.id, machine);
  }

  get machines(): readonly Machine[] {
    return [...this.#machines.values()];
  }

  save(machine: Machine): void {
    this.#machines.set(machine.id, machine);
    this.#write();
  }

  forget({ id }: Machine): void {
    this.#machines.delete(id);
    this.#write();
  }

  addJob(entry: JobEntry): void {
    NodeFS.appendFileSync(
      NodePath.join(this.#directory, "jobs.jsonl"),
      `${JSON.stringify(entry)}\n`,
    );
  }

  saveLog({ name }: Machine, text: string): void {
    NodeFS.writeFileSync(NodePath.join(this.#directory, "logs", `${name}.log`), text);
  }

  get #machinesFile(): string {
    return NodePath.join(this.#directory, "machines.json");
  }

  /** A crash in the middle must leave the old list, or machines would run forever. */
  #write(): void {
    const next = `${this.#machinesFile}.next`;
    NodeFS.writeFileSync(next, JSON.stringify(this.machines, null, 2));
    NodeFS.renameSync(next, this.#machinesFile);
  }
}
