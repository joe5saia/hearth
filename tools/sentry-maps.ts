import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import type { OutputOptions } from "rolldown";

/** Inject before Alchemy publishes the in-memory bundles. Stage only JS and maps for the credentialed upload. */
export function sentryMaps(target: "browser" | "website" | "mcp", smoke = false): OutputOptions {
  return {
    ...(target !== "browser" && { sourcemap: "hidden" }),
    sourcemapDebugIds: true,
    plugins: [{
      name: "hearth-sentry-maps",
      generateBundle(_, bundle) {
        const staging = `.amp/in/${smoke ? "telemetry" : "sentry"}/${target}`;
        rmSync(staging, { recursive: true, force: true });
        mkdirSync(staging, { recursive: true });
        const chunks = Object.values(bundle).filter(chunk => chunk.type === "chunk");
        for (const chunk of chunks) {
          if (!chunk.map?.debugId) throw new Error(`Missing debug ID for ${chunk.fileName}`);
          const file = `${staging}/${basename(chunk.fileName)}`;
          writeFileSync(file, chunk.code);
          writeFileSync(`${file}.map`, chunk.map.toString());
        }
        execFileSync("node_modules/.bin/sentry", ["sourcemaps", "inject", staging], {
          env: { PATH: process.env.PATH, HOME: process.env.HOME, SENTRY_CLI_NO_TELEMETRY: "1" },
        });
        for (const chunk of chunks) {
          const file = `${staging}/${basename(chunk.fileName)}`;
          chunk.code = readFileSync(file, "utf8");
          const name = `${chunk.fileName}.map`;
          const map = bundle[name];
          if (target === "browser") delete bundle[name];
          else if (map?.type === "asset") map.source = readFileSync(`${file}.map`, "utf8");
        }
      },
    }],
  };
}
