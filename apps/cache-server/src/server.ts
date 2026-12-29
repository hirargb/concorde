import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeStreamPromises from "node:stream/promises";

import { describeError, ProjectError } from "#shared/errors";

import type { CacheStore, Kind, SaveOptions, SaveResult } from "./store.ts";

export interface CacheTokens {
  readonly write: string;
  /** For jobs that must not change the cache, such as those of a pull request. */
  readonly read?: string | undefined;
}

type Access = "none" | "read" | "write";

interface Exchange {
  readonly request: NodeHttp.IncomingMessage;
  readonly response: NodeHttp.ServerResponse;
  readonly store: CacheStore;
  readonly hash: string;
}

interface Route {
  readonly method: string;
  readonly path: RegExp;
  readonly needs: Exclude<Access, "none">;
  readonly answer: (exchange: Exchange) => Promise<void> | void;
}

const MIN_TOKEN_LENGTH = 32;
const MAX_ENTRY_BYTES = 2 * 1024 ** 3;
const MAX_QUERY_BYTES = 1024 ** 2;
/** What Turborepo sends with an entry and wants back. The tag is its signature of the content. */
const TURBOREPO_HEADERS = [
  "x-artifact-tag",
  "x-artifact-duration",
  "x-artifact-sha",
  "x-artifact-dirty-hash",
];

const reply = (response: NodeHttp.ServerResponse, status: number, body: string | object = "") => {
  const isText = typeof body === "string";
  response.writeHead(status, { "content-type": isText ? "text/plain" : "application/json" });
  response.end(isText ? body : JSON.stringify(body));
};

const download =
  (kind: Kind) =>
  async ({ request, response, store, hash }: Exchange) => {
    const entry = store.find(kind, hash);
    if (!entry) return reply(response, 404, "not in the cache");
    response.writeHead(200, {
      ...entry.headers,
      "content-type": "application/octet-stream",
      "content-length": entry.size,
    });
    if (request.method === "HEAD") response.end();
    else await NodeStreamPromises.pipeline(entry.open(), response);
  };

const upload =
  (
    kind: Kind,
    statuses: Readonly<Record<"saved" | "exists", number>>,
    toOptions: (request: NodeHttp.IncomingMessage) => Omit<SaveOptions, "size"> = () => ({}),
  ) =>
  async ({ request, response, store, hash }: Exchange) => {
    const size = Number(request.headers["content-length"] ?? Number.NaN);
    if (!Number.isSafeInteger(size)) return refuse(request, response, 411, "no content-length");
    // Nx continues without the cache after this status, and stops after others.
    if (size > MAX_ENTRY_BYTES) return refuse(request, response, 403, "the entry is too large");
    const result = await store.save(kind, hash, request, { ...toOptions(request), size });
    const status: Readonly<Record<SaveResult, number>> = {
      ...statuses,
      incomplete: 400,
      "wrong hash": 400,
    };
    if (response.destroyed) return;
    reply(response, status[result], kind === "turborepo" ? { urls: [] } : result);
  };

/** Closes the connection, because the body of the request is still on its way. */
function refuse(
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  status: number,
  text: string,
): void {
  response.setHeader("connection", "close");
  reply(response, status, text);
  response.once("finish", () => request.destroy());
}

async function describeArtifacts({ request, response, store }: Exchange): Promise<void> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_QUERY_BYTES) return refuse(request, response, 400, "the query is too large");
    chunks.push(chunk);
  }
  let hashes: unknown;
  try {
    hashes = JSON.parse(Buffer.concat(chunks).toString()).hashes;
  } catch {
    // The check below refuses it.
  }
  if (!Array.isArray(hashes)) return reply(response, 400, "the query has no hashes");
  const answers = hashes.map((hash) => {
    const entry = HEX.test(String(hash)) ? store.find("turborepo", String(hash)) : null;
    if (!entry) return [hash, null];
    const { "x-artifact-duration": duration = "0", "x-artifact-tag": tag } = entry.headers;
    const info = { size: entry.size, taskDurationMs: Number(duration), ...(tag && { tag }) };
    return [hash, info];
  });
  reply(response, 200, Object.fromEntries(answers));
}

const HEX = /^[a-f\d]{1,128}$/i;
const NX = /^\/v1\/cache\/([\w-]{1,128})$/;
const TURBOREPO = /^\/v8\/artifacts\/([a-f\d]{1,128})$/i;
const ACTIONS = /^\/bazel\/v1\/ac\/([a-f\d]{64})$/;
const CONTENTS = /^\/bazel\/v1\/cas\/([a-f\d]{64})$/;

