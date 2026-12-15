import { resolve } from "node:path";
import type { PlaywrightTestConfig } from "/tmp/hearth-golden/node_modules/@playwright/test/index.js";

const recording = process.env.HEARTH_RECORD_GOLDEN === "1";

/** The same pinned Chromium renders both pointer families. Only an explicit recording writes references. */
export default {
  testMatch: "journeys.spec.ts",
  workers: 2,
  timeout: 90_000,
  reporter: [["list"], ["html", { open: "never", outputFolder: resolve(".amp/in/golden/report") }]],
  outputDir: resolve(".amp/in/golden/results"),
  snapshotPathTemplate: resolve(
    recording ? ".amp/in/golden-next" : "tests/golden",
    "{projectName}/{arg}{ext}",
  ),
  updateSnapshots: recording ? "all" : "none",
  // Chromium rounds colors during resampling and varies a few pixels on curves and rounded corners.
  expect: { toHaveScreenshot: { threshold: 0.01, maxDiffPixels: 10, scale: "css" } },
  use: {
    locale: "en-US",
    timezoneId: "UTC",
    deviceScaleFactor: 2,
    actionTimeout: 6_000,
    video: "on",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "desktop", use: { viewport: { width: 1440, height: 900 } } },
    { name: "phone", use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
    { name: "tablet", use: { viewport: { width: 820, height: 1180 }, isMobile: true, hasTouch: true } },
  ],
} satisfies PlaywrightTestConfig;
