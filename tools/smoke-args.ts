import { parseArgs } from "node:util";

/**
 * Parses a scenario browser smoke's `[local URL] [--only <regex>]` arguments and rejects any other flag.
 * `selected` tests a check's printed `case: check` label case-insensitively; without `--only`, every check runs.
 * Selected checks still share one browser page per case, so a selected check must not rely on a skipped one.
 */
export function smokeArgs() {
  const { values, positionals } = parseArgs({ options: { only: { type: "string" } }, allowPositionals: true });
  const only = values.only === undefined ? undefined : new RegExp(values.only, "i");
  return {
    url: positionals[0] ?? "http://localhost:5173",
    only: values.only,
    selected: (label: string) => only === undefined || only.test(label),
  };
}
