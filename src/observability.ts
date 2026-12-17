import {
  Cause,
  Context,
  Effect,
  Exit,
  Layer,
  Logger,
  Option,
  References,
  Schema,
  Scope,
  Tracer,
} from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { OtlpExporter, OtlpSerialization, OtlpTracer } from "effect/observability";
import { exportSentry, sentrySpan, workerFrames } from "./worker-sentry";

/** Per-invocation export configuration; credentials never belong in telemetry fields. */
export interface TelemetryEnv {
  SENTRY_DSN?: string;
  AXIOM_TOKEN?: string;
  AXIOM_TRACES_DATASET?: string;
  AXIOM_EVENTS_DATASET?: string;
  AXIOM_REGION?: string;
  TELEMETRY_ENVIRONMENT?: string;
  TELEMETRY_VERSION?: string;
  TELEMETRY_TRACE_SAMPLE_RATE?: string;
}

/** Application-owned primitive measurements; exporters retain only allowlisted keys. */
export type Fields = Record<string, string | number | boolean>;

// Only application-owned names and primitive measurements may cross the export boundary.
// In particular, never export Effect causes, SQL, KV keys, URLs, claims, bodies or error messages.
const fieldNames = new Set([
  "operation",
  "method",
  "status",
  "outcome",
  "reason",
  "durationMs",
  "traceId",
  "spanId",
  "requestId",
  "operationId",
  "service",
  "environment",
  "version",
  "sampleRate",
  "sampled",
  "recipes",
  "meals",
  "groceries",
  "ingredients",
  "bytes",
  "rowsRead",
  "rowsWritten",
  "sqlMs",
  "batchSize",
  "attempts",
  "changes",
  "model",
  "cacheHit",
  "attempted",
  "matched",
  "unmatched",
  "failed",
  "conflicts",
  "normalizationCalls",
  "selectionCalls",
  "normalizationCacheHits",
  "selectionCacheHits",
  "normalizationMs",
  "selectionMs",
  "retrievalMs",
  "totalMs",
  "candidates",
  "eventCount",
  "droppedSpans",
  "droppedEvents",
  "queueDepth",
  "queueMs",
  "writeMs",
  "refreshMs",
  "downloadMs",
  "decodeMs",
  "metric",
  "value",
  "page",
  "rating",
  "navigationType",
  "device",
  "ui",
  "surface",
  "phase",
  "region",
  "recentInput",
  "shiftSupported",
  "maxGapMs",
  "slowFrames",
  "initial",
  "acknowledged",
  "relatedOperationId",
  "relatedRequestId",
  "relatedTraceId",
]);

/** Keeps allowed fields; an unset optional field is omitted, as JSON export would omit it. */
function safeFields(fields: Readonly<Record<string, Fields[string] | undefined>>) {
  const safe: Fields = {};

  for (const [key, value] of Object.entries(fields)) {
    if (fieldNames.has(key) && value !== undefined) safe[key] = value;
  }

  return safe;
}

const nanos = () => BigInt(Date.now()) * 1_000_000n;

function axiomBase(env: TelemetryEnv) {
  const region = env.AXIOM_REGION === "eu-central-1" ? "eu-central-1" : "us-east-1";

  return `https://${region}.aws.edge.axiom.co`;
}

