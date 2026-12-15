import { onCLS, onFCP, onINP, onLCP, onTTFB, type Metric } from "web-vitals";
import { device } from "./device";
import { readRoute, type Route } from "./navigation";
import { apiOperation, type BrowserEvent, type BrowserMeasurement } from "./telemetry-contract";

let enabled: boolean | undefined;

const queue: BrowserEvent[] = [];

let sending = false;

type Destination = Pick<Route, "page" | "view" | "mode">;

function destination({ page, view, mode }: Destination) {
  return { page, surface: view ?? (page === "shopping" ? mode : "page") } as const;
}

let screen = destination(readRoute());

let phase: BrowserEvent["phase"] = "loading";

let shifts: PerformanceObserver | undefined;

let finishFrames: (() => void) | undefined;

let shiftBudget = 5;

// MIGRATION(effect-ui/markup): These selectors name layout-shift regions by class, so the ported views must
// keep these class names.
function shiftedRegion(node: Node | null) {
  const element = node instanceof Element ? node : node?.parentElement;

  if (element?.closest("dialog")) return "dialog";

  if (element?.closest(".plan-week")) return "plan";

  if (element?.closest(".recipe-list, .recipe-toolbar")) return "recipes";

  if (element?.closest(".shopping-panel, .shopping-side, .shopping-summary")) return "shopping";

  if (element?.closest(".grocery-catalog")) return "catalog";

  if (element?.closest("header, nav")) return "header";

  return "other";
}

function recordShifts(entries: PerformanceEntry[]) {
  for (const entry of entries) {
    if (!shiftBudget || enabled === false) return;

    if (entry.entryType !== "layout-shift") continue;
    // SAFETY: only the layout-shift observer supplies entries here. The DOM callback loses
    // web-vitals' LayoutShift subtype; telemetry:smoke moves real content in Chromium.
    const shift = entry as LayoutShift;

    if (shift.value < 0.001) continue;
    shiftBudget--;
    browserEvent("browser_shift", {
      phase,
      value: shift.value,
      recentInput: shift.hadRecentInput,
      region: shiftedRegion(shift.sources?.[0]?.node ?? null),
    });
  }
}

// MIGRATION(effect-ui/cutover): `useHearth` calls this from a layout effect after every commit with the phase
// it derives (`loading`, `initial`, `refresh`, `shopping-edit`, `navigation`). Call it from a root mount at
// each commit with the same derivation so frame and layout-shift telemetry stay comparable across the switch.
/** Samples up to one visible second after a commit, closing the previous window before changing labels. */
export function measureCommit(route: Destination, next: NonNullable<BrowserEvent["phase"]>) {
  recordShifts(shifts?.takeRecords() ?? []);
  finishFrames?.();
  screen = destination(route);
  phase = document.hidden && next !== "loading" ? "idle" : next;

  if (enabled === false || document.hidden) return;

  const start = performance.now();
  let last = start;
  let maxGapMs = 0;
  let slowFrames = 0;
  let frame = requestAnimationFrame(sample);

  finishFrames = () => {
    cancelAnimationFrame(frame);
    finishFrames = undefined;

    if (last > start)
      browserEvent("browser_frames", {
        phase,
        durationMs: last - start,
        maxGapMs,
        slowFrames,
        shiftSupported: !!shifts,
      });

    if (phase !== "loading") phase = "idle";
  };

  function sample() {
    const now = performance.now();
    const gap = now - last;
    last = now;
    maxGapMs = Math.max(maxGapMs, gap);

    if (gap >= 50) slowFrames++;

    if (now - start >= 1000 || enabled === false) finishFrames?.();
    else frame = requestAnimationFrame(sample);
  }
}

/** Classifies an API-relative path without retaining URLs or resource identifiers. */
export function browserOperation(path: string) {
  const operation = apiOperation(`/api/${path}`);

  return operation === "assets" || operation === "telemetry" ? "unknown" : operation;
}

/** Buffers at most 80 typed measurements; never supply household content or exception text. */
export function browserEvent(event: BrowserEvent["event"], fields: BrowserMeasurement = {}) {
  if (enabled === false || queue.length >= 80) return;

  queue.push({ event, ...screen, ui: device, device: innerWidth < 768 ? "narrow" : "wide", ...fields });
}

/** Applies server telemetry opt-in and returns validated response correlation for a generated operation ID. */
export function browserResponse(response: Response, operationId: string) {
  enabled = response.headers.get("X-Hearth-Telemetry") === "1";

  if (!enabled) queue.length = 0;
  const requestId = response.headers.get("X-Hearth-Request-Id") ?? "";
  const traceId = response.headers.get("X-Hearth-Trace-Id") ?? "";

  return {
    relatedOperationId: operationId,
    relatedRequestId: requestId.match(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/)?.[0],
    relatedTraceId: traceId.match(/^[a-f0-9]{32}$/)?.[0],
  };
}

async function flush(hidden = false) {
  if (!enabled || !queue.length || (sending && !hidden)) return;
  const batch = queue.splice(0, 20);
  const body = JSON.stringify(batch);

  if (hidden && navigator.sendBeacon("/api/telemetry", new Blob([body], { type: "application/json" })))
    return;
  sending = true;

  try {
    await fetch("/api/telemetry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: true,
      signal: AbortSignal.timeout(2000),
    });
  } catch {
    // Best effort: never recurse into telemetry, retry indefinitely, or affect app state.
  } finally {
    sending = false;
  }
}

/** Installs page-lifetime listeners and best-effort flushing; call once at browser startup. */
export function initializeBrowserTelemetry() {
  const vital = (metric: Metric) =>
    browserEvent("browser_vital", {
      metric: metric.name,
      value: metric.value,
      rating: metric.rating,
      navigationType: metric.navigationType,
    });

  onCLS(vital);
  onFCP(vital);
  onINP(vital);
  onLCP(vital);
  onTTFB(vital);
  window.addEventListener(
    "error",
    (event) =>
      browserEvent("browser_error", {
        reason: event instanceof ErrorEvent ? "script_error" : "resource_error",
        outcome: "error",
      }),
    true,
  );
  window.addEventListener("unhandledrejection", () =>
    browserEvent("browser_error", { reason: "unhandled_rejection", outcome: "error" }),
  );

  if (PerformanceObserver.supportedEntryTypes.includes("longtask")) {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries())
        browserEvent("browser_long_task", { durationMs: entry.duration });
    }).observe({ type: "longtask", buffered: true });
  }

  if (PerformanceObserver.supportedEntryTypes.includes("layout-shift")) {
    shifts = new PerformanceObserver((list) => recordShifts(list.getEntries()));

    if (!document.hidden) shifts.observe({ type: "layout-shift" });
  }

  setInterval(() => {
    shiftBudget = 5;
    void flush();
  }, 5000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      recordShifts(shifts?.takeRecords() ?? []);
      shifts?.disconnect();
      finishFrames?.();

      for (let batch = 0; batch < 4 && queue.length; batch++) void flush(true);
    } else shifts?.observe({ type: "layout-shift" });
  });
}
