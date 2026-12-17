import { onCLS, onFCP, onINP, onLCP, onTTFB, type Metric } from "web-vitals";
import { reportBrowser, startSentry } from "./browser-sentry";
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

function shiftedRegion(node: Node | null) {
  const element = node instanceof Element ? node : node?.parentElement;

  if (element?.closest('[role="dialog"].modal')) return "dialog";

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

/** Axiom buffers at most 80 measurements. Only the Sentry adapter sees an Error, for code locations. */
export function browserEvent(event: BrowserEvent["event"], fields: BrowserMeasurement = {}, error?: Error) {
  const measurement: BrowserEvent = {
    event,
    ...screen,
    ui: device,
    device: innerWidth < 768 ? "narrow" : "wide",
    ...fields,
  };

  if (enabled !== false && queue.length < 80) queue.push(measurement);

  try {
    reportBrowser(measurement, error);
  } catch {
    // Reporting must not turn a successful write into an uncertain one.
  }
}

/** Applies server telemetry opt-in and returns validated response correlation for a generated operation ID. */
export function browserResponse(headers: Headers, operationId: string) {
  enabled = headers.get("X-Hearth-Telemetry") === "1";

  if (!enabled) queue.length = 0;
  const requestId = headers.get("X-Hearth-Request-Id") ?? "";
  const traceId = headers.get("X-Hearth-Trace-Id") ?? "";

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
  startSentry();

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
      browserEvent(
        "browser_error",
        {
          reason: event instanceof ErrorEvent ? "script_error" : "resource_error",
          outcome: "error",
        },
        event instanceof ErrorEvent && event.error instanceof Error ? event.error : undefined,
      ),
    true,
  );
  window.addEventListener("unhandledrejection", (event) =>
    browserEvent(
      "browser_error",
      { reason: "unhandled_rejection", outcome: "error" },
      event.reason instanceof Error ? event.reason : undefined,
    ),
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