// Observe failures before the exporter's retry/shutdown deadline, and check OTLP partial success.
// Never log the response body, dependency error, request URL or authenticated headers.
const traceClient = Layer.effect(
  HttpClient.HttpClient,
  Effect.map(HttpClient.HttpClient, (client) =>
    client.pipe(
      HttpClient.tap((response) =>
        Effect.gen(function* () {
          if (response.status < 200 || response.status >= 300) {
            console.warn(
              JSON.stringify({ event: "telemetry_export_failed", signal: "traces", status: response.status }),
            );

            return;
          }

          const body = yield* response.json.pipe(Effect.catch(() => Effect.succeed(null)));

          const decoded = Schema.decodeUnknownOption(
            Schema.Struct({
              partialSuccess: Schema.Struct({
                rejectedSpans: Schema.optional(
                  Schema.Union([Schema.Number, Schema.String.check(Schema.isPattern(/^\d+$/))]),
                ),
              }),
            }),
          )(body);

          if (Option.isSome(decoded) && Number(decoded.value.partialSuccess.rejectedSpans ?? 0) > 0)
            console.warn(
              JSON.stringify({
                event: "telemetry_export_failed",
                signal: "traces",
                failed: Number(decoded.value.partialSuccess.rejectedSpans),
              }),
            );
        }),
      ),
      HttpClient.tapError(() =>
        Effect.sync(() =>
          console.warn(
            JSON.stringify({ event: "telemetry_export_failed", signal: "traces", reason: "transport_error" }),
          ),
        ),
      ),
    ),
  ),
).pipe(Layer.provide(FetchHttpClient.layer));

/** Owns one request's bounded events, sampled spans, and application-generated correlation. */
export class Observation {
  /** Correlates events with the current request root, never incoming trace context. */
  get traceId() {
    return this.root.traceId;
  }
  /** Fresh server-generated correlation ID for this request. */
  readonly requestId = crypto.randomUUID();
  /** Bounded export buffer; use event() to preserve filtering and correlation. */
  readonly events: Fields[] = [];
  /** Snapshots use the existing sampling decision and span budget. */
  readonly sentrySpans: ReturnType<typeof sentrySpan>[] = [];
  /** Only bundle positions, never exception text or the cause itself. */
  failureFrames: ReturnType<typeof workerFrames> = [];
  /** An abandoned request must not create a server incident. */
  aborted = false;
  /** Request root, replaced by the configured tracer before running the handler. */
  root: Tracer.Span;
  /** Monotonic request start used to measure elapsed duration. */
  readonly started = performance.now();
  /** Validated sampling probability, defaulting to one for invalid configuration. */
  readonly sampleRate: number;
  /** Single sampling decision shared by all spans in this request. */
  readonly sampled: boolean;
  private spans = 0;
  private droppedSpans = 0;
  // Work that outlives the response; the request's telemetry exports once it settles.
  readonly background: Promise<unknown>[] = [];
  private droppedEvents = 0;

  /** Captures current invocation configuration and makes one request sampling decision. */
  constructor(
    /** Application-owned service label, not caller input. */
    readonly service: string,
    /** Current invocation bindings; do not retain the observation across requests. */
    readonly env: TelemetryEnv,
    /** Classified operation name, never a raw URL. */
    readonly operation: string,
    /** Normalized HTTP method supplied by the request boundary. */
    readonly method: string,
    /** Validated or generated operation correlation ID. */
    readonly operationId: string,
  ) {
    const rate = Number(env.TELEMETRY_TRACE_SAMPLE_RATE ?? "1");
    this.sampleRate = Number.isFinite(rate) && rate >= 0 && rate <= 1 ? rate : 1;
    this.sampled = Math.random() < this.sampleRate;
    this.root = new Tracer.NativeSpan({
      name: `${method} ${operation}`,
      kind: "server",
      parent: Option.none(),
      annotations: Context.empty(),
      links: [],
      startTime: nanos(),
      sampled: this.sampled,
    });
    this.root.attribute("operation", operation);
    this.root.attribute("method", method);
  }

  /** Buffers a classified event, filtering fields and reserving capacity for the request summary. */
  event(event: string, fields: Readonly<Record<string, Fields[string] | undefined>> = {}, error?: Error) {
    if (error && this.env.SENTRY_DSN && !this.failureFrames.length) this.failureFrames = workerFrames(error);

    const limit =
      event === "server_request" || event === "scheduled_run"
        ? 257
        : ["database_call", "model_call", "model_failure"].includes(event)
          ? 240
          : 256;

    if (this.events.length >= limit) {
      this.droppedEvents++;

      return;
    }

    this.events.push({
      operation: this.operation,
      ...safeFields(fields),
      _time: new Date().toISOString(),
      event,
      traceId: this.traceId,
      requestId: this.requestId,
      operationId: this.operationId,
      service: this.service,
      environment: this.env.TELEMETRY_ENVIRONMENT ?? "local",
      version: this.env.TELEMETRY_VERSION ?? "development",
    });
  }

