import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 30000
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "apps/web/src"),
      "@inkwell/core": path.resolve(__dirname, "packages/core/src/index.ts"),
      "@inkwell/providers": path.resolve(__dirname, "packages/providers/src/index.ts")
    }
  }
});
