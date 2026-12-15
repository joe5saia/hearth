import { setTimeout as delay } from "node:timers/promises";
import { publicInstallPaths } from "../src/install-assets.ts";

/** Application routes may only be observed by GET. Callers validate successful bodies once. */
export function readyGet(url: URL, expected: readonly number[], deadline: number, headers?: HeadersInit) {
  return probe(url, "GET", expected, deadline, headers);
}

/** An anonymous empty POST on an exact installer file checks denial; it has no write handler. */
export function readyInstallMethod(url: URL, method: "HEAD" | "POST", deadline: number) {
  if (!publicInstallPaths.includes(url.pathname)) throw new Error("Not an installation file.");
  return probe(url, method, [method === "HEAD" ? 200 : 403], deadline);
}

async function probe(url: URL, method: string, expected: readonly number[], deadline: number, headers?: HeadersInit) {
  let last = "no response";
  for (;;) {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw new Error(`Readiness deadline: ${method} ${url.pathname} expected ${expected.join("/")}; last ${last}.`);
    let response: Response | undefined;
    try {
      response = await fetch(url, { method, headers: headers ?? {}, redirect: "manual", signal: AbortSignal.timeout(remaining) });
    } catch (error) {
      if (!(error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError"))) throw error;
      if (last === "no response") last = "transport failure";
    }
    if (response) {
      if (expected.includes(response.status)) return response;
      last = `HTTP ${response.status}`;
      await response.body?.cancel();
      // Never wait away an anonymous disclosure or a Worker exception.
      if (response.ok || response.status === 500) throw new Error(`${method} ${url.pathname} expected ${expected.join("/")}; received ${last}.`);
    }
    await delay(Math.max(0, Math.ceil(Math.min(1000, deadline - performance.now()))));
  }
}

/** Confirms a single delete through read-only inventory; operator API errors fail immediately. */
export async function waitForAbsence(label: string, exists: () => Promise<boolean>) {
  const deadline = performance.now() + 60_000;
  while (await exists()) {
    if (performance.now() >= deadline) throw new Error(`${label} still exists; preserve state and retry cleanup.`);
    await delay(1000);
  }
}