  /** Creates a privacy-filtered tracer whose exporter is flushed by closing the supplied request scope. */
  async tracer(scope: Scope.Closeable): Promise<Tracer.Tracer> {
    const token = this.env.AXIOM_TOKEN;
    const dataset = this.env.AXIOM_TRACES_DATASET;

    const backend =
      this.sampled && token && dataset
        ? await Effect.runPromise(
            OtlpTracer.make({
              url: `${axiomBase(this.env)}/v1/traces`,
              headers: {
                Authorization: `Bearer ${token}`,
                "X-Axiom-Dataset": dataset,
              },
              resource: {
                serviceName: this.service,
                serviceVersion: this.env.TELEMETRY_VERSION ?? "development",
                attributes: { "deployment.environment.name": this.env.TELEMETRY_ENVIRONMENT ?? "local" },
              },
              exportInterval: "1 hour",
              maxBatchSize: 10000,
              shutdownTimeout: "2 seconds",
            }).pipe(
              Effect.provideService(Scope.Scope, scope),
              Effect.provideService(References.MinimumLogLevel, "Debug"),
              Effect.provide(
                Layer.mergeAll(
                  OtlpExporter.layerFlusher,
                  OtlpSerialization.layerJson,
                  traceClient,
                  Logger.layer([
                    Logger.make(() =>
                      console.warn(JSON.stringify({ event: "telemetry_export_failed", signal: "traces" })),
                    ),
                  ]),
                ),
              ),
            ),
          )
        : Tracer.nativeTracer;

    return Tracer.make({
      span: (options) => {
        const span = backend.span({ ...options, sampled: this.sampled && this.spans++ < 256 });

        if (!span.sampled && this.sampled) this.droppedSpans++;
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          if (this.env.SENTRY_DSN && span.sampled && span.status._tag !== "Ended")
            this.sentrySpans.push(sentrySpan(span, this.root, time, Exit.isFailure(exit)));
          end(time, Exit.isFailure(exit) ? Exit.fail("operation_failed") : Exit.void);
        };

        const attribute = span.attribute.bind(span);
        span.attribute = (key, value) => {
          if (fieldNames.has(key)) attribute(key, value);
        };

        // Events can otherwise carry raw dependency errors; use classified outcome attributes instead.
        span.event = () => {};

        return span;
      },
    });
  }

  /** Runs an Effect under this request's observation and root; preserves its failure channel. */
  run<A, E>(effect: Effect.Effect<A, E>, tracer: Tracer.Tracer, signal?: AbortSignal) {
    return Effect.runPromise(
      effect.pipe(
        Effect.provideService(CurrentObservation, this),
        Effect.withTracer(tracer),
        Effect.withParentSpan(this.root),
      ),
      { signal },
    );
  }

  /** Times a named dependency step without exporting its thrown error; rethrows to the caller. */
  async step<A>(name: string, run: () => Promise<A>, tracer: Tracer.Tracer): Promise<A> {
    const span = tracer.span({
      name,
      kind: "internal",
      root: false,
      parent: Option.some(this.root),
      annotations: Context.empty(),
      links: [],
      startTime: nanos(),
      sampled: this.sampled,
    });

    try {
      const value = await run();
      span.end(nanos(), Exit.void);

      return value;
    } catch (error) {
      span.end(nanos(), Exit.fail("dependency_failure"));
      throw error;
    }
  }

  /** Ends the root and buffers the request summary; call once after handler completion. */
  finish(status: number) {
    this.root.attribute("status", status);
    this.root.attribute("outcome", status >= 500 ? "error" : status >= 400 ? "rejected" : "success");
    this.root.end(nanos(), status >= 500 ? Exit.fail("request_failed") : Exit.void);
    this.event(this.method === "CRON" ? "scheduled_run" : "server_request", {
      operation: this.operation,
      method: this.method,
      status,
      outcome: status >= 500 ? "error" : status >= 400 ? "rejected" : "success",
      durationMs: performance.now() - this.started,
      sampleRate: this.sampleRate,
      sampled: this.sampled,
      droppedSpans: this.droppedSpans,
      droppedEvents: this.droppedEvents,
    });
  }

  /** Best-effort exports the buffered events with a two-second deadline; never fails and logs only sanitized failures. */
  exportEvents() {
    const { AXIOM_TOKEN: token, AXIOM_EVENTS_DATASET: dataset } = this.env;

    if (!token || !dataset) return Effect.void;

    const url = `${axiomBase(this.env)}/v1/ingest/${encodeURIComponent(dataset)}`;
    const events = this.events;

    const warn = (fields: Fields = {}) =>
      Effect.sync(() =>
        console.warn(JSON.stringify({ event: "telemetry_export_failed", signal: "events", ...fields })),
      );

    return Effect.gen(function* () {
      // The scope cancels any response body this export does not read.
      const client = (yield* HttpClient.HttpClient).pipe(HttpClient.withScope);

      const response = yield* client.execute(
        HttpClientRequest.post(url).pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.bodyText(JSON.stringify(events), "application/json"),
        ),
      );

      if (response.status < 200 || response.status >= 300) return yield* warn({ status: response.status });

      const result = yield* HttpClientResponse.schemaBodyJson(Schema.Struct({ failed: Schema.Number }))(
        response,
      );

      if (result.failed) yield* warn({ failed: result.failed });
    }).pipe(
      Effect.scoped,
      Effect.timeout("2 seconds"),
      // Transport, timeout and decoding failures are reported without their private causes.
      Effect.catch(() => warn()),
      privateHttp,
    );
  }
}

