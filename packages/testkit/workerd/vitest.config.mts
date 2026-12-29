import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";
export default defineWorkersConfig({
  test: {
    include: ["test/**/*.spec.ts"],
    poolOptions: { workers: { singleWorker: true, wrangler: { configPath: "./wrangler.jsonc" } } },
  },
});
