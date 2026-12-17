import {
  captureLogEvent,
  captureMetricEvent,
  createStackParser,
  createTransport,
  Scope,
  type BaseTransportOptions,
  type SerializedStreamedSpan,
  type StackFrame,
} from "@sentry/core";
import { nodeStackLineParser, ServerRuntimeClient } from "@sentry/core/server";
import { Context, Effect, Option, type Tracer } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import type { Fields, Observation } from "./observability";
import { bundleParser, codeLocations, sentryPrivacy } from "./sentry";

const parser = bundleParser(createStackParser(nodeStackLineParser()));

const text = (value: string) => ({ type: "string" as const, value });

/** Snapshot only the Effect span's structure. Its exit, attributes and annotations may hold private data. */
export function sentrySpan(
  span: Tracer.Span,
  root: Tracer.Span,
  end: bigint,
  failed: boolean,
): SerializedStreamedSpan {
  const op =
    span === root
      ? root.name.startsWith("CRON ")
        ? "cron"
        : "http.server"
      : span.name === "db.call"
        ? "db.query"
        : span.name.startsWith("mcp.")
          ? "mcp.server"
          : "function";

  return {
    trace_id: span.traceId,
    span_id: span.spanId,
    ...(Option.isSome(span.parent) && { parent_span_id: span.parent.value.spanId }),
    name: span.name,
    is_segment: span === root,
    start_timestamp: Number(span.status.startTime) / 1e9,
    end_timestamp: Number(end) / 1e9,
    status: failed ? "error" : "ok",
    attributes: {
      "sentry.op": text(op),
      "sentry.segment.name": text(root.name),
      "sentry.segment.id": text(root.spanId),
    },
  };
}

// One detached SDK client per flush, not a global fetch wrapper. Effect owns request lifetimes, trace
// identity, sampling and the outbound HTTP policy for both Workers, including concurrent background work.
const transport = (context: Context.Context<HttpClient.HttpClient>) => (options: BaseTransportOptions) =>
  createTransport(options, ({ body }) =>
    Effect.runPromiseWith(context)(
      Effect.gen(function* () {
        const http = yield* HttpClient.HttpClient;
        const request = HttpClientRequest.post(options.url);

        const response = yield* HttpClient.withScope(http).execute(
          body instanceof Uint8Array
            ? HttpClientRequest.bodyUint8Array(request, body)
            : HttpClientRequest.bodyText(request, body),
        );

        if (response.status < 200 || response.status >= 300)
          console.warn(
            JSON.stringify({ event: "telemetry_export_failed", signal: "sentry", status: response.status }),
          );

        return { statusCode: response.status };
      }).pipe(
        Effect.scoped,
        Effect.timeout("2 seconds"),
        Effect.catch(() => {
          console.warn(JSON.stringify({ event: "telemetry_export_failed", signal: "sentry" }));

          return Effect.succeed({ statusCode: 0 });
        }),
      ),
    ),
  );

