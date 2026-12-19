import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@berth/core": `${root}packages/core/src/index.ts`,
      "@berth/server": `${root}packages/server/src/index.ts`,
    },
  },
  test: {
    include: [
      "packages/*/test/**/*.test.ts",
      "apps/cli/test/**/*.test.ts",
      "apps/web/test/**/*.test.ts",
    ],
    exclude: ["**/node_modules/**", "**/dist/**", "tests/e2e/**"],
    pool: "forks",
    testTimeout: 20000,
    hookTimeout: 20000,
    restoreMocks: true,
  },
});
