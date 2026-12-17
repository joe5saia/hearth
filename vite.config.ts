import { defineConfig, type Plugin } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { DevToolsVite } from "@effect/ui-devtools/node";
import { execFileSync } from "node:child_process";
import { sentryMaps } from "./tools/sentry-maps.ts";

/**
 * `dev:built` portals: when HEARTH_PORTAL_DEVICE is set, page loads without `?device=` redirect to
 * add it, so each portal shows one UI family in any browser. API requests and assets pass through.
 */
function portalDevice(): Plugin {
  return {
    name: "hearth-portal-device",
    configurePreviewServer(server) {
      const device = process.env.HEARTH_PORTAL_DEVICE;

      if (!device) return;
      server.middlewares.use((request, response, next) => {
        const url = new URL(request.url ?? "/", "http://portal");

        if (
          request.method !== "GET" ||
          url.searchParams.has("device") ||
          !request.headers.accept?.includes("text/html")
        )
          return next();
        url.searchParams.set("device", device);
        // Browsers keep the `#` route across a redirect whose location has none.
        response.writeHead(302, { location: `${url.pathname}${url.search}` }).end();
      });
    },
  };
}

/** Uses Cloudflare only for isolated Preview builds; MCP builds exclude website assets. */
export default defineConfig(({ mode }) => ({
  ...((mode === "sentry-smoke" || (mode === "production" && process.env.SENTRY_WEB_DSN)) && {
    build: {
      sourcemap: "hidden",
      rolldownOptions: { output: sentryMaps("browser", mode === "sentry-smoke") },
    },
  }),
  define: {
    "import.meta.env.HEARTH_SENTRY_DSN": JSON.stringify(
      mode === "sentry-smoke"
        ? "https://local@sentry.test/1"
        : mode === "production"
          ? (process.env.SENTRY_WEB_DSN ?? "")
          : "",
    ),
    "import.meta.env.HEARTH_BUILD_VERSION": JSON.stringify(
      process.env.GITHUB_SHA ??
        process.env.TELEMETRY_VERSION ??
        execFileSync("git", ["describe", "--always", "--dirty"], { encoding: "utf8" }).trim(),
    ),
  },
  plugins: [
    // `vite dev` only: Effect UI's inspector overlay, hot state, and the agents' MCP server on 4774.
    DevToolsVite.plugin(),
    portalDevice(),
    ...(["cf-preview", "cf-mcp-preview"].includes(mode) ? [cloudflare({ types: { generate: false } })] : []),
  ],
  publicDir: mode === "cf-mcp-preview" ? false : "public",
  ...(mode === "cf-mcp-preview" && {
    builder: {
      /** Builds only Worker environments so MCP packaging never uploads the website. */
      async buildApp(builder) {
        for (const [name, environment] of Object.entries(builder.environments)) {
          if (name !== "client") await builder.build(environment);
          // The Cloudflare plugin's post-order buildApp builds any unbuilt client with index.html.
          else environment.isBuilt = true;
        }
      },
    },
  }),
  server: {
    host: "0.0.0.0",
    port: 5173,
    strictPort: true,
    allowedHosts: [".onamp.dev", "localhost"],
    proxy: { "/api": "http://127.0.0.1:8787", "/photos/upload-": "http://127.0.0.1:8787" },
  },
}));
