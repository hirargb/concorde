import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { D1Database } from "./database.ts";
import type { History, Outcome } from "./history.ts";

const STATEMENTS_PER_IMAGE = 100;

export interface PreparedState {
  readonly id: number;
  /** The depths of the steps that have an image file. */
  readonly imageDepths: readonly number[];
}

interface RecordedStatement {
  readonly sql: string;
  readonly outcome: Outcome;
}

const recordFile = (directory: string, id: number) => NodePath.join(directory, `${id}.json`);
const imageFile = (directory: string, id: number, depth: number) =>
  NodePath.join(directory, `${id}-${depth}.sqlite`);

/** Applies the statements once and writes the recorded state for the other processes of this run. */
export async function prepareState(
  history: History,
  directory: string,
  id: number,
  statements: readonly string[],
): Promise<PreparedState> {
  using database = new D1Database({ history });
  for (const [index, sql] of statements.entries()) {
    // A migration may fail by design. The record keeps the failure.
    await database
      .prepare(sql)
      .run()
      .catch(() => undefined);
    const isLast = index === statements.length - 1;
    if (isLast || (index + 1) % STATEMENTS_PER_IMAGE === 0) database.snapshot();
  }

  const recorded: RecordedStatement[] = [];
  const imageDepths: number[] = [];
  let step = history.start;
  for (const sql of statements) {
    const next = step.children.get(sql);
    if (!next) throw new Error(`statement was not recorded: ${sql.slice(0, 80)}`);
    step = next;
    recorded.push({ sql, outcome: step.outcome });
    if (step.image) {
      NodeFS.writeFileSync(imageFile(directory, id, step.depth), step.image);
      imageDepths.push(step.depth);
    }
  }
  NodeFS.writeFileSync(recordFile(directory, id), JSON.stringify(recorded));
  return { id, imageDepths };
}

/** Adds a state that another process prepared. An image is read when a database first needs it. */
export function adoptState(history: History, directory: string, state: PreparedState): void {
  const recorded: RecordedStatement[] = JSON.parse(
    NodeFS.readFileSync(recordFile(directory, state.id), "utf8"),
  );
  const depthsWithImage = new Set(state.imageDepths);
  let step = history.start;
  for (const { sql, outcome } of recorded) {
    step = step.children.get(sql) ?? step.append(sql, outcome);
    const { depth } = step;
    if (!step.hasImage && depthsWithImage.has(depth)) {
      step.setImage(() => NodeFS.readFileSync(imageFile(directory, state.id, depth)));
    }
  }
}
