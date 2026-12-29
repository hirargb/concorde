import type { Execution } from "./connection.ts";
import type { Row } from "./sql.ts";

export type Outcome =
  | { readonly ok: true; readonly execution: Execution<Row> }
  | { readonly ok: false; readonly message: string };

export interface UsedPath {
  readonly statements: readonly string[];
  readonly uses: number;
}

/** The state of a database after one more parameterless statement. */
export class Step {
  readonly parent: Step | null;
  readonly sql: string;
  readonly outcome: Outcome;
  readonly depth: number;
  readonly children = new Map<string, Step>();
  /** How many databases continued from here with work of their own. */
  uses = 0;
  #image: Uint8Array | (() => Uint8Array) | null = null;

  constructor(parent: Step | null, sql: string, outcome: Outcome) {
    this.parent = parent;
    this.sql = sql;
    this.outcome = outcome;
    this.depth = parent ? parent.depth + 1 : 0;
  }

  append(sql: string, outcome: Outcome): Step {
    const step = new Step(this, sql, outcome);
    this.children.set(sql, step);
    return step;
  }

  get hasImage(): boolean {
    return this.#image !== null;
  }

  /** The serialized database, read from its source on first use. */
  get image(): Uint8Array | null {
    if (typeof this.#image === "function") this.#image = this.#image();
    return this.#image;
  }

  setImage(image: Uint8Array | (() => Uint8Array)): void {
    this.#image = image;
  }

  get statements(): string[] {
    const statements: string[] = [];
    for (let step: Step = this; step.parent; step = step.parent) statements.unshift(step.sql);
    return statements;
  }
}

/**
 * Most test files apply the same migrations. The first database records each statement and its
 * result; the next database that sends the same statements follows the record, and then loads the
 * image at its end. A statement that is not in the record continues on a real database, so the
 * state is always what the statements produce.
 */
export class History {
  readonly start = new Step(null, "", {
    ok: true,
    execution: { rows: [], changes: 0, lastRowId: 0 },
  });

  usedPaths(): UsedPath[] {
    const used: UsedPath[] = [];
    const visit = (step: Step) => {
      if (step.uses > 0) used.push({ statements: step.statements, uses: step.uses });
      step.children.forEach(visit);
    };
    visit(this.start);
    return used;
  }
}
