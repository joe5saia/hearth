import { Effect, Option, Ref, Schema, Tracer } from "effect";
import { AccessDenied, verifyAccess } from "./access";
import { readBounded } from "./request-body";
import type { WebsiteEnv } from "../alchemy.run";
import { publicInstallPaths } from "./install-assets";
import { observedFetch, record, type Observation, type TelemetryEnv } from "./observability";
import { apiOperation, BrowserBatchSchema } from "./telemetry-contract";
import { failureStatus } from "./household-api";
import { publicFailure, serveHouseholdApi } from "./household-http";
import { submitFeedback, type FeedbackEnv } from "./feedback";
import { FeedbackIdentitySchema, type Feedback } from "./feedback-contract";
import { photoResponse } from "./photos";
import type { EventsEnv } from "./events";

/** Serves an uploaded photo; failures keep the household's `{ error }` response, and nothing is cached. */
async function photoApi(request: Request, db: D1Database, observation: Observation, tracer: Tracer.Tracer) {
  const response = await observation.run(
    photoResponse(db, request).pipe(
      Effect.catch((error) =>
        publicFailure(error).pipe(
          Effect.catch((failure) =>
            Effect.succeed(Response.json({ error: failure.error }, { status: failureStatus(failure) })),
          ),
        ),
      ),
      Effect.withSpan("api.operation", {}, { captureStackTrace: false }),
      Effect.catchCause(() =>
        record("api_failure", { reason: "internal_error", outcome: "error" }).pipe(
          Effect.as(
            Response.json(
              {
                error:
                  "We couldn’t complete this household request. Refresh to check the current state before retrying any changes. If this continues, report it with the request ID.",
              },
              { status: 500 },
            ),
          ),
        ),
      ),
    ),
    tracer,
    request.signal,
  );

  if (!response.headers.has("Cache-Control")) response.headers.set("Cache-Control", "no-store");

  return response;
}

// A resource bound, not a global/user quota: every isolate has its own window.
const telemetryWindow = Ref.makeUnsafe({ minute: 0, batches: 0 });

const decodeBatch = Schema.decodeUnknownEffect(Schema.fromJsonString(BrowserBatchSchema), {
  onExcessProperty: "error",
});

/** Accepts a bounded batch of browser events from this site into the request's observation. */
const browserTelemetry = Effect.fn("telemetry.browser")(function* (
  request: Request,
  observation: Observation,
  local: boolean,
) {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const origin = request.headers.get("Origin");
  const sameOrigin = origin === new URL(request.url).origin;
  const localOrigin = local && (origin === "http://localhost:5173" || origin === "http://127.0.0.1:5173");

  if (!sameOrigin && !localOrigin) return new Response(null, { status: 403 });

  if (!observation.env.AXIOM_TOKEN || !observation.env.AXIOM_EVENTS_DATASET)
    return new Response(null, { status: 204 });
  const minute = Math.floor(Date.now() / 60000);

  const batches = yield* Ref.modify(telemetryWindow, (window) => {
    const next = { minute, batches: window.minute === minute ? window.batches + 1 : 1 };

    return [next.batches, next] as const;
  });

  if (batches > 120) return new Response(null, { status: 429, headers: { "Retry-After": "60" } });

  return yield* readBounded(request, 16384).pipe(
    Effect.flatMap(decodeBatch),
    Effect.map((events) => {
      for (const { event, ...fields } of events) observation.event(event, fields);

      return new Response(null, { status: 204 });
    }),
    Effect.catchTag("BodyTooLarge", () => Effect.succeed(new Response(null, { status: 413 }))),
    Effect.catch(() => Effect.succeed(new Response(null, { status: 400 }))),
  );
});

type Env = WebsiteEnv & TelemetryEnv & FeedbackEnv & Omit<EventsEnv, "DB"> & { PREVIEW_CLIENT_ID?: string };

/**
 * Checks the signed Access assertion, since Static Assets' internal router does not forward ctx.access.
 * Returns the household member it names, `null` for an allowed service identity, or a response to send instead.
 */
