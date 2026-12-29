import { ProjectError } from "#shared/errors";
import { labelOf } from "#shared/results";

import { mergeReports, type RunReport } from "./runTests.ts";

/** Joins the reports of all machines, and refuses a set that does not prove a complete run. */
export function mergeShards(reports: readonly RunReport[]): RunReport {
  const [first] = reports;
  if (!first) throw new ProjectError("there is no report to merge");
  const { allFiles } = first;
  const count = first.shard?.count;
  if (count === undefined) throw new ProjectError("the first report is not from --shard");
  const indexes = reports.map(({ shard }) => shard?.index);
  for (let index = 1; index <= count; index++) {
    const found = indexes.filter((other) => other === index).length;
    if (found !== 1) throw new ProjectError(`part ${index} of ${count} is there ${found} times`);
  }
  if (reports.length !== count || reports.some(({ shard }) => shard?.count !== count)) {
    throw new ProjectError("the reports are from different divisions");
  }
  const expected = JSON.stringify(allFiles);
  if (reports.some((report) => JSON.stringify(report.allFiles) !== expected)) {
    throw new ProjectError("the machines did not see the same test files");
  }
  const ran = reports.flatMap(({ files }) => files.map(labelOf)).sort();
  if (JSON.stringify(ran) !== JSON.stringify([...allFiles].sort())) {
    const missing = allFiles.filter((file) => !ran.includes(file));
    throw new ProjectError(`these files did not run exactly once: ${missing.join(", ")}`);
  }
  // A Map does not survive JSON, and the reasons are only for the machine that ran.
  return {
    ...mergeReports(reports.map((report) => ({ ...report, reasons: new Map() }))),
    allFiles,
  };
}
