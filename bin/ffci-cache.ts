#!/usr/bin/env node
import { once } from "node:events";
import * as path from "node:path";
import { parseArgs } from "node:util";

import { createCacheServer } from "../src/cacheServer/server.ts";
import { CacheStore } from "../src/cacheServer/store.ts";
import { runCommand } from "../src/command.ts";
import { ProjectError } from "../src/errors.ts";

const LOCAL_ADDRESSES = new Set(["127.0.0.1", "::1", "localhost"]);

await runCommand(async () => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      host: { type: "string", default: "127.0.0.1" },
      port: { type: "string", default: "7650" },
      "max-gb": { type: "string", default: "20" },
    },
  });
  const [directory] = positionals;
  const write = process.env["FFCI_CACHE_TOKEN"];
  const maxBytes = Number(values["max-gb"]) * 1024 ** 3;
  if (!directory) throw new ProjectError("usage: ffci-cache <folder> [--port 7650] [--max-gb 20]");
  if (!write) throw new ProjectError("set FFCI_CACHE_TOKEN to a secret text");
  if (!(maxBytes > 0)) throw new ProjectError("--max-gb needs a number above 0");
  const store = new CacheStore(path.resolve(directory), maxBytes);
  const server = createCacheServer(store, { write, read: process.env["FFCI_CACHE_READ_TOKEN"] });
  server.listen(Number(values.port), values.host);
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" ? address?.port : values.port;
  console.log(`The cache is at http://${values.host}:${port}`);
  if (!LOCAL_ADDRESSES.has(values.host)) {
    console.log("NOTE the connection is not encrypted: put a proxy with TLS in front of it");
  }
  await once(server, "close");
  return true;
});