const authenticate = Effect.fn("auth.website")(function* (
  request: Request,
  env: Env,
  observation: Observation,
) {
  const token = request.headers.get("Cf-Access-Jwt-Assertion");

  const verified = yield* verifyAccess(token, env.ACCESS_AUD).pipe(
    Effect.flatMap((claims) =>
      // Household members have a subject and no service name; only the smoke and Preview services may pass.
      (claims.common_name === undefined && claims.sub !== "") ||
      (env.SMOKE_CLIENT_ID && claims.common_name === env.SMOKE_CLIENT_ID) ||
      (env.PREVIEW_CLIENT_ID && claims.common_name === env.PREVIEW_CLIENT_ID)
        ? Effect.succeed(claims)
        : Effect.fail(new AccessDenied({ reason: "unrecognized_service_identity", code: null })),
    ),
    Effect.catchTag("AccessDenied", (denied) =>
      Effect.sync(() => {
        // Never log assertions, claims, cookies, credentials, or raw exceptions.
        // Keep dependency failures distinguishable from missing/invalid identity.
        const ray = request.headers.get("Cf-Ray");
        observation.event("auth_failure", { reason: denied.reason, outcome: "rejected" });
        console.warn(
          JSON.stringify({
            event: "access_verification_failed",
            reason: denied.reason,
            code: denied.code,
            assertionPresent: !!token,
            audienceConfigured: !!env.ACCESS_AUD,
            cfRay: ray && /^[a-f0-9]{16}-[A-Z]{3}$/.test(ray) ? ray : null,
          }),
        );

        return new Response("Cloudflare Access sign-in is required.", {
          status: 403,
          headers: { "Cache-Control": "no-store" },
        });
      }),
    ),
  );

  if (verified instanceof Response) return verified;

  // The production smoke identity stays read-only. Only native Previews
  // bind a separate service identity allowed to mutate their isolated D1.
  if (verified.common_name !== undefined || verified.sub === "") {
    if (
      env.SMOKE_CLIENT_ID &&
      verified.common_name === env.SMOKE_CLIENT_ID &&
      !["GET", "HEAD"].includes(request.method)
    )
      return Response.json({ error: "Smoke-test access is read-only." }, { status: 403 });

    return null;
  }

  // Only signed household claims; never browser identity headers or service identities.
  const subject = Option.getOrUndefined(
    Schema.decodeUnknownOption(FeedbackIdentitySchema.fields.subject)(verified.sub),
  );

  if (subject === undefined) return null;

  const identity: NonNullable<Feedback["delivery"]["identity"]> = {
    source: "cloudflare-access",
    subject,
    email: Option.getOrUndefined(
      Schema.decodeUnknownOption(FeedbackIdentitySchema.fields.email)(verified.email),
    ),
    name: Option.getOrUndefined(
      Schema.decodeUnknownOption(FeedbackIdentitySchema.fields.name)(verified.name),
    ),
  };

  return identity;
});

/** Website composition root: Access authentication precedes household and asset dispatch. */
export default {
  /** Allow only exact public install reads without Access; protect API writes against cross-site requests. */
  async fetch(
    request: Request,
    env: WebsiteEnv & TelemetryEnv & FeedbackEnv & Omit<EventsEnv, "DB"> & { PREVIEW_CLIENT_ID?: string },
    ctx?: ExecutionContext,
  ): Promise<Response> {
    const receivedAt = new Date().toISOString();

    return observedFetch(
      request,
      env,
      ctx,
      "hearth-web",
      apiOperation(new URL(request.url).pathname),
      /** Dispatch within the current request's observation and binding lifetime. */
      async (observation, tracer) => {
        let identity: Feedback["delivery"]["identity"] = null;

        // Home-screen installers may fetch these without the browser's Access session.
        // Access path rules also match descendants; only exact read-only files bypass JWT verification here.
        if (
          ["GET", "HEAD"].includes(request.method) &&
          publicInstallPaths.includes(new URL(request.url).pathname)
        ) {
          return env.ASSETS.fetch(request);
        }

        if (env.LOCAL_DEV !== "true") {
          const checked = await observation.run(
            authenticate(request, env, observation),
            tracer,
            request.signal,
          );

          if (checked instanceof Response) return checked;
          identity = checked;
        }

        if (
          request.headers.get("Sec-Fetch-Site") === "cross-site" &&
          !["GET", "HEAD"].includes(request.method)
        ) {
          return Response.json({ error: "Cross-site changes are not allowed." }, { status: 403 });
        }

        if (new URL(request.url).pathname.startsWith("/photos/upload-"))
          return photoApi(request, env.DB, observation, tracer);

        if (!new URL(request.url).pathname.startsWith("/api/")) return env.ASSETS.fetch(request);

        if (
          !["GET", "HEAD"].includes(request.method) &&
          // The media type itself, ignoring parameters such as charset, which is the one the API decodes.
          request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
        ) {
          return Response.json({ error: "Use application/json." }, { status: 415 });
        }

        if (new URL(request.url).pathname === "/api/telemetry")
          return observation.run(
            browserTelemetry(request, observation, env.LOCAL_DEV === "true"),
            tracer,
            request.signal,
          );

        if (new URL(request.url).pathname === "/api/feedback")
          return observation.run(
            submitFeedback(request, env, {
              receivedAt,
              identity,
              environment: env.TELEMETRY_ENVIRONMENT ?? (env.LOCAL_DEV === "true" ? "local" : "production"),
              build: env.TELEMETRY_VERSION ?? "unversioned",
              correlation: {
                operationId: observation.operationId,
                requestId: observation.requestId,
                traceId: observation.traceId,
              },
            }),
            tracer,
            request.signal,
          );

        // Local development has no Access identity; its single local person stands in for the household.
        const author =
          identity !== null
            ? { id: identity.subject, name: identity.name ?? identity.email ?? "Household member" }
            : env.LOCAL_DEV === "true"
              ? { id: "local", name: "You" }
              : null;

        return serveHouseholdApi(
          request,
          { db: env.DB, ai: env.AI, ctx, events: env, author },
          observation,
          tracer,
        );
      },
    );
  },
};
