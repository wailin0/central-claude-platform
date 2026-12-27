import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@ccp/protocol": r("./packages/protocol/src/index.ts"),
      "@ccp/shared-types": r("./packages/shared-types/src/index.ts"),
      "@ccp/logging": r("./packages/logging/src/index.ts"),
      "@ccp/validation": r("./packages/validation/src/index.ts"),
    },
  },
  test: {
    include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts", "tests/**/*.test.ts"],
    environment: "node",
    testTimeout: 20_000,
    hookTimeout: 30_000,
    pool: "forks",
    poolOptions: { forks: { singleFork: false } },
  },
});
