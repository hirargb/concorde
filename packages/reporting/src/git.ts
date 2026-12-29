import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const execute = NodeUtil.promisify(NodeChildProcess.execFile);

export interface CodeVersion {
  readonly commit: string;
  readonly branch: string;
  /** The same for two runs only when all files that git knows or would add are the same. */
  readonly id: string;
}

const git = async (root: string, ...args: string[]) =>
  (await execute("git", ["-C", root, ...args], { maxBuffer: 1 << 28 })).stdout;

/** Null outside a git repository. */
export async function readCodeVersion(root: string): Promise<CodeVersion | null> {
  try {
    const [head, branch, changes, untracked] = await Promise.all([
      git(root, "rev-parse", "HEAD"),
      git(root, "rev-parse", "--abbrev-ref", "HEAD"),
      git(root, "diff", "HEAD", "--binary"),
      git(root, "ls-files", "--others", "--exclude-standard", "-z"),
    ]);
    const id = NodeCrypto.createHash("sha1").update(head).update(changes);
    for (const name of untracked.split("\0").filter(Boolean)) {
      id.update(`\0${name}\0`).update(NodeFS.readFileSync(NodePath.join(root, name)));
    }
    return {
      commit: head.trim(),
      // GitHub checks out a commit and not a branch.
      branch: process.env["GITHUB_HEAD_REF"] || process.env["GITHUB_REF_NAME"] || branch.trim(),
      id: id.digest("hex"),
    };
  } catch {
    return null;
  }
}

/** The files of the project that git does not ignore. Null outside a git repository. */
export async function listFiles(root: string): Promise<string[] | null> {
  try {
    const names = await git(root, "ls-files", "--cached", "--others", "--exclude-standard", "-z");
    return [...new Set(names.split("\0").filter(Boolean))].sort();
  } catch {
    return null;
  }
}