/**
 * Runs outgoing HTTP without client spans or trace headers, which would export URLs and headers and leak trace
 * IDs to third parties, and without following redirects, so callers see and revalidate every hop.
 */
export const privateHttp = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
  );

/** Request-local Effect reference; absent outside an observed request. */
export const CurrentObservation = Context.Reference<Observation | undefined>("hearth/Observation", {
  defaultValue: () => undefined,
});

/**
 * Runs work past the response within `waitUntil`, under the current request's observation and span, so its events
 * and spans export with the request's. The work is never interrupted by the request; its failures are its own to
 * record. Without an execution context it does not run.
 */
export const background = Effect.fnUntraced(function* (
  ctx: ExecutionContext | undefined,
  work: Effect.Effect<unknown, unknown>,
) {
  if (!ctx) return;

  const done = Effect.runPromiseWith(yield* Effect.context<never>())(
    work.pipe(
      Effect.tapCause((cause) => {
        const error = Cause.squash(cause);

        return Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : record(
              "background_failure",
              { outcome: "error", reason: "background_error" },
              error instanceof Error ? error : undefined,
            );
      }),
      Effect.ignore,
    ),
  );

  (yield* CurrentObservation)?.background.push(done);
  ctx.waitUntil(done);
});

/** Records application-owned measurements and annotates the active span without logging causes. */
export const record = Effect.fnUntraced(function* (event: string, fields: Fields, error?: Error) {
  const observation = yield* CurrentObservation;
  observation?.event(event, fields, error);
  yield* Effect.annotateCurrentSpan(fields);
});

