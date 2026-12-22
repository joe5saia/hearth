import OAuthProvider, {
  type OAuthHelpers,
  type OAuthResourceContext,
  OAuthError,
  AuthorizationError,
  insufficientScope,
} from "@cloudflare/workers-oauth-provider";
import { Effect, Option } from "effect";
import { verifyAccess, verifyAmpIdentity } from "./access";
import { recipeMcp } from "./mcp";
import { expireCookingTimers } from "./cooking";
import {
  COOKING_DAY_CHANGED,
  cookingEventsEnabled,
  deliverEvents,
  pruneCookingSubscriptions,
  SUPPORT_MESSAGE,
} from "./events";
import { ticketMessage } from "./marcus-actions";
import { bookkeeping, Storage } from "./storage";
import { consentPage } from "./mcp-consent";
import {
  background,
  observedDelivery,
  observedFetch,
  record,
  type Observation,
  type TelemetryEnv,
} from "./observability";

/** Current MCP Worker bindings; OAuth persistence and household storage belong to this environment. */
export interface McpEnv extends TelemetryEnv {
  DB: D1Database;
  AI?: Ai;
  OAUTH_KV: KVNamespace;
  MCP_ORIGIN: string;
  ACCESS_AUD: string;
  PREVIEW_CLIENT_ID?: string;
  FEEDBACK_WEBHOOK_URL?: string;
  FEEDBACK_SIGNING_KEY?: string;
  /** The only OAuth client ID (Marcus's client metadata URL) that may hold the `support` scope. */
  SUPPORT_CLIENT_ID?: string;
  /** Comma-separated webhook URLs `events/subscribe` accepts; no other URL can receive deliveries. */
  EVENTS_WEBHOOK_URLS?: string;
  /**
   * Comma-separated https URL prefixes of an agent harness's webhook route. Set, `recipes` grants may
   * subscribe to `cooking_day.changed` with a callback under one of them; unset, they are refused Events.
   */
  COOKING_WEBHOOK_PREFIXES?: string;
  /**
   * Comma-separated Amp user IDs whose threads may use `/amp/mcp` with Amp workload identity instead of OAuth, with
   * the access of a `recipes` grant. Unset, `/amp/mcp` refuses everyone.
   */
  AMP_USER_IDS?: string;
  MARCUS_HOOKS_ACCESS_CLIENT_ID?: SecretsStoreSecret;
  MARCUS_HOOKS_ACCESS_CLIENT_SECRET?: SecretsStoreSecret;
}

/** Refuses `support` to any client but Marcus's; Marcus may hold it with or without `recipes`. */
function supportGrantProblem(env: McpEnv, clientId: string, scope: readonly string[]) {
  if (!scope.includes("support")) return undefined;

  if (!env.SUPPORT_CLIENT_ID || clientId !== env.SUPPORT_CLIENT_ID)
    return "Only Marcus can be granted household support access.";

  return undefined;
}

/** IDs of this person's grants to Marcus's client, which a new consent replaces. */
async function marcusGrants(oauth: OAuthHelpers, env: McpEnv, userId: string, clientId: string) {
  const ids: string[] = [];

  if (!env.SUPPORT_CLIENT_ID || clientId !== env.SUPPORT_CLIENT_ID) return ids;

  for (let cursor: string | undefined, first = true; first || cursor; first = false) {
    const page = await oauth.listUserGrants(userId, cursor ? { cursor } : {});
    ids.push(
      ...page.items.filter((grant) => grant.clientId === env.SUPPORT_CLIENT_ID).map((grant) => grant.id),
    );
    cursor = page.cursor;
  }

  return ids;
}

const household = ["joe5saia@gmail.com", "shannonnitroy@gmail.com"];

/** The consenting person's stable subject: a household member, or this Preview's own service identity. */
const consentSubject = Effect.fn("auth.mcpConsent")(function* (request: Request, env: McpEnv) {
  const claims = yield* verifyAccess(request.headers.get("Cf-Access-Jwt-Assertion"), env.ACCESS_AUD);

  if (claims.common_name !== undefined || !claims.sub)
    return env.PREVIEW_CLIENT_ID && claims.common_name === env.PREVIEW_CLIENT_ID
      ? Option.some(`preview-${env.PREVIEW_CLIENT_ID}`)
      : Option.none();

  return household.includes(String(claims.email)) ? Option.some(claims.sub) : Option.none();
});

