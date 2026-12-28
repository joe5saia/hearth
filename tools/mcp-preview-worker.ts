// Public CIMD fixture for live OAuth tests. Production uses src/mcp-worker.ts directly.
import { createRemoteJWKSet, jwtVerify } from "jose";
import worker, { type McpEnv } from "../src/mcp-worker";
import { recipeMcp } from "../src/mcp";
import { cookingEventsEnabled, deliverEvents } from "../src/events";
import { observedDelivery } from "../src/observability";
import { Storage } from "../src/storage";

interface PreviewEnv extends McpEnv {
  AMP_EVAL_PROJECT_ID: string;
  AMP_EVAL_USER_ID: string;
}

const issuer = "https://ampcode.com/api/workload-identity";
const keys = createRemoteJWKSet(new URL(`${issuer}/jwks.json`));

/** Disposable MCP entrypoint; eval access requires the owning project and user identity. */
export default {
  /** Enforces the Preview origin before eval identity checks or production-protocol delegation. */
  async fetch(request: Request, env: PreviewEnv, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (url.origin !== env.MCP_ORIGIN) return new Response("Unknown origin", { status: 421 });
    if (url.pathname === "/eval/mcp" || url.pathname === "/eval/cron") {
      const token = request.headers.get("Authorization")?.match(/^Bearer (\S+)$/i)?.[1] ?? "";
      const payload = await jwtVerify(token, keys, {
        issuer,
        audience: env.MCP_ORIGIN,
        algorithms: ["RS256"],
        requiredClaims: ["exp", "sub", "project_id", "user_id", "thread_id", "token_use"],
      }).then((verified) => verified.payload, () => undefined);
      if (
        !payload || !env.AMP_EVAL_PROJECT_ID || !env.AMP_EVAL_USER_ID ||
        payload.project_id !== env.AMP_EVAL_PROJECT_ID || payload.user_id !== env.AMP_EVAL_USER_ID ||
        payload.token_use !== "exchanged" || typeof payload.thread_id !== "string" || !payload.thread_id ||
        typeof payload.sub !== "string" || !payload.sub || typeof payload.exp !== "number"
      ) {
        return Response.json({ error: "invalid_token" }, {
          status: 401, headers: { "WWW-Authenticate": "Bearer", "Cache-Control": "no-store" },
        });
      }
      // A Preview has no cron trigger, so its owner stands in for production's minute cron: one sweep that
      // ends due timers and sends due deliveries, with nobody reading the day. The answer waits for the sweep
      // to finish, so a caller may check its effects at once: 204 when its steps succeeded and 500 when one
      // failed, never a 401.
      if (url.pathname === "/eval/cron") {
        if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
        const clean = await worker.scheduled({ scheduledTime: Date.now(), cron: "* * * * *", noRetry() {} }, env, ctx);
        return new Response(null, { status: clean ? 204 : 500, headers: { "Cache-Control": "no-store" } });
      }
      // The eval thread may watch a cooking day: its changes go to that thread's own Amp plugin webhook.
      const delivered = () => ctx.waitUntil(observedDelivery(env, deliverEvents({ ...env, DB: new Storage(env.DB) })));
      const cooking = { principal: `${payload.thread_id} ${payload.sub}`, env, delivered };
      return recipeMcp(env.DB, env.AI, undefined, undefined, ctx, {}, {
        household: true, changed: delivered, ...(cookingEventsEnabled(env) && { cooking }),
      }).fetch(request, {
        authInfo: { token, clientId: payload.thread_id, scopes: ["recipes"], expiresAt: payload.exp, resource: new URL(`${env.MCP_ORIGIN}/eval/mcp`) },
      });
    }
    if (url.origin === env.MCP_ORIGIN && url.pathname === "/test-client.json") {
      return Response.json({
        client_id: `${env.MCP_ORIGIN}/test-client.json`,
        client_name: "Hearth preview evaluation",
        redirect_uris: ["http://localhost:3456/callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      });
    }
    return worker.fetch(request, env, ctx);
  },
};