/** Export only completed, classified observations. Never accept caller-supplied baggage, URLs or tool names. */
export const exportSentry = Effect.fnUntraced(function* (observation: Observation) {
  const { env, events, method, operation, traceId, requestId, operationId, root, sentrySpans, service } =
    observation;

  const dsn = env.SENTRY_DSN;

  if (!dsn) return;
  const summary = events.find((e) => e.event === "server_request" || e.event === "scheduled_run");

  if (!summary) return;
  const status = Number(summary.status);
  const failed = status >= 500;
  const tool = events.find((e) => e.event === "mcp_tool");

  const failure = events.find(
    (e) =>
      e.event === "mcp_tool_failure" ||
      e.event === "api_failure" ||
      e.event === "uncaught_failure" ||
      e.event === "oauth_exception",
  );

  const dependency = events.find(
    (e) =>
      e.reason !== "aborted" &&
      (e.event === "model_failure" ||
        e.event === "matching_failure" ||
        e.event === "background_failure" ||
        e.event === "access_unavailable" ||
        e.event === "delivery_failed"),
  );

  if (
    !failed &&
    !dependency &&
    (operation === "assets" ||
      operation === "telemetry" ||
      (method === "CRON" && !events.some((e) => e.event === "delivery" || e.outcome === "error")))
  )
    return;

  const runtime = service === "hearth-web" ? "web-worker" : "mcp-worker";
  const environment = env.TELEMETRY_ENVIRONMENT ?? "local";
  const release = env.TELEMETRY_VERSION ?? "development";
  const context = yield* Effect.context<HttpClient.HttpClient>();
  yield* Effect.promise(async () => {
    const client = new ServerRuntimeClient({
      dsn,
      environment,
      release,
      platform: "javascript",
      integrations: [],
      stackParser: parser,
      transport: transport(context),
      dataCollection: sentryPrivacy,
      tracePropagationTargets: [],
    });

    try {
      const scope = new Scope();
      scope.setClient(client);
      scope.setPropagationContext({
        traceId,
        propagationSpanId: root.spanId,
        sampleRand: Math.random(),
        sampled: observation.sampled,
      });

      const dimensions: Fields =
        method === "CRON"
          ? { runtime, job: operation }
          : { runtime, "http.request.method": method, "http.route": operation, "http.status_code": status };

      const tags = { ...dimensions, request_id: requestId, operation_id: operationId };

      const metric = (
        name: string,
        value: number,
        attributes: Fields,
        type: "counter" | "distribution" = "distribution",
      ) =>
        captureMetricEvent(
          { name, value, type, attributes, ...(name.endsWith(".duration") && { unit: "millisecond" }) },
          { scope },
        );

      if (method !== "CRON") {
        metric("http.server.requests", 1, dimensions, "counter");
        metric("http.server.duration", Number(summary.durationMs), dimensions);
      }

      if (tool) {
        const attrs = {
          tool: tool.operation,
          outcome: failure?.outcome ?? tool.outcome,
          error_code: failure?.reason ?? "none",
        };

        metric("mcp.tool.calls", 1, attrs, "counter");
        metric("mcp.tool.duration", Number(tool.durationMs), attrs);
        metric(
          "mcp.rows_read",
          events.reduce((total, e) => total + Number(e.rowsRead ?? 0), 0),
          attrs,
        );
      }

      for (const event of events) {
        if (event.event === "model_call" || event.event === "model_failure")
          metric("ai.model.duration", Number(event.durationMs), {
            model: event.model,
            outcome: event.outcome,
          });

        if (event.event === "database_call" || String(event.event).startsWith("browser_")) continue;

        const incident =
          event.event === "delivery_failed" ||
          (event.outcome === "error" &&
            event.reason !== "aborted" &&
            !(event.event === "api_failure" && !failed) &&
            !(event.event === "mcp_tool" && failure?.outcome === "rejected"));

        captureLogEvent(
          {
            level: incident ? "error" : event.outcome === "retry" ? "warn" : "info",
            message: String(event.event),
            attributes: { ...event, ...tags },
          },
          scope,
        );
      }

      const reason = String(
        failure?.reason ?? dependency?.reason ?? (method === "CRON" ? "scheduled_failure" : "http_5xx"),
      );

      const toolFailure = failure?.event === "mcp_tool_failure" && failure.outcome === "error";

      if (!observation.aborted && reason !== "aborted" && (failed || toolFailure || dependency)) {
        const kind = failed || toolFailure ? reason : String(dependency?.reason);
        const frames = observation.failureFrames;
        client.captureEvent(
          {
            level: "error",
            tags: { ...tags, "failure.kind": kind, tool: tool?.operation },
            fingerprint: [runtime, method, String(tool?.operation ?? operation), kind, String(status)],
            ...(frames.length
              ? { exception: { values: [{ type: kind, value: "[REDACTED]", stacktrace: { frames } }] } }
              : { message: `${toolFailure ? "MCP tool" : operation} failed: ${kind}` }),
          },
          {},
          scope,
        );
      }

      const key = client.getDsn()?.publicKey;

      if (key && sentrySpans.length) {
        for (const span of sentrySpans) {
          const attributes = span.attributes;
          attributes["sentry.environment"] = text(environment);
          attributes["sentry.release"] = text(release);

          if (span.is_segment) {
            for (const [name, value] of Object.entries(tags)) attributes[name] = text(String(value));
          }
        }

        // The SDK's v2 stream format lets us send the original span IDs and parents, including parallel D1 reads.
        void client.sendEnvelope([
          {
            trace: {
              trace_id: traceId,
              public_key: key,
              environment,
              release,
              sampled: "true",
              sample_rate: String(observation.sampleRate),
            },
          },
          [
            [
              {
                type: "span",
                item_count: sentrySpans.length,
                content_type: "application/vnd.sentry.items.span.v2+json",
              },
              {
                version: 2,
                ingest_settings: { infer_ip: "never", infer_user_agent: "never" },
                items: sentrySpans,
              },
            ],
          ],
        ]);
      }

      await client.close(2000);
    } finally {
      client.dispose();
    }
  });
});

/** Extract bundle coordinates at the catch boundary and discard the original error immediately. */
export function workerFrames(error: Error): StackFrame[] {
  return codeLocations(parser, error);
}
