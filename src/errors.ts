/** A problem in the tested project or its settings. The commands print the message without a stack. */
export class ProjectError extends Error {
  override readonly name = "ProjectError";
}

const MAX_VALUE_LENGTH = 600;

function preview(value: unknown): string {
  let text: string;
  try {
    text = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
  } catch {
    text = String(value);
  }
  return text.length > MAX_VALUE_LENGTH ? `${text.slice(0, MAX_VALUE_LENGTH)}...` : text;
}

/** The stack, and the compared values when an assertion failed. */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const text = error.stack ?? String(error);
  if (!("expected" in error && "actual" in error)) return text;
  return [
    text,
    `  expected: ${preview(error.expected)}`,
    `  actual:   ${preview(error.actual)}`,
  ].join("\n");
}
