/** The functions that replace modules. That is not possible inside one script. */
const REPLACES_MODULES =
  /\b(?:vi|vitest)\s*\.\s*(?:mock|doMock|unmock|doUnmock|hoisted|importActual|importMock)\b/;
const RESETS_MODULES = /\b(?:vi|vitest)\s*\.\s*resetModules\b/;
/** With a plain text as the module, and possibly with a type between < and >. */
const IMPORT_ACTUAL =
  /\b(?:vi|vitest)\.importActual(?:<[^()]*(?:\([^()]*\)[^()]*)?>)?\(\s*(["'])([^"'`\n]+)\1\s*,?\s*\)/g;
const ANY_IMPORT_CALL = /\bimport\s*\(/g;
/** The import calls that are surely code and not a type, with a plain text as the module. */
const PLAIN_IMPORT_CALL = /(\bawait|\breturn|=>)(\s+)import\(\s*(["'])([^"'`\n]+)\3\s*\)/g;

/** What a test file does with modules while it runs. */
export interface ModuleUse {
  /** The file replaces modules, or does something else that only vitest can do. */
  readonly needsVitest: boolean;
  /** The modules that the file imports again after vi.resetModules(). */
  readonly reloads: readonly string[];
  readonly needsRewrite: boolean;
}

export function readModuleUse(original: string): ModuleUse {
  const source = replaceImportActual(original);
  const isReset = RESETS_MODULES.test(source);
  const plainCalls = isReset ? [...source.matchAll(PLAIN_IMPORT_CALL)] : [];
  const allCalls = isReset ? [...source.matchAll(ANY_IMPORT_CALL)] : [];
  const reloads = [...new Set(plainCalls.map((match) => String(match[4])))];
  return {
    needsVitest: REPLACES_MODULES.test(source) || allCalls.length !== plainCalls.length,
    reloads,
    needsRewrite: reloads.length > 0 || source !== original,
  };
}

export const reloadKey = (file: string, specifier: string) => JSON.stringify([file, specifier]);

export function parseReloadKey(key: string): { readonly file: string; readonly specifier: string } {
  const [file, specifier]: [string, string] = JSON.parse(key);
  return { file, specifier };
}

/** Turns each import call into a call that knows about vi.resetModules(). */
export function rewriteModuleUse(original: string, file: string, reload: string): string {
  const source = replaceImportActual(original);
  if (!RESETS_MODULES.test(source)) return source;
  return source.replace(
    PLAIN_IMPORT_CALL,
    (_call, before: string, space: string, _quote: string, specifier: string) =>
      `${before}${space}${reload}(${JSON.stringify(reloadKey(file, specifier))})`,
  );
}

/** In a file that replaces no module, the actual module is the module. */
const replaceImportActual = (source: string) =>
  source.replace(IMPORT_ACTUAL, (call: string, _quote: string, specifier: string) => {
    // The same number of lines, so that the line numbers of errors stay right.
    const lines = "\n".repeat(call.split("\n").length - 1);
    return `import(${JSON.stringify(specifier)}${lines})`;
  });
