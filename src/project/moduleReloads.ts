/** The functions that replace modules. That is not possible inside one script. */
const REPLACES_MODULES =
  /\b(?:vi|vitest)\s*\.\s*(?:mock|doMock|unmock|doUnmock|hoisted|importActual|importMock)\b/;
const RESETS_MODULES = /\b(?:vi|vitest)\s*\.\s*resetModules\b/;
const ANY_IMPORT_CALL = /\bimport\s*\(/g;
/** The import calls that are surely code and not a type, with a plain text as the module. */
const PLAIN_IMPORT_CALL = /(\bawait|\breturn|=>)(\s+)import\(\s*(["'])([^"'`\n]+)\3\s*\)/g;

/** The modules that a test file imports again after vi.resetModules(). */
export function findReloads(source: string): readonly string[] {
  if (!RESETS_MODULES.test(source)) return [];
  return [...new Set([...source.matchAll(PLAIN_IMPORT_CALL)].map((match) => String(match[4])))];
}

export function needsVitest(source: string): boolean {
  if (REPLACES_MODULES.test(source)) return true;
  if (!RESETS_MODULES.test(source)) return false;
  const count = (pattern: RegExp) => [...source.matchAll(pattern)].length;
  return count(ANY_IMPORT_CALL) !== count(PLAIN_IMPORT_CALL);
}

export const reloadKey = (file: string, specifier: string) => JSON.stringify([file, specifier]);

export function parseReloadKey(key: string): { readonly file: string; readonly specifier: string } {
  const [file, specifier]: [string, string] = JSON.parse(key);
  return { file, specifier };
}

/** Turns each import call into a call that knows about vi.resetModules(). */
export const rewriteReloads = (source: string, file: string, reload: string) =>
  source.replace(
    PLAIN_IMPORT_CALL,
    (_call, before: string, space: string, _quote: string, specifier: string) =>
      `${before}${space}${reload}(${JSON.stringify(reloadKey(file, specifier))})`,
  );
