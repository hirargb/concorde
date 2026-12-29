import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import { ArgumentError, type Tool } from "./protocol.ts";

const COMMANDS = NodePath.join(import.meta.dirname, "../../cli/src");
/** An agent reads the first failures and the summary. The rest only fills its memory. */
const MAX_TEXT = 20_000;
const END_OF_TEXT = 4_000;

type Given = Readonly<Record<string, unknown>>;

/** Runs the commands of this tool for one project. An agent cannot choose another folder. */
export function createTools(root: string): Tool[] {
  let last: Promise<unknown> = Promise.resolve();
  // One run uses all cores, so two at the same time are slower than one after the other.
  const inTurn = (command: string, args: readonly string[], cancelled: AbortSignal) => {
    const run = last.then(() => runCommand(command, args, cancelled));
    last = run.catch(() => {});
    return run;
  };
  return [
    {
      name: "run_tests",
      description:
        "Runs the vitest tests of the project and gives each failure with its place. It is much " +
        "faster than vitest and confirms each failure in vitest. Without arguments, it runs all " +
        "tests. Use `changed` after an edit, and run all tests before you finish.",
      inputSchema: {
        type: "object",
        properties: {
          files: {
            type: "array",
            items: { type: "string" },
            description: "Runs only the test files whose path contains one of these texts.",
          },
          changed: {
            type: "boolean",
            description:
              "Leaves out the test files that passed before and that no change since then affects.",
          },
        },
        additionalProperties: false,
      },
      call: async (given, cancelled) => {
        const { files, changed } = read(given, { files: isTextList, changed: isBoolean });
        const names = (files as readonly string[] | undefined) ?? [];
        const options = ["--root", root, ...(changed ? ["--changed"] : [])];
        return inTurn("ffci-test.ts", [...options, "--", ...names], cancelled);
      },
    },
    {
      name: "run_steps",
      description:
        "Runs all steps of CI on this computer at the same time, as ffci.json describes them, " +
        "such as the type check, the tests and the build. It gives the output of failed steps.",
      inputSchema: {
        type: "object",
        properties: {
          all: {
            type: "boolean",
            description: "Runs also the steps that passed before on the same files.",
          },
          changed: { type: "boolean", description: "The same as in run_tests." },
        },
        additionalProperties: false,
      },
      call: async (given, cancelled) => {
        const { all, changed } = read(given, { all: isBoolean, changed: isBoolean });
        const options = [...(all ? ["--all"] : []), ...(changed ? ["--changed"] : [])];
        return inTurn("ffci.ts", [...options, "--", root], cancelled);
      },
    },
    {
      name: "show_history",
      description: "Shows the last runs on this computer, the flaky tests and the slowest files.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      call: async (given, cancelled) => {
        read(given, {});
        return runCommand("ffci-history.ts", ["--", root], cancelled);
      },
    },
    {
      name: "search_logs",
      description: "Finds the lines with a text in the output of the last runs of the CI steps.",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string", description: "The text to find." } },
        required: ["text"],
        additionalProperties: false,
      },
      call: async (given, cancelled) => {
        const { text } = read(given, { text: isText });
        if (text === undefined) throw new ArgumentError("the argument text is necessary");
        const { text: lines } = await runCommand(
          "ffci-history.ts",
          [`--grep=${text}`, "--", root],
          cancelled,
        );
        return { ok: true, text: lines || "no line has this text" };
      },
    },
  ];
}

const isBoolean = (value: unknown) => typeof value === "boolean";
const isText = (value: unknown) => typeof value === "string" && value !== "";
const isTextList = (value: unknown) => Array.isArray(value) && value.every(isText);

/** Refuses what is not known, so that a wrong name never runs something else in silence. */
function read<Name extends string>(
  given: Given,
  known: Readonly<Record<Name, (value: unknown) => boolean>>,
): Partial<Record<Name, unknown>> {
  for (const [name, value] of Object.entries(given)) {
    const isValid = Object.hasOwn(known, name) && known[name as Name](value);
    if (!isValid) throw new ArgumentError(`the argument ${name} is not known or has a wrong type`);
  }
  return given as Partial<Record<Name, unknown>>;
}

function runCommand(
  command: string,
  args: readonly string[],
  cancelled: AbortSignal,
): Promise<{ ok: boolean; text: string }> {
  if (cancelled.aborted) return Promise.resolve({ ok: false, text: "cancelled" });
  // No shell, so a text from an agent can never become a command.
  const child = NodeChildProcess.spawn(
    process.execPath,
    ["--no-warnings", NodePath.join(COMMANDS, command), ...args],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const stop = () => child.kill("SIGTERM");
  cancelled.addEventListener("abort", stop);
  let text = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (part: string) => {
      text += part;
    });
  }
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      cancelled.removeEventListener("abort", stop);
      resolve({ ok: code === 0, text: shorten(text.trimEnd()) });
    });
  });
}

function shorten(text: string): string {
  if (text.length <= MAX_TEXT) return text;
  const left = text.length - MAX_TEXT;
  const start = text.slice(0, MAX_TEXT - END_OF_TEXT);
  return `${start}\n... ${left} characters are left out ...\n${text.slice(-END_OF_TEXT)}`;
}
