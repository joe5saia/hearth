import { defineConfig } from "vitest/config";

/**
 * Runs the integration smoke suite and Effect UI component tests beside their components (AGENTS.md).
 * Shuffle cases so CI exercises isolation; replay the seed printed by Vitest.
 */
export default defineConfig({
  test: { include: ["tests/**/*.test.ts", "src/**/*.test.ts"], sequence: { shuffle: true } },
});
