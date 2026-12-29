import * as NodePath from "node:path";

import type { CoverageCollector } from "./collector.ts";
import type { CoverageSummary, Metric } from "./libraries.ts";

/** Writes the reports that the config asks for. */
export async function writeReports(
  root: string,
  { map, options, libraries }: CoverageCollector,
): Promise<void> {
  const context = libraries.createContext({
    dir: options.reportsDirectory,
    coverageMap: map,
    watermarks: options.watermarks,
  });
  for (const [name, own] of options.reporters) {
    const settings = { skipFull: options.skipFull, projectRoot: root, ...own };
    (await libraries.createReport(name, settings)).execute(context);
  }
}

/** One line for each limit of the config that the coverage does not reach. */
export function findMissedLimits(root: string, { map, options }: CoverageCollector): string[] {
  const groups: (readonly [place: string, summary: CoverageSummary])[] = options.isPerFile
    ? map
        .files()
        .sort()
        .map((file) => [
          ` in ${NodePath.relative(root, file)}`,
          map.fileCoverageFor(file).toSummary(),
        ])
    : [["", map.getCoverageSummary()]];
  return groups.flatMap(([place, { data }]) =>
    Object.entries(options.limits).flatMap(([name, limit]) => {
      const { pct, total, covered } = data[name as Metric];
      // As in vitest, a limit below zero is the number of places that may stay without a test.
      if (limit >= 0) return pct < limit ? [`${name}${place}: ${pct}% is less than ${limit}%`] : [];
      const open = total - covered;
      return open > -limit ? [`${name}${place}: ${open} not covered, more than ${-limit}`] : [];
    }),
  );
}
