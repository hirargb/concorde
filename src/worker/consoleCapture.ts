const METHODS = ["log", "info", "warn", "error", "debug"] as const;
const MAX_LINES = 2_000;
const MAX_LINE_LENGTH = 500;

function format(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack ?? String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Keeps console lines in memory until dispose, because they matter only when a test fails. */
export class ConsoleCapture implements Disposable {
  readonly lines: string[] = [];
  readonly #originals = METHODS.map((method) => [method, console[method]] as const);

  constructor() {
    const keep = (...values: unknown[]) => {
      if (this.lines.length >= MAX_LINES) return;
      this.lines.push(values.map(format).join(" ").slice(0, MAX_LINE_LENGTH));
    };
    for (const method of METHODS) console[method] = keep;
  }

  [Symbol.dispose](): void {
    for (const [method, original] of this.#originals) console[method] = original;
  }
}
