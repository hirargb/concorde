const STRINGS_AND_COMMENTS = /("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
const STRINGS_AND_TRAILING_COMMAS = /("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g;

const keepStrings = (_match: string, string: string | undefined) => string ?? "";

/** Parses JSON that may have comments and trailing commas. */
export function parseJsonc(text: string): unknown {
  return JSON.parse(
    text
      .replace(STRINGS_AND_COMMENTS, keepStrings)
      .replace(STRINGS_AND_TRAILING_COMMAS, keepStrings),
  );
}
