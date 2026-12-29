import * as NodeInspector from "node:inspector";

/** Which functions of one script ran, from V8 itself. The code is not changed for this. */
export class FunctionCoverage {
  readonly #session = new NodeInspector.Session();
  readonly #script: string;
  readonly #offset: number;

  /** The offset is the length of the text before the bundle in the script. */
  constructor(script: string, offset: number) {
    this.#script = script;
    this.#offset = offset;
    this.#session.connect();
    this.#session.post("Profiler.enable");
    this.#session.post("Profiler.startPreciseCoverage", { callCount: true, detailed: false });
  }

  /** The start and the end of each function that ran since the last call, as one flat list. */
  take(): number[] {
    let scripts: readonly NodeInspector.Profiler.ScriptCoverage[] = [];
    // The callback runs before post returns, because the session is in this thread.
    this.#session.post("Profiler.takePreciseCoverage", (error, coverage) => {
      if (error) throw error;
      scripts = coverage.result;
    });
    const ranges: number[] = [];
    for (const { url, functions } of scripts) {
      if (url !== this.#script) continue;
      for (const { ranges: found } of functions) {
        const [range] = found;
        if (!range || range.count === 0 || range.startOffset < this.#offset) continue;
        ranges.push(range.startOffset - this.#offset, range.endOffset - this.#offset);
      }
    }
    return ranges;
  }
}