async function authorize(
  request: Request,
  env: McpEnv & { OAUTH_PROVIDER: OAuthHelpers },
  observation: Observation,
) {
  if (new URL(request.url).pathname !== "/authorize") return new Response("Not found", { status: 404 });

  const consenting = await Effect.runPromise(
    consentSubject(request, env).pipe(
      Effect.orElseSucceed((error) => {
        if (error.code === "KeySetUnavailable" || error.reason === "missing_audience")
          observation.event(
            "access_unavailable",
            { reason: error.code ?? error.reason, outcome: "error" },
            error,
          );

        return Option.none<string>();
      }),
    ),
  );

  if (Option.isNone(consenting)) return new Response("Household sign-in required.", { status: 403 });
  const subject = consenting.value;

  const oauth = env.OAUTH_PROVIDER;

  try {
    if (request.method === "GET") {
      const auth = await oauth.parseAuthRequest(request);
      const problem = supportGrantProblem(env, auth.clientId, auth.scope);

      if (problem) return new Response(problem, { status: 403, headers: { "Cache-Control": "no-store" } });
      const details = await oauth.describeConsent(auth);
      const consent = await oauth.beginConsent(auth);
      consent.headers.set("Content-Type", "text/html; charset=utf-8");

      return new Response(consentPage(details, consent.handle), { headers: consent.headers });
    }

    if (request.method === "POST") {
      const form = await request.formData();
      const handle = String(form.get("handle") ?? "");

      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(request, handle);

        return new Response(null, { status: 302, headers: denied.headers });
      }

      const approved = await oauth.approveConsent(request, handle, {
        scope: form.getAll("scope").map(String),
      });

      const problem = supportGrantProblem(env, approved.request.clientId, approved.request.scope);

      if (problem) return new Response(problem, { status: 403, headers: { "Cache-Control": "no-store" } });

      // Marcus holds one grant per person: a step-up or opt-out replaces the earlier ones, so a
      // dropped scope stops working on refresh too.
      const replaced = await marcusGrants(oauth, env, subject, approved.request.clientId);

      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: subject,
        metadata: {},
        scope: approved.request.scope,
        props: {},
      });

      for (const id of replaced) await oauth.revokeGrant(id, subject);

      // Marcus's new grant replaced the earlier ones, so the subscriptions its scope no longer covers end here
      // and their pending deliveries go with them: support messages without support, cooking days without recipes.
      if (approved.request.clientId === env.SUPPORT_CLIENT_ID)
        for (const [scope, name] of [
          ["support", SUPPORT_MESSAGE],
          ["recipes", COOKING_DAY_CHANGED],
        ] as const)
          if (!approved.request.scope.includes(scope)) {
            const db = new Storage(env.DB);
            await bookkeeping(db, {
              replay: "subscription",
              statement: db
                .prepare("DELETE FROM event_subscriptions WHERE principal=? AND name=?")
                .bind(`${approved.request.clientId} ${subject}`, name),
            });
          }

      approved.headers.set("Location", redirectTo);

      return new Response(null, { status: 302, headers: approved.headers });
    }

    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  } catch (error) {
    const clientError = error instanceof OAuthError || error instanceof AuthorizationError;

    if (!clientError)
      observation.event(
        "oauth_exception",
        { reason: "internal_error", outcome: "error" },
        error instanceof Error ? error : undefined,
      );

    return new Response(clientError ? error.message : "Authorization could not be completed. Start again.", {
      status: clientError ? 400 : 500,
      headers: { "Cache-Control": "no-store" },
    });
  }
}

