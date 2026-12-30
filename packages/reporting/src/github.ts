import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { RunReport } from "#runner/runTests";

export interface Annotation {
  readonly file: string;
  readonly line: number | null;
  readonly title: string;
  readonly message: string;
}

/** GitHub shows ten errors of a step. More of them only make the log long. */
const MAX_ANNOTATIONS = 10;
const TYPESCRIPT_ERROR = /^(\S+?)[(:](\d+)[,:]\d+\)?(?: -|:) error (TS\d+: .*)$/gm;

/** One entry for each failed test, at the line of the test file where it failed. */
export function toAnnotations({ files }: Pick<RunReport, "files">): Annotation[] {
  return files.flatMap(({ file, error, tests }) => {
    const at = (title: string, text: string): Annotation => {
      const [, position = ""] = text.split(`${NodePath.basename(file)}:`);
      const line = /^\d+/.exec(position)?.[0];
      return { file, line: line ? Number(line) : null, title, message: firstLines(text) };
    };
    const failed = tests.filter(({ status }) => status === "failed");
    return [
      ...(error === null ? [] : [at("the test file failed", error)]),
      ...failed.map(({ name, detail }) => at(name, detail ?? "")),
    ];
  });
}

/** The errors that the TypeScript compiler printed. */
export const readTypeScriptErrors = (output: string): Annotation[] =>
  [...output.matchAll(TYPESCRIPT_ERROR)].map(([, file = "", line, message = ""]) => ({
    file,
    line: Number(line),
    title: "typecheck",
    message,
  }));

const firstLines = (text: string) => text.split("\n").slice(0, 6).join("\n");

const escapeMessage = (text: string) =>
  text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
const escapeProperty = (text: string) =>
  escapeMessage(text).replaceAll(":", "%3A").replaceAll(",", "%2C");

/** The lines that make GitHub show the errors at the changed files of a pull request. */
export function formatAnnotations(annotations: readonly Annotation[]): string[] {
  return annotations.slice(0, MAX_ANNOTATIONS).map(({ file, line, title, message }) => {
    const place = [`file=${escapeProperty(file)}`, ...(line === null ? [] : [`line=${line}`])];
    return `::error ${place.join(",")},title=${escapeProperty(title)}::${escapeMessage(message)}`;
  });
}

/** Adds a text to the page of the GitHub run. Does nothing outside GitHub. */
export function addToSummary(markdown: string): void {
  const file = process.env["GITHUB_STEP_SUMMARY"];
  if (file) NodeFS.appendFileSync(file, `${markdown}\n`);
}

const inCell = (text: string) => text.replaceAll("|", "\\|").replaceAll(/\s+/g, " ").slice(0, 200);

export function formatSummary(report: RunReport): string {
  const { ok, files, counts, totalMs } = report;
  const reused = files.filter(({ isReused }) => isReused).length;
  const retried = files.flatMap(({ file, tests }) =>
    tests.filter(({ retries = 0 }) => retries > 0).map(({ name }) => `${file} > ${name}`),
  );
  const problems = toAnnotations(report).map(
    ({ file, line, title, message }) =>
      `| ${inCell(file)}${line === null ? "" : `:${line}`} | ${inCell(title)} | ${inCell(message)} |`,
  );
  return [
    `### Tests ${ok ? "passed" : "failed"} in ${(totalMs / 1000).toFixed(1)} s`,
    "",
    `${counts.passed} passed, ${counts.failed} failed, ${counts.skipped} skipped` +
      `${counts.deferred === 0 ? "" : `, ${counts.deferred} deferred`}. ${files.length} files, ${reused} of them not affected.`,
    ...(problems.length === 0 ? [] : ["", "| File | Test | Error |", "|---|---|---|", ...problems]),
    ...(retried.length === 0
      ? []
      : ["", "Passed only after another try:", ...retried.map((name) => `- ${inCell(name)}`)]),
  ].join("\n");
}
