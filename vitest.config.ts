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
    fileParallelism: false,
    projects: [
      {
        extends: true,
        test: { name: "service", include: ["tests/{unit,integration,contract}/**/*.test.ts"] },
      },
      {
        extends: true,
        // One database for every broker test file.
        test: {
          name: "broker",
          include: ["tests/broker/**/*.test.ts"],
          globalSetup: ["tests/broker/database.ts"],
        },
      },
    ],
  },
});
