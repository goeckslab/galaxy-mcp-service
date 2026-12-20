import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@galaxy-mcp-service/protocol": fileURLToPath(
        new URL("./packages/protocol/src/index.ts", import.meta.url),
      ),
    },
  },
  test: {
    // Only the repository's own suites; local copies under artifacts/ must not run.
    include: ["tests/**/*.test.ts"],
    fileParallelism: false,
  },
});
