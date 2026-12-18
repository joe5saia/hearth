import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

/**
 * Runs the integration smoke suite and Effect UI component tests beside their components (AGENTS.md).
 * Shuffle cases so CI exercises isolation; replay the seed printed by Vitest.
 * Miniflare keeps D1, KV, and Durable Object storage under os.tmpdir(), and SQLite syncs every write;
 * on disks with slow fsync, such as orbs, that made the suite eight times slower and timed tests out.
 * A memory-backed TMPDIR keeps the same SQLite behavior without the disk.
 */
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts", "src/**/*.test.ts"],
    sequence: { shuffle: true },
    env: existsSync("/dev/shm") ? { TMPDIR: "/dev/shm" } : {},
  },
});
