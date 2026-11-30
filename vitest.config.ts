import { defineConfig } from "vitest/config";

/** Shuffle local integration cases so CI exercises isolation; replay the seed printed by Vitest. */
export default defineConfig({ test: { include: ["tests/**/*.test.ts"], sequence: { shuffle: true } } });
