import { BrowserClient, defaultStackParser, makeFetchTransport, Scope } from "@sentry/browser";
import type { Breadcrumb } from "@sentry/core";
import { bundleParser, codeLocations, sentryPrivacy } from "./sentry";
import type { BrowserEvent } from "./telemetry-contract";

const parser = bundleParser(defaultStackParser);

const breadcrumbs: Breadcrumb[] = [];

let client: BrowserClient | undefined;

/** The existing browser listeners own capture. No automatic URL, console, DOM, session or fetch instrumentation. */
export function startSentry() {
  const dsn = import.meta.env.HEARTH_SENTRY_DSN;

  if (!dsn) return;

  try {
    client = new BrowserClient({
      dsn,
      ...(import.meta.env.MODE === "sentry-smoke" && { tunnel: "/__sentry" }),
      environment: import.meta.env.MODE === "sentry-smoke" ? "smoke" : "production",
      release: import.meta.env.HEARTH_BUILD_VERSION,
      integrations: [],
      dataCollection: sentryPrivacy,
      tracePropagationTargets: [],
      transport: makeFetchTransport,
      transportOptions: {
        fetchOptions: { credentials: "omit", referrerPolicy: "no-referrer", redirect: "error" },
      },
      stackParser: parser,
    });
    client.init();
  } catch {
    client = undefined;
  }
}

/** Attach a bounded history to failures only. A save and its refetch already share the operation ID. */
export function reportBrowser(event: BrowserEvent, error?: Error) {
  if (!client || error?.name === "AbortError") return;

  const {
    page,
    surface,
    ui,
    operation,
    method,
    status,
    outcome,
    relatedRequestId,
    relatedOperationId,
    relatedTraceId,
  } = event;

  const tags = {
    runtime: "browser",
    page,
    surface,
    ui,
    operation,
    method,
    status,
    outcome,
    request_id: relatedRequestId,
    operation_id: relatedOperationId,
  };

  if (
    event.event === "browser_request" ||
    event.event === "browser_navigation" ||
    event.event === "browser_mutation" ||
    event.event === "browser_shopping_save"
  ) {
    breadcrumbs.push({
      category: event.event,
      timestamp: Date.now() / 1000,
      data: {
        ...tags,
        trace_id: relatedTraceId,
        duration_ms: event.durationMs,
        acknowledged: event.acknowledged,
      },
    });

    if (breadcrumbs.length > 30) breadcrumbs.shift();
  }

  const reason =
    event.reason ??
    (outcome === "network_error" ? "network_error" : status && status >= 500 ? "http_5xx" : undefined);

  if (!reason || (reason === "network_error" && !navigator.onLine)) return;

  // Never put a request's trace or tags on the shared browser scope. Responses can arrive out of order.
  const scope = new Scope();
  scope.setClient(client);

  if (relatedTraceId) scope.setPropagationContext({ traceId: relatedTraceId, sampleRand: Math.random() });
  const frames = codeLocations(parser, error);
  client.captureEvent(
    {
      level: "error",
      tags: { ...tags, "failure.kind": reason },
      breadcrumbs: breadcrumbs.slice(),
      ...(frames.length
        ? { exception: { values: [{ type: reason, value: "[REDACTED]", stacktrace: { frames } }] } }
        : {
            message: `Browser: ${reason}`,
            fingerprint: ["browser", reason, method ?? "", operation ?? page, String(status ?? "")],
          }),
    },
    {},
    scope,
  );
}
