import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { AlchemyContext } from "alchemy/AlchemyContext";
import * as Namespace from "alchemy/Namespace";
import { Effect, Layer, Redacted } from "effect";
import { workerRuntime } from "./cloudflare.config";
import { publicInstallPaths } from "./src/install-assets";
import { localImportFiles } from "./tools/production-data";
import { sentryMaps } from "./tools/sentry-maps";

// Secret bindings never enter the browser bundle. Missing credentials disable ingestion.
const telemetry = {
  AXIOM_TOKEN: Redacted.make(process.env.AXIOM_TOKEN ?? ""),
  AXIOM_TRACES_DATASET: process.env.AXIOM_TRACES_DATASET || "hearth-traces",
  AXIOM_EVENTS_DATASET: process.env.AXIOM_EVENTS_DATASET || "hearth-events",
  AXIOM_REGION: process.env.AXIOM_REGION || "us-east-1",
  TELEMETRY_ENVIRONMENT: "production",
  TELEMETRY_VERSION: process.env.GITHUB_SHA ?? process.env.TELEMETRY_VERSION ?? "unversioned",
  TELEMETRY_TRACE_SAMPLE_RATE: process.env.TELEMETRY_TRACE_SAMPLE_RATE || "1",
};

/** Owns production migrations and imports private seed files only into isolated development D1. */
export const Database = Cloudflare.D1.Database(
  "Database",
  Effect.gen(function* () {
    const { dev } = yield* AlchemyContext;

    // An empty fixture database imports no files.
    return dev
      ? { migrations: "./migrations", importFiles: (yield* Effect.promise(localImportFiles)) ?? [] }
      : { migrations: "./migrations" };
  }),
);

// Keep the existing top-level Google resource identity when sharing it with MCP.
const Google = Effect.gen(function* () {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    return yield* Effect.die(new Error("Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET before deploying."));
  }

  return yield* Cloudflare.Access.IdentityProvider("Google", {
    name: "Hearth Google",
    type: "google",
    config: { clientId, clientSecret },
  });
});

/** Composes local bindings or the production website with its existing household Access gate. */
export const Website = Cloudflare.Worker(
  "Website",
  Effect.gen(function* () {
    const { dev } = yield* AlchemyContext;

    let access: Cloudflare.Access.Application | undefined;
    let smoke: Cloudflare.Access.ServiceToken | undefined;

    if (!dev) {
      const google = yield* Google;

      smoke = yield* Cloudflare.Access.ServiceToken("SmokeTest", {
        name: "Hearth deployment smoke test",
        duration: "720h",
      });

      const googleId = google.identityProviderId;
      // Preserve the existing Website/Access resource and its audience tag.
      access = yield* Cloudflare.Access.Application("Access", {
        type: "self_hosted",
        name: "Hearth",
        sessionDuration: "168h",
        allowedIdps: [googleId],
        autoRedirectToIdentity: true,
        policies: [
          {
            name: "Deployment smoke test",
            decision: "non_identity",
            include: [{ serviceToken: smoke.serviceTokenId }],
          },
          {
            name: "Household",
            decision: "allow",
            include: [{ email: "joe5saia@gmail.com" }, { email: "shannonnitroy@gmail.com" }],
            require: [{ loginMethod: googleId }],
          },
        ],
      }).pipe(Namespace.push("Website"));

      // Path-specific Access takes precedence over the unchanged Worker-level gate.
      // Do not enroll the Worker in this application or add a bare hostname destination.
      yield* Cloudflare.Access.Application("InstallAssets", {
        type: "self_hosted",
        name: "Hearth installation assets",
        appLauncherVisible: false,
        destinations: publicInstallPaths.map((path) => ({
          type: "public" as const,
          uri: `hearth.joesaia.trade${path}`,
        })),
        policies: [{ name: "Public installation files", decision: "bypass", include: [{ everyone: {} }] }],
      }).pipe(Namespace.push("Website"));
    }

    const env = {
      DB: Database,
      LOCAL_DEV: dev ? "true" : "false",
      ACCESS_AUD: access?.aud ?? "",
      SMOKE_CLIENT_ID: smoke?.clientId ?? "",
    } as const;

    return {
      main: workerRuntime.main,
      ...(!dev && process.env.SENTRY_WEB_DSN && { build: { output: sentryMaps("website") } }),
      // Production only: the household Access gate and the public domain.
      ...(access && { access, domain: "hearth.joesaia.trade" }),
      compatibility: {
        date: workerRuntime.compatibilityDate,
        flags: ["global_fetch_strictly_public"],
      },
      dev: { port: Number(process.env.HEARTH_DEV_PORT ?? 8787) },
      // The local Worker indexes asset names at startup. Other builds must not replace its files.
      assets:
        dev && process.env.HEARTH_EMPTY_DB === "1"
          ? { ...workerRuntime.assets, directory: "./.amp/in/fixture/dist" }
          : workerRuntime.assets,
      env: dev
        ? {
            ...env,
            FEEDBACK_WEBHOOK_URL: Redacted.make(process.env.FEEDBACK_WEBHOOK_URL ?? ""),
            FEEDBACK_SIGNING_KEY: Redacted.make(process.env.FEEDBACK_SIGNING_KEY ?? ""),
          }
        : {
            ...env,
            ...telemetry,
            SENTRY_DSN: process.env.SENTRY_WEB_DSN ?? "",
            ...hooksToken(),
            COOKING_WEBHOOK_PREFIXES: workerRuntime.cookingWebhookPrefixes,
            AI: Cloudflare.Workers.AI(),
          },
    } as const;
  }),
);

