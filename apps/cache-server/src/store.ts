import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";

import { ProjectError } from "#shared/errors";

/** Each kind has its own folder, so two tools can never read each other's entries. */
export type Kind = "nx" | "turborepo" | "bazel-ac" | "bazel-cas";

export interface Entry {
  readonly size: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly open: () => NodeStream.Readable;
}

export type SaveResult = "saved" | "exists" | "incomplete" | "wrong hash";

export interface SaveOptions {
  /** The length that the client announced. */
  readonly size: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** Accepts the body only when its SHA-256 is the name of the entry. */
  readonly isContentAddressed?: boolean;
  readonly canReplace?: boolean;
}

const MARKER = "ffci-cache.txt";
const INCOMING = "incoming";
const HEADERS = ".json";
/** Deletes a little more than necessary, so that not every upload has to look at all files. */
const KEEP_AFTER_CLEANING = 0.9;

/** Files on disk, one for each entry. The oldest unused ones go when the limit is reached. */
export class CacheStore {
  readonly #directory: string;
  readonly #maxBytes: number;
  #bytes: number;

  constructor(directory: string, maxBytes: number) {
    this.#directory = directory;
    this.#maxBytes = maxBytes;
    const marker = NodePath.join(directory, MARKER);
    NodeFS.mkdirSync(directory, { recursive: true });
    // This class deletes files, so it must never work in a folder of something else.
    if (!NodeFS.existsSync(marker) && NodeFS.readdirSync(directory).length > 0) {
      throw new ProjectError(`${directory} has other files: give an empty folder for the cache`);
    }
    NodeFS.writeFileSync(
      marker,
      "This folder belongs to ffci-cache, which deletes old files in it.\n",
    );
    // An upload that was running when the server stopped is not complete.
    NodeFS.rmSync(NodePath.join(directory, INCOMING), { recursive: true, force: true });
    NodeFS.mkdirSync(NodePath.join(directory, INCOMING), { recursive: true });
    this.#bytes = this.#list().reduce((sum, { size }) => sum + size, 0);
  }

  find(kind: Kind, hash: string): Entry | null {
    const file = this.#fileOf(kind, hash);
    try {
      const { size } = NodeFS.statSync(file);
      const now = new Date();
      NodeFS.utimesSync(file, now, now);
      return { size, headers: readHeaders(file), open: () => NodeFS.createReadStream(file) };
    } catch {
      return null;
    }
  }

  /** The entry is visible only when all of it is on the disk. */
  async save(
    kind: Kind,
    hash: string,
    body: NodeStream.Readable,
    { size, headers = {}, isContentAddressed = false, canReplace = false }: SaveOptions,
  ): Promise<SaveResult> {
    const incoming = NodePath.join(this.#directory, INCOMING, NodeCrypto.randomUUID());
    const sha = NodeCrypto.createHash("sha256");
    let received = 0;
    try {
      await NodeStreamPromises.pipeline(
        body,
        async function* (chunks: AsyncIterable<Buffer>) {
          for await (const chunk of chunks) {
            received += chunk.length;
            if (received > size) throw new Error("more bytes than announced");
            sha.update(chunk);
            yield chunk;
          }
        },
        NodeFS.createWriteStream(incoming, { flush: true }),
      ).catch(() => {
        received = -1;
      });
      if (received !== size) return "incomplete";
      if (isContentAddressed && sha.digest("hex") !== hash) return "wrong hash";
      return this.#publish(incoming, this.#fileOf(kind, hash), size, headers, canReplace);
    } finally {
      NodeFS.rmSync(incoming, { force: true });
    }
  }

  #publish(
    incoming: string,
    file: string,
    size: number,
    headers: Readonly<Record<string, string>>,
    canReplace: boolean,
  ): SaveResult {
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    const previous = NodeFS.statSync(file, { throwIfNoEntry: false })?.size;
    if (canReplace) {
      NodeFS.renameSync(incoming, file);
    } else {
      if (previous !== undefined) return "exists";
      // Before the entry itself, so that no reader sees the entry without them.
      if (Object.keys(headers).length > 0) {
        NodeFS.writeFileSync(`${file}${HEADERS}`, JSON.stringify(headers));
      }
      NodeFS.linkSync(incoming, file);
    }
    this.#bytes += size - (previous ?? 0);
    if (this.#bytes > this.#maxBytes) this.#clean();
    return "saved";
  }

  #fileOf(kind: Kind, hash: string): string {
    return NodePath.join(this.#directory, kind, hash.slice(0, 2), hash);
  }

  #list() {
    const kinds: readonly Kind[] = ["nx", "turborepo", "bazel-ac", "bazel-cas"];
    return kinds.flatMap((kind) => {
      const directory = NodePath.join(this.#directory, kind);
      if (!NodeFS.existsSync(directory)) return [];
      return NodeFS.readdirSync(directory, { recursive: true, withFileTypes: true })
        .filter((item) => item.isFile() && !item.name.endsWith(HEADERS))
        .map((item) => {
          const file = NodePath.join(item.parentPath, item.name);
          const { size, mtimeMs } = NodeFS.statSync(file);
          return { file, size, usedAt: mtimeMs };
        });
    });
  }

  #clean(): void {
    const files = this.#list().sort((a, b) => a.usedAt - b.usedAt);
    this.#bytes = files.reduce((sum, { size }) => sum + size, 0);
    for (const { file, size } of files) {
      if (this.#bytes <= this.#maxBytes * KEEP_AFTER_CLEANING) return;
      NodeFS.rmSync(file, { force: true });
      NodeFS.rmSync(`${file}${HEADERS}`, { force: true });
      this.#bytes -= size;
    }
  }
}

function readHeaders(file: string): Record<string, string> {
  try {
    return JSON.parse(NodeFS.readFileSync(`${file}${HEADERS}`, "utf8"));
  } catch {
    return {};
  }
}
