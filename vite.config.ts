import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";
import { DevToolsVite } from "@effect/ui-devtools/node";
import { execFileSync } from "node:child_process";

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

// MIGRATION(effect-ui/cutover): `react()` stays until React is removed. Effect UI needs no Vite plugin for a
// client-only app; do not add `HtmlServerVite`, because server rendering is out of scope. Run `npx task
// benchmark:browser` before and after the switch to compare bundle size, load and frame timing.
/** Uses Cloudflare only for isolated Preview builds; MCP builds exclude website assets. */
export default defineConfig(({ mode }) => ({
  define: {
    "import.meta.env.HEARTH_BUILD_VERSION": JSON.stringify(
      process.env.GITHUB_SHA ??
        process.env.TELEMETRY_VERSION ??
        execFileSync("git", ["describe", "--always", "--dirty"], { encoding: "utf8" }).trim(),
    ),
  },
  plugins: [
    react(),
    // `vite dev` only: Effect UI's inspector overlay, hot state, and the agents' MCP server on 4774.
    DevToolsVite.plugin(),
    portalDevice(),
    ...(["cf-preview", "cf-mcp-preview"].includes(mode) ? [cloudflare({ types: { generate: false } })] : []),
  ],
  publicDir: mode === "cf-mcp-preview" ? false : "public",
  builder:
    mode === "cf-mcp-preview"
      ? {
          /** Builds only Worker environments so MCP packaging never uploads the React client. */
          async buildApp(builder) {
            // MCP has no website assets; do not upload the React client or public directory.
            for (const [name, environment] of Object.entries(builder.environments)) {
              if (name !== "client") await builder.build(environment);
              // The Cloudflare plugin's post-order buildApp builds any unbuilt client with index.html.
              else environment.isBuilt = true;
            }
          },
        }
      : undefined,
  server: {
    host: "0.0.0.0",
    port: 5173,
    strictPort: true,
    allowedHosts: [".onamp.dev", "localhost"],
    proxy: { "/api": "http://127.0.0.1:8787", "/photos/upload-": "http://127.0.0.1:8787" },
  },
}));