/** InferEnv retains common local/cloud bindings; AI is available only in cloud deployments. */
export type WebsiteEnv = Cloudflare.InferEnv<typeof Website> & { AI?: Ai };

/** Callback URLs Hearth delivers MCP Events to; `events/subscribe` refuses any other URL. */
const marcusHooks = "https://marcus-hooks.joesaia.trade/hooks/mcp-events/hearth";

/** Marcus's OAuth client metadata URL, the only client that may hold the `support` scope. */
const marcusClientId = "https://marcus-kittenserver-oauth.joe-9a0.workers.dev/mcp/oauth/client.json";

// Access service token for marcus-hooks; its values live only in the account's Secrets Store.
const hooksToken = () => {
  const store = Cloudflare.SecretsStore.Store.lookup({ name: "default_secrets_store" });

  return {
    EVENTS_WEBHOOK_URLS: marcusHooks,
    SUPPORT_CLIENT_ID: marcusClientId,
    MARCUS_HOOKS_ACCESS_CLIENT_ID: Cloudflare.SecretsStore.Secret.lookup({
      storeId: store.storeId,
      name: "MARCUS_HOOKS_ACCESS_CLIENT_ID",
    }),
    MARCUS_HOOKS_ACCESS_CLIENT_SECRET: Cloudflare.SecretsStore.Secret.lookup({
      storeId: store.storeId,
      name: "MARCUS_HOOKS_ACCESS_CLIENT_SECRET",
    }),
  };
};

/** OAuth persistence shared by the production MCP Worker, not by disposable Previews. */
export const McpOAuth = Cloudflare.KV.Namespace("McpOAuth");

/** Composes the MCP Worker with Access on /authorize only, preserving public protocol routes. */
export const Mcp = Cloudflare.Worker(
  "Mcp",
  Effect.gen(function* () {
    const google = yield* Google;
    const hostname = "hearth-mcp.joesaia.trade";

    const access = yield* Cloudflare.Access.Application("McpAccess", {
      type: "self_hosted",
      name: "Hearth MCP authorization",
      domain: `${hostname}/authorize`,
      sessionDuration: "168h",
      allowedIdps: [google.identityProviderId],
      autoRedirectToIdentity: true,
      appLauncherVisible: false,
      policies: [
        {
          name: "Household",
          decision: "allow",
          include: [{ email: "joe5saia@gmail.com" }, { email: "shannonnitroy@gmail.com" }],
          require: [{ loginMethod: google.identityProviderId }],
        },
      ],
    });

    return {
      main: "src/mcp-worker.ts",
      ...(process.env.SENTRY_MCP_DSN && { build: { output: sentryMaps("mcp") } }),
      domain: hostname,
      workersDev: false,
      // Retries webhook deliveries that failed or were never sent after a write.
      crons: ["* * * * *"],
      compatibility: {
        date: workerRuntime.compatibilityDate,
        flags: ["nodejs_compat", "global_fetch_strictly_public"],
      },
      // No Worker `access` enrollment: only /authorize belongs behind Access.
      env: {
        ...telemetry,
        SENTRY_DSN: process.env.SENTRY_MCP_DSN ?? "",
        DB: Database,
        AI: Cloudflare.Workers.AI(),
        OAUTH_KV: McpOAuth,
        MCP_ORIGIN: `https://${hostname}`,
        ACCESS_AUD: access.aud,
        ...hooksToken(),
        // Joe's Amp account: its threads sign in to /amp/mcp with Amp workload identity, as a `recipes` grant.
        AMP_USER_IDS: "user_01JT10C8QGGPETCT6FTHWJ524K",
        // Amp plugin webhooks, so a `recipes` grant may watch a cooking day from an Amp thread.
        COOKING_WEBHOOK_PREFIXES: workerRuntime.cookingWebhookPrefixes,
      },
    } as const;
  }),
);

/**
 * Hearth's only state store, pinned to its account. Not shared with other projects, so an
 * Alchemy bump may upgrade it. The old shared `alchemy-state-store` was retired on 2026-12-07.
 */
const remoteState = Cloudflare.state({
  workerName: "hearth-state",
  accountId: "9a0a3a6cd60ff88c05b497a3c9809757",
});

/** Owns production resources and remote state; dev uses local state and omits MCP provisioning. */
export default Alchemy.Stack(
  "hearth",
  {
    providers: Cloudflare.providers(),
    state: Layer.unwrap(Effect.map(AlchemyContext, ({ dev }) => (dev ? Alchemy.localState() : remoteState))),
  },
  Effect.gen(function* () {
    const { dev } = yield* AlchemyContext;
    const website = yield* Website;

    if (!dev) {
      // Cloudflare owns these values; code deployments inherit without reading or clearing them.
      yield* website.bind`feedback-secrets`({
        bindings: [
          { type: "inherit", name: "FEEDBACK_WEBHOOK_URL" },
          { type: "inherit", name: "FEEDBACK_SIGNING_KEY" },
        ],
      });
    }

    const mcp = dev ? undefined : yield* Mcp;

    // The MCP feedback tool delivers through the same intake; values are provisioned per Worker.
    if (mcp)
      yield* mcp.bind`feedback-secrets`({
        bindings: [
          { type: "inherit", name: "FEEDBACK_WEBHOOK_URL" },
          { type: "inherit", name: "FEEDBACK_SIGNING_KEY" },
        ],
      });

    return { url: website.url, mcp: mcp ? "https://hearth-mcp.joesaia.trade/mcp" : undefined };
  }),
);