/** Compose OAuth and MCP per request without retaining bindings or execution contexts. */
export default {
  /** Reject foreign origins before OAuth dispatch; only scoped tokens reach household tools. */
  async fetch(request: Request, env: McpEnv, ctx: ExecutionContext) {
    const path = new URL(request.url).pathname;

    const operation = [
      "/mcp",
      "/amp/mcp",
      "/authorize",
      "/oauth/token",
      "/oauth/register",
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-protected-resource/mcp",
    ].includes(path)
      ? path.slice(1)
      : "unknown";

    return observedFetch(request, env, ctx, "hearth-mcp", operation, async (observation, tracer) => {
      if (new URL(request.url).origin !== env.MCP_ORIGIN)
        return new Response("Unknown origin", { status: 421 });

      // An Amp thread signs in with its owner's workload identity, which Amp mints per call for this origin, so a
      // plugin can subscribe to a cooking day and the thread's own Hearth tools share its principal.
      if (path === "/amp/mcp") {
        const token = request.headers.get("Authorization")?.match(/^Bearer (\S+)$/i)?.[1];

        const identity = await observation.run(
          verifyAmpIdentity(token, env.MCP_ORIGIN, env.AMP_USER_IDS).pipe(
            Effect.tapError((error) =>
              Effect.sync(() =>
                observation.event("amp_identity_denied", {
                  reason: error.code ?? error.reason,
                  outcome: error.code === "KeySetUnavailable" ? "error" : "rejected",
                }),
              ),
            ),
            Effect.option,
          ),
          tracer,
        );

        if (Option.isNone(identity))
          return Response.json(
            { error: "invalid_token" },
            { status: 401, headers: { "WWW-Authenticate": "Bearer", "Cache-Control": "no-store" } },
          );

        const { userId, threadId, expiresAt } = identity.value;

        const delivered = () =>
          void observation.run(background(ctx, deliverEvents({ ...env, DB: new Storage(env.DB) })), tracer);

        const cooking = { principal: `amp ${userId} ${threadId}`, env, delivered };

        return recipeMcp(env.DB, env.AI, observation, tracer, ctx, env, {
          household: true,
          changed: delivered,
          ...(cookingEventsEnabled(env) && { cooking }),
        }).fetch(request, {
          authInfo: {
            token: token ?? "",
            clientId: `amp ${threadId}`,
            scopes: ["recipes"],
            ...(expiresAt !== undefined && { expiresAt }),
            resource: new URL(`${env.MCP_ORIGIN}/amp/mcp`),
          },
        });
      }

      const provider = new OAuthProvider<McpEnv>({
        apiRoute: "/mcp",
        apiHandler: {
          /** Enforce the household scope and forward provider-verified token metadata to MCP. */
          async fetch(request, env, context) {
            // SAFETY: OAuthProvider verifies tokens and injects auth, but types apiHandler's
            // context as ExecutionContext. tests/mcp.test.ts checks forged tokens and missing scopes.
            const auth = (context as OAuthResourceContext<unknown>).auth;

            const support =
              auth.scope.includes("support") &&
              supportGrantProblem(env, auth.clientId ?? "", auth.scope) === undefined;

            if (!auth.scope.includes("recipes") && !support) return insufficientScope(auth, ["recipes"]);

            const principal = `${auth.clientId ?? ""} ${auth.userId ?? ""}`;
            const header = request.headers.get("Hearth-Ticket-Message");
            // A support grant reaches household tools only through a household member's recent message.
            const db = new Storage(env.DB);
            const message = support && header !== null ? await ticketMessage(db, header) : undefined;

            if (support && header !== null && !message)
              return Response.json(
                { error: "Hearth-Ticket-Message must name a household message from the last 24 hours." },
                { status: 403, headers: { "Cache-Control": "no-store" } },
              );

            const delivered = () =>
              void observation.run(background(ctx, deliverEvents({ ...env, DB: db })), tracer);

            const events = { principal, env, delivered };

            return recipeMcp(env.DB, env.AI, observation, tracer, ctx, env, {
              ...(message && { ticket: { principal, message } }),
              household: auth.scope.includes("recipes") || message !== undefined,
              ...(support && { support: events }),
              // The grant's own scope, not a ticket message, opens a day's changes to its webhook.
              ...(auth.scope.includes("recipes") && cookingEventsEnabled(env) && { cooking: events }),
              changed: delivered,
            }).fetch(request, {
              authInfo: {
                token: auth.token,
                clientId: auth.clientId ?? "",
                scopes: auth.scope,
                ...(auth.expiresAt !== undefined && { expiresAt: auth.expiresAt }),
                resource: new URL(auth.audience),
              },
            });
          },
        },
        defaultHandler: {
          /** Gate browser consent with Access; OAuthProvider owns the consent transaction and cookies. */
          fetch: (request, env) =>
            observation.step(
              "oauth.consent",
              // SAFETY: OAuthProvider injects OAUTH_PROVIDER before dispatch, but its handler
              // Env type omits the binding. tests/mcp.test.ts exercises consent and CSRF rejection.
              () => authorize(request, env as McpEnv & { OAUTH_PROVIDER: OAuthHelpers }, observation),
              tracer,
            ),
        },
        authorizeEndpoint: "/authorize",
        tokenEndpoint: "/oauth/token",
        clientRegistrationEndpoint: "/oauth/register",
        scopesSupported: ["recipes", "support"],
        requiredScopes: ["recipes"],
        resourceMetadata: {
          resource: `${env.MCP_ORIGIN}/mcp`,
          authorization_servers: [env.MCP_ORIGIN],
        },
        clientIdMetadataDocumentEnabled: true,
      });

      const response = await observation.step(
        "oauth.dispatch",
        () => provider.fetch(request, env, ctx),
        tracer,
      );

      if (response.status >= 400)
        observation.event("oauth_failure", {
          operation,
          status: response.status,
          outcome: response.status >= 500 ? "error" : "rejected",
        });

      return response;
    });
  },

  /**
   * One run of the minute timer: ends linked cooking timers whose deadline passed, drops long-lapsed cooking
   * subscriptions, then sends due webhook deliveries; it never contacts a subscriber except to deliver. A timer
   * nobody is watching still ends within a minute of its deadline. A step that fails is recorded under its own
   * operation and retried by the next run, and deliveries that are already due still go out. Resolves to
   * whether the first two steps succeeded; a delivery that fails is recorded on its own row.
   */
  async scheduled(_controller: ScheduledController, env: McpEnv, _ctx: ExecutionContext) {
    let clean = true;

    const kept = <E extends Error & { readonly _tag: string }>(
      operation: string,
      step: Effect.Effect<unknown, E>,
    ) =>
      step.pipe(
        Effect.catch((error) => {
          clean = false;

          return record("delivery_failed", { operation, reason: error._tag, outcome: "error" }, error);
        }),
      );

    await observedDelivery(
      env,
      kept("cooking.expireTimers", expireCookingTimers(new Storage(env.DB))).pipe(
        Effect.andThen(kept("events.pruneCooking", pruneCookingSubscriptions(new Storage(env.DB)))),
        Effect.andThen(deliverEvents({ ...env, DB: new Storage(env.DB) })),
      ),
    );

    return clean;
  },
};
