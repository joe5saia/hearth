import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { rolldown } from "rolldown";
import { workerRuntime } from "../cloudflare.config.ts";

// Each prefix must match one desktop scenario. Keep the checks themselves in the cross-browser smokes.
const suites = {
  navigation: ["review owns its choice after list", "review owns its choice after recipe", "meal grocery link counts"],
  state: ["inline owner disappears via removal", "inline owner disappears via filter", "inline owner disappears via aisle", "mixed receipt"],
  cooking: ["a confirmed check", "an unanswered start", "a real refusal", "a confirmed timer", "Shopping restores both timer dates"],
};

const bundle = await rolldown({ input: workerRuntime.main, platform: "browser" });
const output = await bundle.generate({ format: "esm" });
await bundle.close();
const entry = output.output.find(item => item.type === "chunk" && item.isEntry);
assert(entry?.type === "chunk");
const script = entry.code;
const migrations = await Promise.all((await readdir("migrations")).filter(file => file.endsWith(".sql")).sort().map(async file => {
  const sql = await readFile(`migrations/${file}`, "utf8");
  return sql.replace(/^--.*$/gm, "").split(/;\s*\n(?=CREATE|INSERT|DROP|ALTER|UPDATE|DELETE)|;\s*$/).filter(statement => statement.trim());
}));

// Each smoke owns its whole household, including what it verifies did not change.
async function run(name: string, checks: string[]) {
  const worker = new Miniflare(convertV4MiniflareOptions({ workers: [{
    name, modules: true, script, compatibilityDate: workerRuntime.compatibilityDate,
    bindings: { LOCAL_DEV: "true" }, d1Databases: ["DB"],
    assets: {
      directory: resolve(".amp/in/races/dist"), binding: workerRuntime.assets.binding,
      run_worker_first: workerRuntime.assets.runWorkerFirst, routerConfig: { has_user_worker: true },
      assetConfig: { not_found_handling: workerRuntime.assets.notFoundHandling },
    },
  }] }));
  try {
    const db = await worker.getD1Database("DB");
    for (const batch of migrations) await db.batch(batch.map(sql => db.prepare(sql)));
    const url = await worker.ready;
    const child = spawn(process.execPath, [
      `tools/${name}-smoke.ts`, url.origin, ...checks.flatMap(check => ["--race", check]),
    ], { stdio: "inherit" });
    const [code, signal] = await once(child, "exit");
    assert.equal(code, 0, `${name} smoke failed (${signal ?? code})`);
  } finally {
    await worker.dispose();
  }
}

const results = await Promise.allSettled(Object.entries(suites).map(([name, checks]) => run(name, checks)));
for (const result of results) if (result.status === "rejected") throw result.reason;