/** Wraps one request with correlation headers and bounded exports, using waitUntil when available. */
export async function observedFetch(
  request: Request,
  env: TelemetryEnv,
  ctx: ExecutionContext | undefined,
  service: string,
  operation: string,
  run: (observation: Observation, tracer: Tracer.Tracer) => Promise<Response>,
) {
  const supplied = request.headers.get("X-Hearth-Operation-Id") ?? "";

  const operationId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(supplied)
    ? supplied
    : crypto.randomUUID();

  const observation = new Observation(
    service,
    env,
    operation,
    ["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"].includes(request.method)
      ? request.method
      : "OTHER",
    operationId,
  );

  return observed(observation, ctx, async (tracer) => {
    try {
      const response = await run(observation, tracer);
      const headers = new Headers(response.headers);
      headers.set("X-Hearth-Request-Id", observation.requestId);
      headers.set("X-Hearth-Trace-Id", observation.traceId);
      headers.set("X-Hearth-Telemetry", env.AXIOM_TOKEN && env.AXIOM_EVENTS_DATASET ? "1" : "0");

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    } finally {
      observation.aborted = request.signal.aborted;
    }
  });
}

/** Retry work has no HTTP request, but its handled failures still need an observation. */
export function observedDelivery(env: TelemetryEnv, work: Effect.Effect<void>) {
  if (!env.SENTRY_DSN) return Effect.runPromise(work);

  // The minute timer is not an HTTP request. Keep it out of Axiom's request counts and idle traces.
  const observation = new Observation(
    "hearth-mcp",
    { ...env, AXIOM_TOKEN: "" },
    "events.deliver",
    "CRON",
    crypto.randomUUID(),
  );

  return observed(observation, undefined, (tracer) => observation.run(work, tracer));
}

async function observed<A extends Response | void>(
  observation: Observation,
  ctx: ExecutionContext | undefined,
  run: (tracer: Tracer.Tracer) => Promise<A>,
) {
  const scope = await Effect.runPromise(Scope.make());
  let tracer: Tracer.Tracer;

  try {
    tracer = await observation.tracer(scope);
  } catch {
    tracer = Tracer.nativeTracer;
    console.warn(JSON.stringify({ event: "telemetry_setup_failed" }));
  }

  // Root IDs are application-generated, not trusted incoming trace context.
  observation.root = tracer.span({
    name: observation.root.name,
    kind: "server",
    root: true,
    parent: Option.none(),
    annotations: Context.empty(),
    links: [],
    startTime: nanos(),
    sampled: observation.sampled,
  });
  observation.root.attribute("operation", observation.operation);
  observation.root.attribute("method", observation.method);
  observation.root.attribute("requestId", observation.requestId);
  observation.root.attribute("operationId", observation.operationId);
  let status = 500;

  try {
    const response = await run(tracer);
    status = response instanceof Response ? response.status : 200;

    return response;
  } catch (error) {
    observation.event(
      "uncaught_failure",
      { reason: "internal_error", outcome: "error" },
      error instanceof Error ? error : undefined,
    );
    throw error;
  } finally {
    observation.finish(status);

    // Background work exports with the request, but never holds its telemetry past `waitUntil`'s 30 seconds.
    let timer: ReturnType<typeof setTimeout> | undefined;

    const settled = Promise.race([
      Promise.allSettled(observation.background),
      new Promise((resolve) => (timer = setTimeout(resolve, 25_000))),
    ]).finally(() => clearTimeout(timer));

    const flush = settled
      .then(() =>
        Promise.all([
          Effect.runPromise(observation.exportEvents()),
          Effect.runPromise(Scope.close(scope, Exit.void)),
          observation.env.SENTRY_DSN &&
            Effect.runPromise(exportSentry(observation).pipe(privateHttp)).catch(() => {
              console.warn(JSON.stringify({ event: "telemetry_export_failed", signal: "sentry" }));
            }),
        ]),
      )
      .then(() => undefined)
      .catch(() => {
        console.warn(JSON.stringify({ event: "telemetry_export_failed", signal: "traces" }));
      });

    if (ctx) ctx.waitUntil(flush);
    else await flush;
  }
}