const turborepoOptions = ({ headers }: NodeHttp.IncomingMessage) => ({
  headers: Object.fromEntries(
    TURBOREPO_HEADERS.flatMap((name) => {
      const value = headers[name];
      return typeof value === "string" ? [[name, value]] : [];
    }),
  ),
});

/** The paths and statuses are those that each tool defines for its own cache servers. */
const ROUTES: readonly Route[] = [
  { method: "GET", path: NX, needs: "read", answer: download("nx") },
  { method: "PUT", path: NX, needs: "write", answer: upload("nx", { saved: 200, exists: 409 }) },
  {
    method: "GET",
    path: /^\/v8\/artifacts\/status$/,
    needs: "read",
    answer: ({ response }) => reply(response, 200, { status: "enabled" }),
  },
  {
    method: "POST",
    path: /^\/v8\/artifacts\/events$/,
    needs: "read",
    answer: ({ request, response }) => {
      request.resume();
      reply(response, 200, {});
    },
  },
  { method: "POST", path: /^\/v8\/artifacts$/, needs: "read", answer: describeArtifacts },
  { method: "HEAD", path: TURBOREPO, needs: "read", answer: download("turborepo") },
  { method: "GET", path: TURBOREPO, needs: "read", answer: download("turborepo") },
  {
    method: "PUT",
    path: TURBOREPO,
    needs: "write",
    // The first content stays, because its signature belongs to it.
    answer: upload("turborepo", { saved: 202, exists: 202 }, turborepoOptions),
  },
  { method: "HEAD", path: ACTIONS, needs: "read", answer: download("bazel-ac") },
  { method: "GET", path: ACTIONS, needs: "read", answer: download("bazel-ac") },
  {
    method: "PUT",
    path: ACTIONS,
    needs: "write",
    // Bazel writes a result again when a file that it names is no longer in the cache.
    answer: upload("bazel-ac", { saved: 200, exists: 200 }, () => ({ canReplace: true })),
  },
  { method: "HEAD", path: CONTENTS, needs: "read", answer: download("bazel-cas") },
  { method: "GET", path: CONTENTS, needs: "read", answer: download("bazel-cas") },
  {
    method: "PUT",
    path: CONTENTS,
    needs: "write",
    answer: upload("bazel-cas", { saved: 200, exists: 200 }, () => ({ isContentAddressed: true })),
  },
];

/** A cache over HTTP for Nx, Turborepo and Bazel. */
export function createCacheServer(store: CacheStore, tokens: CacheTokens): NodeHttp.Server {
  const accessOf = createAccessCheck(tokens);
  return NodeHttp.createServer(async (request, response) => {
    const { pathname } = new URL(request.url ?? "/", "http://cache");
    try {
      const access = accessOf(request.headers.authorization);
      if (access === "none") return refuse(request, response, 401, "a valid token is necessary");
      const matches = ROUTES.filter(({ path }) => path.test(pathname));
      const route = matches.find(({ method }) => method === request.method);
      if (!route) return refuse(request, response, matches.length > 0 ? 405 : 404, "no such path");
      if (route.needs === "write" && access !== "write") {
        return refuse(request, response, 403, "this token can only read");
      }
      const hash = route.path.exec(pathname)?.[1] ?? "";
      await route.answer({ request, response, store, hash });
    } catch (error) {
      console.error(`${request.method} ${pathname}: ${describeError(error)}`);
      if (response.headersSent) response.destroy();
      else refuse(request, response, 500, "the cache has a fault");
    }
  });
}

function createAccessCheck({ write, read }: CacheTokens) {
  for (const token of [write, read]) {
    if (token !== undefined && token.length < MIN_TOKEN_LENGTH) {
      throw new ProjectError(`a token needs ${MIN_TOKEN_LENGTH} characters or more`);
    }
  }
  if (write === read) throw new ProjectError("the two tokens must be different");
  // Values of one length, so that the time of the comparison says nothing about the token.
  const digest = (text: string) => NodeCrypto.createHash("sha256").update(text).digest();
  const known = [
    { access: "write" as const, value: digest(`Bearer ${write}`) },
    ...(read === undefined ? [] : [{ access: "read" as const, value: digest(`Bearer ${read}`) }]),
  ];
  return (header = ""): Access => {
    const given = digest(header);
    return known.find(({ value }) => NodeCrypto.timingSafeEqual(value, given))?.access ?? "none";
  };
}
