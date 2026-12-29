import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** A new version of this tool may run files that the old one could not, so records name it. */
export const { version: TOOL_VERSION }: { version: string } = JSON.parse(
  NodeFS.readFileSync(NodePath.join(import.meta.dirname, "../../../package.json"), "utf8"),
);
