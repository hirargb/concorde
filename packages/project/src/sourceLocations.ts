import * as NodeModule from "node:module";

import { BUNDLE_NAME } from "./bundle.ts";

const BUNDLE_POSITION = new RegExp(`${BUNDLE_NAME.replace(".", "\\.")}:(\\d+):(\\d+)`, "g");

/** Returns a function that replaces positions in the bundle with positions in the project's files. */
export function createLocator(root: string, sourceMap: string): (text: string) => string {
  const map = new NodeModule.SourceMap(JSON.parse(sourceMap));
  return (text) =>
    text.replace(BUNDLE_POSITION, (position, line, column) => {
      const entry = map.findEntry(Number(line) - 1, Number(column) - 1);
      if (!("originalSource" in entry)) return position;
      const file = entry.originalSource.replace(/^(?:\.\.\/)+/, "/").replace(`${root}/`, "");
      return `${file}:${entry.originalLine + 1}:${entry.originalColumn + 1}`;
    });
}
