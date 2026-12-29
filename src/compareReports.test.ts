import assert from "node:assert/strict";
import { test } from "node:test";

import { compareReports } from "./compareReports.ts";
import type { TestStatus } from "./results.ts";

const fastReport = (tests: Record<string, TestStatus[]>) => ({
  files: [
    {
      file: "test/a.spec.ts",
      error: null,
      durationMs: 0,
      console: [],
      tests: Object.entries(tests).flatMap(([name, statuses]) =>
        statuses.map((status) => ({ name, status, durationMs: 0, detail: null })),
      ),
    },
  ],
});

const vitestReport = (tests: Record<string, string[]>) => ({
  testResults: [
    {
      name: "/some/copy/test/a.spec.ts",
      assertionResults: Object.entries(tests).flatMap(([fullName, statuses]) =>
        statuses.map((status) => ({ fullName, status })),
      ),
    },
  ],
});

test("the same results agree, also for tests that share a name", () => {
  const fast = fastReport({ same: ["passed", "failed"], off: ["skipped"] });
  const vitest = vitestReport({ same: ["failed", "passed"], off: ["pending"] });
  assert.deepEqual(compareReports(fast, [vitest]), { agreed: 3, differences: [] });
});

test("a different status and a missing test on either side are differences", () => {
  const fast = fastReport({ changed: ["passed"], extra: ["passed"] });
  const vitest = vitestReport({ changed: ["failed"], lost: ["passed"] });
  const { agreed, differences } = compareReports(fast, [vitest]);
  assert.equal(agreed, 0);
  assert.deepEqual(differences, [
    { test: "test/a.spec.ts > changed", fast: "passed", vitest: "failed" },
    { test: "test/a.spec.ts > extra", fast: "passed", vitest: "absent" },
    { test: "test/a.spec.ts > lost", fast: "absent", vitest: "passed" },
  ]);
});
