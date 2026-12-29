import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { ProjectError } from "../errors.ts";

/** Each kind has its own folder, so two tools can never read each other's entries. */
export type Kind = "nx" | "turborepo" | "bazel-ac" | "bazel-cas";

export interface Entry {
  readonly size: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly open: () => Readable;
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
    const marker = path.join(directory, MARKER);
    fs.mkdirSync(directory, { recursive: true });
    // This class deletes files, so it must never work in a folder of something else.
    if (!fs.existsSync(marker) && fs.readdirSync(directory).length > 0) {
      throw new ProjectError(`${directory} has other files: give an empty folder for the cache`);
    }
    fs.writeFileSync(marker, "This folder belongs to ffci-cache, which deletes old files in it.\n");
    // An upload that was running when the server stopped is not complete.
    fs.rmSync(path.join(directory, INCOMING), { recursive: true, force: true });
    fs.mkdirSync(path.join(directory, INCOMING), { recursive: true });
    this.#bytes = this.#list().reduce((sum, { size }) => sum + size, 0);
  }

  find(kind: Kind, hash: string): Entry | null {
    const file = this.#fileOf(kind, hash);
    try {
      const { size } = fs.statSync(file);
      const now = new Date();
      fs.utimesSync(file, now, now);
      return { size, headers: readHeaders(file), open: () => fs.createReadStream(file) };
    } catch {
      return null;
    }
  }

  /** The entry is visible only when all of it is on the disk. */
  async save(
    kind: Kind,
    hash: string,
    body: Readable,
    { size, headers = {}, isContentAddressed = false, canReplace = false }: SaveOptions,
  ): Promise<SaveResult> {
    const incoming = path.join(this.#directory, INCOMING, randomUUID());
    const sha = createHash("sha256");
    let received = 0;
    try {
      await pipeline(
        body,
        async function* (chunks: AsyncIterable<Buffer>) {
          for await (const chunk of chunks) {
            received += chunk.length;
            if (received > size) throw new Error("more bytes than announced");
            sha.update(chunk);
            yield chunk;
          }
        },
        fs.createWriteStream(incoming, { flush: true }),
      ).catch(() => {
        received = -1;
      });
      if (received !== size) return "incomplete";
      if (isContentAddressed && sha.digest("hex") !== hash) return "wrong hash";
      return this.#publish(incoming, this.#fileOf(kind, hash), size, headers, canReplace);
    } finally {
      fs.rmSync(incoming, { force: true });
    }
  }

  #publish(
    incoming: string,
    file: string,
    size: number,
    headers: Readonly<Record<string, string>>,
    canReplace: boolean,
  ): SaveResult {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const previous = fs.statSync(file, { throwIfNoEntry: false })?.size;
    if (canReplace) {
      fs.renameSync(incoming, file);
    } else {
      if (previous !== undefined) return "exists";
      // Before the entry itself, so that no reader sees the entry without them.
      if (Object.keys(headers).length > 0) {
        fs.writeFileSync(`${file}${HEADERS}`, JSON.stringify(headers));
      }
      fs.linkSync(incoming, file);
    }
    this.#bytes += size - (previous ?? 0);
    if (this.#bytes > this.#maxBytes) this.#clean();
    return "saved";
  }

  #fileOf(kind: Kind, hash: string): string {
    return path.join(this.#directory, kind, hash.slice(0, 2), hash);
  }

  #list() {
    const kinds: readonly Kind[] = ["nx", "turborepo", "bazel-ac", "bazel-cas"];
    return kinds.flatMap((kind) => {
      const directory = path.join(this.#directory, kind);
      if (!fs.existsSync(directory)) return [];
      return fs
        .readdirSync(directory, { recursive: true, withFileTypes: true })
        .filter((item) => item.isFile() && !item.name.endsWith(HEADERS))
        .map((item) => {
          const file = path.join(item.parentPath, item.name);
          const { size, mtimeMs } = fs.statSync(file);
          return { file, size, usedAt: mtimeMs };
        });
    });
  }

  #clean(): void {
    const files = this.#list().sort((a, b) => a.usedAt - b.usedAt);
    this.#bytes = files.reduce((sum, { size }) => sum + size, 0);
    for (const { file, size } of files) {
      if (this.#bytes <= this.#maxBytes * KEEP_AFTER_CLEANING) return;
      fs.rmSync(file, { force: true });
      fs.rmSync(`${file}${HEADERS}`, { force: true });
      this.#bytes -= size;
    }
  }
}

function readHeaders(file: string): Record<string, string> {
  try {
    return JSON.parse(fs.readFileSync(`${file}${HEADERS}`, "utf8"));
  } catch {
    return {};
  }
}
