#!/usr/bin/env node
import * as NodeEvents from "node:events";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { runCommand } from "#shared/command";
import { ProjectError } from "#shared/errors";

import { createCacheServer } from "./server.ts";
import { CacheStore } from "./store.ts";

const LOCAL_ADDRESSES = new Set(["127.0.0.1", "::1", "localhost"]);

await runCommand(async () => {
  const { values, positionals } = NodeUtil.parseArgs({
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
  const store = new CacheStore(NodePath.resolve(directory), maxBytes);
  const server = createCacheServer(store, { write, read: process.env["FFCI_CACHE_READ_TOKEN"] });
  server.listen(Number(values.port), values.host);
  await NodeEvents.once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" ? address?.port : values.port;
  console.log(`The cache is at http://${values.host}:${port}`);
  if (!LOCAL_ADDRESSES.has(values.host)) {
    console.log("NOTE the connection is not encrypted: put a proxy with TLS in front of it");
  }
  await NodeEvents.once(server, "close");
  return true;
});
