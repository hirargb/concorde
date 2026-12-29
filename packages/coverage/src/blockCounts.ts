import * as NodeInspector from "node:inspector";

export interface BlockCoverage {
  readonly functions: readonly NodeInspector.Profiler.FunctionCoverage[];
  /** The length of the text before the bundle in the script. */
  readonly offset: number;
}

/** How often each block of one script ran, from V8 itself. The code is not changed for this. */
export class BlockCounts {
  readonly #session = new NodeInspector.Session();
  readonly #script: string;
  readonly #offset: number;

  /** Must exist before the script compiles, because V8 counts only from then on. */
  constructor(script: string, offset: number) {
    this.#script = script;
    this.#offset = offset;
    this.#session.connect();
    this.#session.post("Profiler.enable");
    this.#session.post("Profiler.startPreciseCoverage", { callCount: true, detailed: true });
  }

  take(): BlockCoverage {
    let scripts: readonly NodeInspector.Profiler.ScriptCoverage[] = [];
    // The callback runs before post returns, because the session is in this thread.
    this.#session.post("Profiler.takePreciseCoverage", (error, coverage) => {
      if (error) throw error;
      scripts = coverage.result;
    });
    const own = scripts.filter(({ url }) => url === this.#script);
    return { functions: own.flatMap(({ functions }) => functions), offset: this.#offset };
  }
}
