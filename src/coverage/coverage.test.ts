import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";

import { createVitestProject, needsCoverage, needsLibraries } from "../../testkit/project.ts";
import { runTests } from "../runTests.ts";

const SOURCES = {
  "src/math.ts": `export const add = (a: number, b: number) => a + b;

export function sign(value: number): string {
  if (value > 0) return "plus";
  if (value < 0) {
    return "minus";
  }
  return "zero";
}

const limit = 10;
export const isLarge = (value: number) => value > limit || value < -limit;
`,
  "src/shape.ts": `import { add } from "./math.ts";

export class Shape {
  sides: number;
  constructor(sides: number) {
    this.sides = sides;
  }
  grow(): number {
    return add(this.sides, 1);
  }
  neverCalled(): string {
    return "never";
  }
}
export default function unused() {
  return new Shape(3);
}
`,
  "src/mocked.ts": `import { add } from "./math.ts";
export const twice = (value: number) => add(value, value);
export const other = () => "other";
`,
  "src/untested.ts": `export function nobody(value: number) {
  return value ? 1 : 2;
}
`,
  "test/math.test.ts": `
    import { expect, it } from "vitest";
    import { isLarge, sign } from "../src/math.ts";
    it("knows the sign", () => expect(sign(2)).toBe("plus"));
    it("knows zero", () => expect(sign(0)).toBe("zero"));
    it("knows large", () => expect(isLarge(20)).toBe(true));
  `,
  "test/shape.test.ts": `
    import { expect, it } from "vitest";
    import { Shape } from "../src/shape.ts";
    it("grows", () => expect(new Shape(3).grow()).toBe(4));
  `,
  // Only vitest runs this file, so its coverage must be added to the rest.
  "test/mocked.test.ts": `
    import { expect, it, vi } from "vitest";
    import { twice } from "../src/mocked.ts";
    vi.mock("../src/math.ts", () => ({ add: () => 7 }));
    it("uses the mock", () => expect(twice(1)).toBe(7));
  `,
};

const config = (thresholds = "{}") => `
  export default {
    test: {
      coverage: {
        provider: "v8", include: ["src/**"], reporter: ["json", ["lcovonly", { file: "all.lcov" }]],
        reportsDirectory: "reports", thresholds: ${thresholds},
      },
    },
  };
`;

interface FileCoverage {
  readonly statementMap: Readonly<Record<string, { readonly start: { readonly line: number } }>>;
  readonly s: Readonly<Record<string, number>>;
}

/** Each line that has a statement, and whether it ran. */
function readLines(root: string, directory: string): Record<string, string> {
  const report: Readonly<Record<string, FileCoverage>> = JSON.parse(
    fs.readFileSync(path.join(root, directory, "coverage-final.json"), "utf8"),
  );
  const lines = Object.entries(report).map(([file, { statementMap, s }]) => {
    const ran = new Map<number, boolean>();
    for (const [id, { start }] of Object.entries(statementMap)) {
      ran.set(start.line, ran.get(start.line) || Number(s[id]) > 0);
    }
    const sorted = [...ran].sort(([a], [b]) => a - b);
    const text = sorted.map(([line, isCovered]) => `${line}${isCovered ? "+" : "-"}`).join(" ");
    return [path.basename(file), text];
  });
  return Object.fromEntries(lines.sort());
}

const run = (root: string) => runTests({ root, workers: 2, coverage: true });

describe("coverage", { skip: needsLibraries.skip || needsCoverage.skip }, () => {
  test("each line has the same result as in vitest", async (t) => {
    const root = createVitestProject(t, { "vitest.config.ts": config(), ...SOURCES });
    const report = await run(root);
    assert.deepEqual([report.ok, report.counts.passed], [true, 5]);
    const command = ["node_modules/vitest/vitest.mjs", "run", "--coverage.enabled"];
    execFileSync(process.execPath, [...command, "--coverage.reportsDirectory=original"], {
      cwd: root,
      stdio: "ignore",
    });
    const ours = readLines(root, "reports");
    assert.deepEqual(ours, readLines(root, "original"));
    // The comparison would also pass with two empty reports.
    assert.equal(ours["math.ts"], "1+ 4+ 5+ 6- 8+ 11+ 12+");
    assert.equal(ours["untested.ts"], "2-");
    assert.match(fs.readFileSync(path.join(root, "reports/all.lcov"), "utf8"), /^SF:.*math\.ts$/m);
  });

  test("a limit that is not reached turns the run red", async (t) => {
    const limits = config("{ lines: 100, functions: 10, statements: -1 }");
    const root = createVitestProject(t, { "vitest.config.ts": limits, ...SOURCES });
    const report = await run(root);
    assert.equal(report.ok, false);
    assert.equal(report.counts.failed, 0);
    assert.match(report.missedLimits.join("\n"), /^lines: [\d.]+% is less than 100%$/m);
    assert.match(report.missedLimits.join("\n"), /^statements: \d+ not covered, more than 1$/m);
    assert.equal(report.missedLimits.length, 2);
  });

  test("what could give a wrong number is refused", async (t) => {
    const perPattern = config(`{ "src/math.ts": { lines: 100 } }`);
    const root = createVitestProject(t, { "vitest.config.ts": perPattern, ...SOURCES });
    await assert.rejects(run(root), /lacks what the config uses: thresholds\["src\/math.ts"\]/);
    const filtered = runTests({ root, coverage: true, filter: ["math"] });
    await assert.rejects(filtered, /needs a run of all files/);
  });
});
