import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ProjectError } from "#shared/errors";

const GLOB_CALL = /import\.meta\.glob\(\s*(\[[^\]]*\]|'[^']*'|"[^"]*")\s*,\s*(\{[^}]*\})\s*\)/g;
const QUOTED = /(['"])(.*?)\1/g;
const REQUIRED_OPTIONS = [/eager:\s*true/, /query:\s*['"]\?raw['"]/, /import:\s*['"]default['"]/];

/**
 * Replaces Vite's import.meta.glob with imports that esbuild understands. Only the eager form that
 * reads raw text is supported. Any other form stops the build.
 */
export function expandGlobImports(source: string, file: string): string {
  const imports: string[] = [];
  const code = source.replace(GLOB_CALL, (_call, patterns: string, options: string) => {
    if (!REQUIRED_OPTIONS.every((option) => option.test(options))) {
      throw new ProjectError(`${file}: unsupported import.meta.glob options ${options}`);
    }
    const entries = findFiles(patterns, NodePath.dirname(file)).map((key) => {
      const name = `__glob${imports.length}`;
      imports.push(`import ${name} from ${JSON.stringify(`${key}?raw`)};`);
      return `${JSON.stringify(key)}: ${name}`;
    });
    return `({${entries.join(", ")}})`;
  });
  if (code.includes("import.meta.glob")) {
    throw new ProjectError(`${file}: unsupported import.meta.glob call`);
  }
  return [code, ...imports].join("\n");
}

function findFiles(patterns: string, directory: string): string[] {
  const files = new Set<string>();
  for (const [, , pattern = ""] of patterns.matchAll(QUOTED)) {
    for (const match of NodeFS.globSync(pattern, { cwd: directory })) {
      files.add(match.startsWith(".") ? match : `./${match}`);
    }
  }
  return [...files].sort();
}
