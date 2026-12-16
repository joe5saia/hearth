import { Effect, Option, Schema, Tracer } from "effect";
import { createRemoteJWKSet, errors, jwtVerify } from "jose";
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

const accessIssuer = "https://saiaai.cloudflareaccess.com";

const accessKeys = createRemoteJWKSet(new URL(`${accessIssuer}/cdn-cgi/access/certs`));

// A resource bound, not a global/user quota: every isolate has its own window.
let telemetryWindow = 0;

let telemetryBatches = 0;

async function browserTelemetry(request: Request, observation: Observation, local: boolean) {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const origin = request.headers.get("Origin");
  const sameOrigin = origin === new URL(request.url).origin;
  const localOrigin = local && (origin === "http://localhost:5173" || origin === "http://127.0.0.1:5173");

  if (!sameOrigin && !localOrigin) return new Response(null, { status: 403 });

  if (!observation.env.AXIOM_TOKEN || !observation.env.AXIOM_EVENTS_DATASET)
    return new Response(null, { status: 204 });
  const window = Math.floor(Date.now() / 60000);

  if (window !== telemetryWindow) {
    telemetryWindow = window;
    telemetryBatches = 0;
  }

  if (++telemetryBatches > 120) return new Response(null, { status: 429, headers: { "Retry-After": "60" } });
  const reader = request.body?.getReader();

  if (!reader) return new Response(null, { status: 400 });
  let bytes = 0;
  const decoder = new TextDecoder();
  let body = "";

  try {
    while (true) {
      const chunk = await reader.read();

      if (chunk.done) break;
      bytes += chunk.value.byteLength;

      if (bytes > 16384) {
        await reader.cancel();

        return new Response(null, { status: 413 });
      }

      body += decoder.decode(chunk.value, { stream: true });
    }

    body += decoder.decode();

    const events = Schema.decodeUnknownSync(BrowserBatchSchema, { onExcessProperty: "error" })(
      JSON.parse(body),
    );

    for (const { event, ...fields } of events) observation.event(event, fields);

    return new Response(null, { status: 204 });
  } catch {
    return new Response(null, { status: 400 });
  } finally {
    reader.releaseLock();
  }
}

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

        // Static Assets' internal router does not forward ctx.access. Verify the
        // signed assertion instead, including this application's audience tag.
        if (env.LOCAL_DEV !== "true") {
          const token = request.headers.get("Cf-Access-Jwt-Assertion");
          let reason = "missing_assertion";

          try {
            if (!token) throw new Error("Missing Access assertion.");
            reason = "missing_audience";

            if (!env.ACCESS_AUD) throw new Error("Missing Access audience.");
            reason = "verification_failed";

            const { payload } = await observation.step(
              "auth.access",
              () =>
                jwtVerify(token, accessKeys, {
                  issuer: accessIssuer,
                  audience: env.ACCESS_AUD,
                  algorithms: ["RS256"],
                  requiredClaims: ["exp", "sub"],
                }),
              tracer,
            );

            // The production smoke identity stays read-only. Only native Previews
            // bind a separate service identity allowed to mutate their isolated D1.
            if (payload.common_name !== undefined || payload.sub === "") {
              if (env.SMOKE_CLIENT_ID && payload.common_name === env.SMOKE_CLIENT_ID) {
                if (!["GET", "HEAD"].includes(request.method)) {
                  return Response.json({ error: "Smoke-test access is read-only." }, { status: 403 });
                }
              } else if (!env.PREVIEW_CLIENT_ID || payload.common_name !== env.PREVIEW_CLIENT_ID) {
                reason = "unrecognized_service_identity";
                throw new Error("Unrecognized service identity.");
              }
            } else {
              // Only signed household claims; never browser identity headers or service identities.
              const subject = Option.getOrUndefined(
                Schema.decodeUnknownOption(FeedbackIdentitySchema.fields.subject)(payload.sub),
              );

              if (subject !== undefined) {
                identity = {
                  source: "cloudflare-access",
                  subject,
                  email: Option.getOrUndefined(
                    Schema.decodeUnknownOption(FeedbackIdentitySchema.fields.email)(payload.email),
                  ),
                  name: Option.getOrUndefined(
                    Schema.decodeUnknownOption(FeedbackIdentitySchema.fields.name)(payload.name),
                  ),
                };
              }
            }
          } catch (error) {
            // Never log assertions, claims, cookies, credentials, or raw exceptions.
            // Keep dependency failures distinguishable from missing/invalid identity.
            const ray = request.headers.get("Cf-Ray");
            observation.event("auth_failure", { reason, outcome: "rejected" });
            console.warn(
              JSON.stringify({
                event: "access_verification_failed",
                reason,
                code:
                  error instanceof errors.JOSEError
                    ? error.code
                    : error instanceof TypeError
                      ? "TypeError"
                      : null,
                assertionPresent: !!token,
                audienceConfigured: !!env.ACCESS_AUD,
                jwksFresh: accessKeys.fresh,
                cfRay: ray && /^[a-f0-9]{16}-[A-Z]{3}$/.test(ray) ? ray : null,
              }),
            );

            return new Response("Cloudflare Access sign-in is required.", {
              status: 403,
              headers: { "Cache-Control": "no-store" },
            });
          }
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
          !request.headers.get("content-type")?.startsWith("application/json")
        ) {
          return Response.json({ error: "Use application/json." }, { status: 415 });
        }

        if (new URL(request.url).pathname === "/api/telemetry")
          return browserTelemetry(request, observation, env.LOCAL_DEV === "true");

        if (new URL(request.url).pathname === "/api/feedback")
          return submitFeedback(request, env, {
            receivedAt,
            identity,
            environment: env.TELEMETRY_ENVIRONMENT ?? (env.LOCAL_DEV === "true" ? "local" : "production"),
            build: env.TELEMETRY_VERSION ?? "unversioned",
            correlation: {
              operationId: observation.operationId,
              requestId: observation.requestId,
              traceId: observation.traceId,
            },
          });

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
