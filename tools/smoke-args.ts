import assert from "node:assert/strict";
import { parseArgs } from "node:util";

/**
 * `--only` filters printed `case: check` labels. The race gate requires each named desktop check to run.
 * Selected checks still share one browser page per case, so a selected check must not rely on a skipped one.
 */
export function smokeArgs() {
  const { values, positionals } = parseArgs({ options: {
    only: { type: "string" }, race: { type: "string", multiple: true },
  }, allowPositionals: true });
  const only = values.only === undefined ? undefined : new RegExp(values.only, "i");
  const races = values.race ?? [];
  const missing = new Set(races);
  return {
    url: positionals[0] ?? "http://localhost:5173",
    only: values.only,
    racing: races.length > 0,
    selected(label: string) {
      if (!races.length) return only === undefined || only.test(label);
      const race = races.find(prefix => label.startsWith(`desktop: ${prefix}`));
      if (!race) return false;
      assert(missing.delete(race), `Ambiguous browser race: ${race}`);
      return true;
    },
    verify(count: number) {
      assert(!only || count > 0, `--only ${only} matched no checks`);
      assert(!missing.size, `Missing browser races: ${[...missing].join(", ")}`);
      if (races.length) assert.equal(count, races.length);
    },
  };
}
