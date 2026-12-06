import { defineConfig } from "vitest/config";

// Convex backend tests run in the edge runtime, per convex/_generated/ai/guidelines.md.
export default defineConfig({
  test: {
    environment: "edge-runtime",
    include: ["convex/**/*.test.ts"],
  },
});
