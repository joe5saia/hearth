import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { convertV4MiniflareOptions } from "miniflare";
import { TestWorker as Miniflare } from "./fixtures/test-worker";
import { waitForRetry } from "./fixtures/webhook";
import { rolldown } from "rolldown";
import { readFile, readdir } from "node:fs/promises";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet } from "jose";
import { Schema } from "effect";
import { CallToolResultSchema, JSONRPCResponseSchema, OAuthTokensSchema } from "@modelcontextprotocol/core";
import { TicketDetailSchema, TicketSummarySchema } from "../src/tickets-contract";

// Hearth's website and MCP Workers on one disposable D1, with a receiver standing in for Marcus's hooks listener.

const mcpOrigin = "https://mcp.example.com";

const siteOrigin = "https://hearth.example.com";

const marcusClient = "https://marcus.example.com/oauth/client.json";

const otherClient = "https://other.example.com/client.json";

const redirectUri = "http://localhost:3456/callback";

const hookUrl = "https://hooks.example.com/hooks/mcp-events/hearth";

let mcpScript = "";

let siteScript = "";

let signingKey: CryptoKey;

let publicKeys: JSONWebKeySet;

let worker: Miniflare;

let hookStatus = 200;

type Delivery = { headers: Record<string, string>; body: string };

const deliveries: Delivery[] = [];

// Wakes a test waiting in waitForDeliveries as soon as the receiver records a delivery.
let delivered = () => {};

const people = {
  joe: { sub: "joe-sub", email: "joe5saia@gmail.com", name: "Joe" },
  shannon: { sub: "shannon-sub", email: "shannonnitroy@gmail.com", name: "Shannon" },
};

const assertion = (person: { sub: string; email: string; name: string }, audience: string) =>
  new SignJWT({ email: person.email, name: person.name })
    .setProtectedHeader({ alg: "RS256", kid: "test" })
    .setIssuer("https://saiaai.cloudflareaccess.com")
    .setAudience(audience)
    .setSubject(person.sub)
    .setExpirationTime("1h")
    .sign(signingKey);

const clientDocument = (clientId: string) =>
  Response.json({
    client_id: clientId,
    client_name: "Test client",
    redirect_uris: [redirectUri],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });

async function outbound(request: Request) {
  if (request.url === "https://saiaai.cloudflareaccess.com/cdn-cgi/access/certs")
    return Response.json(publicKeys);

  if (request.url === marcusClient || request.url === otherClient) return clientDocument(request.url);

  if (request.url === hookUrl) {
    deliveries.push({ headers: Object.fromEntries(request.headers), body: await request.text() });
    delivered();

    return new Response(null, { status: hookStatus });
  }

  return new Response("Not found", { status: 404 });
}

beforeAll(async () => {
  const keys = await generateKeyPair("RS256");
  signingKey = keys.privateKey;
  publicKeys = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: "test", alg: "RS256" }] };

  const bundle = async (input: string) => {
    const build = await rolldown({
      input,
      platform: "browser",
      external: ["cloudflare:workers", "node:async_hooks"],
      resolve: { conditionNames: ["workerd", "browser", "import", "default"] },
    });

    const output = await build.generate({ format: "esm" });
    await build.close();
    const chunk = output.output.find((o) => o.type === "chunk" && o.isEntry);

    if (!chunk || chunk.type !== "chunk") throw new Error("Bundle missing");

    return chunk.code;
  };

  [mcpScript, siteScript] = await Promise.all([bundle("src/mcp-worker.ts"), bundle("src/server.ts")]);
}, 60000);

beforeEach(async () => {
  hookStatus = 200;
  deliveries.length = 0;

  const secrets = {
    MARCUS_HOOKS_ACCESS_CLIENT_ID: { store_id: "store", secret_name: "hooks-id" },
    MARCUS_HOOKS_ACCESS_CLIENT_SECRET: { store_id: "store", secret_name: "hooks-secret" },
  };

  const events = { EVENTS_WEBHOOK_URLS: hookUrl };

  worker = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: "mcp",
          modules: true,
          script: mcpScript,
          compatibilityDate: "2026-09-08",
          compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
          d1Databases: { DB: "household" },
          kvNamespaces: ["OAUTH_KV"],
          secretsStoreSecrets: secrets,
          bindings: {
            MCP_ORIGIN: mcpOrigin,
            ACCESS_AUD: "mcp-test",
            SUPPORT_CLIENT_ID: marcusClient,
            ...events,
          },
          outboundService: outbound,
          routes: ["mcp.example.com/*"],
        },
        {
          name: "site",
          modules: true,
          script: siteScript,
          compatibilityDate: "2026-09-08",
          compatibilityFlags: ["global_fetch_strictly_public"],
          d1Databases: { DB: "household" },
          secretsStoreSecrets: secrets,
          bindings: { LOCAL_DEV: "false", ACCESS_AUD: "site-test", ...events },
          outboundService: outbound,
          routes: ["hearth.example.com/*"],
        },
      ],
    }),
  );

  const secretsApi = await worker.getSecretsStoreSecretAPI("MARCUS_HOOKS_ACCESS_CLIENT_ID", "mcp");
  await secretsApi().create("hooks-client.access");
  const secretApi = await worker.getSecretsStoreSecretAPI("MARCUS_HOOKS_ACCESS_CLIENT_SECRET", "mcp");
  await secretApi().create("disposable-hooks-secret");

  const db = await worker.getD1Database("DB", "mcp");

  for (const file of (await readdir("migrations")).filter((name) => name.endsWith(".sql")).sort()) {
    const sql = await readFile(`migrations/${file}`, "utf8");
    await db.batch(
      sql
        .replace(/^--.*$/gm, "")
        .split(/;\s*\n(?=CREATE|INSERT|DROP|ALTER|UPDATE)|;\s*$/)
        .filter((s) => s.trim())
        .map((s) => db.prepare(s)),
    );
  }
}, 30000);

afterEach(async () => worker?.dispose());

/** Runs consent and the token exchange; returns the consent page's status when consent is refused. */
async function login(clientId: string, scope: string[]) {
  const verifier = "a".repeat(64);

  const s256 = Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  ).toString("base64url");

  const query = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: scope.join(" "),
    resource: `${mcpOrigin}/mcp`,
    code_challenge: s256,
    code_challenge_method: "S256",
    state: "s",
  });

  const identity = await assertion(people.joe, "mcp-test");

  const page = await worker.dispatchFetch(`${mcpOrigin}/authorize?${query}`, {
    redirect: "manual",
    headers: { "Cf-Access-Jwt-Assertion": identity },
  });

  if (page.status !== 200) return { refused: page.status };
  const html = await page.text();
  const handle = html.match(/name="handle" value="([^"]+)"/)?.[1] ?? "";
  const cookie = (page.headers.get("set-cookie") ?? "").split(";")[0];
  const form = new URLSearchParams({ handle, decision: "approve" });
  scope.forEach((s) => form.append("scope", s));

  const approved = await worker.dispatchFetch(`${mcpOrigin}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "Cf-Access-Jwt-Assertion": identity, Cookie: cookie, Origin: mcpOrigin },
    body: form,
  });

  expect(approved.status, await approved.clone().text()).toBe(302);
  const code = new URL(approved.headers.get("location") ?? "").searchParams.get("code") ?? "";

  const tokens = await worker.dispatchFetch(`${mcpOrigin}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code,
      code_verifier: verifier,
      resource: `${mcpOrigin}/mcp`,
    }),
  });

  expect(tokens.status, await tokens.clone().text()).toBe(200);

  const granted = OAuthTokensSchema.parse(await tokens.json());

  return { token: granted.access_token, scope: granted.scope, refresh: granted.refresh_token };
}

type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json | undefined };

type Params = { name?: string } & { readonly [key: string]: Json | undefined };

async function rpc(token: string, method: string, params: Params = {}, headers: Record<string, string> = {}) {
  const name = params.name;

  const response = await worker.dispatchFetch(`${mcpOrigin}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      ...(name && { "Mcp-Name": name }),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "marcus", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

  return { status: response.status, body: await response.text() };
}

const result = async (...args: Parameters<typeof rpc>) => {
  const response = await rpc(...args);
  expect(response.status, response.body).toBe(200);

  return JSONRPCResponseSchema.parse(JSON.parse(response.body));
};

const tool = async (token: string, name: string, args: Json, headers: Record<string, string> = {}) => {
  const response = await result(token, "tools/call", { name, arguments: args }, headers);

  if (!("result" in response)) throw new Error(JSON.stringify(response));

  return CallToolResultSchema.parse(response.result);
};

const site = async (person: keyof typeof people, path: string, body?: Json) =>
  worker.dispatchFetch(`${siteOrigin}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      "Cf-Access-Jwt-Assertion": await assertion(people[person], "site-test"),
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : null,
  });

const secret = `whsec_${randomBytes(32).toString("base64")}`;

const subscribe = (token: string, url = hookUrl, cursor: string | null = null) =>
  result(token, "events/subscribe", {
    name: "support.message",
    arguments: {},
    delivery: { mode: "webhook", url, secret },
    cursor,
    ttlMs: 86_400_000,
  });

/** Resolves once the receiver has recorded `count` deliveries; the test timeout bounds a missing one. */
async function waitForDeliveries(count: number) {
  while (deliveries.length < count) await new Promise<void>((resolve) => (delivered = resolve));

  return deliveries;
}

const outboxRows = "SELECT o.state FROM event_outbox o JOIN marcus_messages m ON m.seq=o.seq WHERE m.id=?";

/** Verifies a delivery the way a Standard Webhooks receiver does, over the raw body. */
function verified(delivery: Delivery) {
  const {
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": signature,
  } = delivery.headers;

  const expected = createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
    .update(`${id}.${timestamp}.${delivery.body}`)
    .digest("base64");

  return signature === `v1,${expected}` && Math.abs(Date.now() / 1000 - Number(timestamp)) < 300;
}

it("grants support only to Marcus's client and keeps it out of other grants", async () => {
  expect(await login(otherClient, ["support"])).toEqual({ refused: 403 });
  expect(await login(otherClient, ["recipes", "support"])).toEqual({ refused: 403 });

  const { token } = await login(marcusClient, ["support"]);

  if (!token) throw new Error("No support token");

  const tools = await result(token, "tools/list");
  const names = "result" in tools ? JSON.stringify(tools.result) : "";
  expect(names).toContain("support_messages");
  expect(names).toContain("support_update");
  expect(names).not.toContain("update_recipes");

  // A household grant sees no ticket-plane tools and is refused Events.
  const household = await login(otherClient, ["recipes"]);

  if (!household.token) throw new Error("No household token");
  const householdTools = await result(household.token, "tools/list");
  expect(JSON.stringify(householdTools)).not.toContain("support_messages");
  const refused = await result(household.token, "events/list");
  expect("error" in refused && refused.error.code).toBe(-32024);

  // Events are advertised on server/discover (2026-07-28) for the support grant.
  const discover = await result(token, "server/discover");
  expect(JSON.stringify(discover)).toContain("io.modelcontextprotocol/events");
  const listed = await result(token, "events/list");
  expect(JSON.stringify(listed)).toContain('"delivery":["webhook"]');

  // A ticket message that doesn't exist cannot unlock household tools.
  const forged = await rpc(token, "tools/list", {}, { "Hearth-Ticket-Message": randomUUID() });
  expect(forged.status).toBe(403);
});

it("delivers a signed event for each new household message and lets Marcus reply", async () => {
  const { token } = await login(marcusClient, ["support"]);

  if (!token) throw new Error("No support token");

  for (const url of ["https://evil.example.com/hook", "http://hooks.example.com/hooks/mcp-events/hearth"]) {
    const bad = await subscribe(token, url);
    expect("error" in bad && bad.error.code).toBe(-32602);
  }

  const badSecret = await result(token, "events/subscribe", {
    name: "support.message",
    delivery: { mode: "webhook", url: hookUrl, secret: "whsec_short" },
  });

  expect("error" in badSecret && badSecret.error.code).toBe(-32602);

  const first = await subscribe(token);
  const again = await subscribe(token);

  if (!("result" in first) || !("result" in again)) throw new Error(JSON.stringify(first));
  expect(again.result.id).toBe(first.result.id);

  // Shannon opens a ticket; resending the same IDs after a lost response stores one message.
  const ticketId = randomUUID();
  const messageId = randomUUID();
  const opening = { ticketId, messageId, text: "Make the chili vegetarian\nand scale it to 8" };
  expect((await site("shannon", "/api/marcus/tickets", opening)).status).toBe(200);
  expect((await site("shannon", "/api/marcus/tickets", opening)).status).toBe(200);

  const [delivery] = await waitForDeliveries(1);
  // The repeat queued no second row, and the one row stays leased until its run records it as delivered,
  // so once it is delivered no later run can send it again.
  const outbox = await worker.getD1Database("DB", "mcp");
  expect((await outbox.prepare(outboxRows).bind(messageId).all()).results).toHaveLength(1);
  await expect.poll(() => outbox.prepare(outboxRows).bind(messageId).first("state")).toBe("delivered");
  expect(deliveries).toHaveLength(1);
  expect(verified(delivery)).toBe(true);
  expect(delivery.headers["x-mcp-subscription-id"]).toBe(first.result.id);
  expect(delivery.headers["cf-access-client-id"]).toBe("hooks-client.access");
  expect(delivery.headers["cf-access-client-secret"]).toBe("disposable-hooks-secret");
  const event = JSON.parse(delivery.body);
  expect(event).toMatchObject({
    name: "support.message",
    data: { ticketId, messageId, seq: 1 },
    cursor: "0",
  });
  expect(delivery.body).not.toContain("vegetarian");

  // Marcus fetches the message text; the author is the person Access verified.
  const fetched = await tool(token, "support_messages", { after: 0 });
  expect(fetched.structuredContent).toEqual({
    messages: [
      {
        seq: 1,
        ticketId,
        messageId,
        text: opening.text,
        author: { id: "shannon-sub", name: "Shannon" },
        ticket: { title: "Make the chili vegetarian", openedBy: { id: "shannon-sub", name: "Shannon" } },
      },
    ],
  });

  // Acting through Shannon's message reaches the household tools.
  const acting = await result(token, "tools/list", {}, { "Hearth-Ticket-Message": messageId });
  expect(JSON.stringify(acting)).toContain("update_recipes");

  // Replies are idempotent, never announced, and stale statuses don't move the ticket back.
  const reply = {
    ticketId,
    updateId: "entry-1",
    statusSeq: 2,
    status: "done",
    text: "Done: swapped in beans.",
  };

  expect((await tool(token, "support_update", reply)).isError).not.toBe(true);
  expect((await tool(token, "support_update", reply)).isError).not.toBe(true);
  await tool(token, "support_update", { ticketId, updateId: "entry-0", statusSeq: 1, status: "working" });

  const detail = Schema.decodeUnknownSync(TicketDetailSchema)(
    await (await site("joe", `/api/marcus/tickets/${ticketId}`)).json(),
  );

  expect(detail.status).toBe("done");
  expect(detail.messages.map((m) => (m.author === "marcus" ? "marcus" : m.author.name))).toEqual([
    "Shannon",
    "marcus",
  ]);

  // Joe sees the household's tickets, and his follow-up sends the ticket back to Marcus.
  const list = Schema.decodeUnknownSync(Schema.Array(TicketSummarySchema))(
    await (await site("joe", "/api/marcus/tickets")).json(),
  );

  expect(list.map((t) => t.ticketId)).toEqual([ticketId]);
  await site("joe", `/api/marcus/tickets/${ticketId}/messages`, {
    messageId: randomUUID(),
    text: "Add cornbread",
  });
  await waitForDeliveries(2);
  expect(deliveries).toHaveLength(2);
  // Seq 1 was acknowledged, so the watermark in seq 2's delivery covers it.
  expect(JSON.parse(deliveries[1].body)).toMatchObject({ data: { seq: 2 }, cursor: "1" });

  const after = await tool(token, "support_messages", { after: 1 });
  expect(JSON.stringify(after.structuredContent)).toContain('"author":{"id":"joe-sub","name":"Joe"}');
});

it("retries failed deliveries and replays from the cursor after a resubscribe", async () => {
  const { token } = await login(marcusClient, ["support"]);

  if (!token) throw new Error("No support token");
  await subscribe(token);
  hookStatus = 503;

  const ticketId = randomUUID();
  await site("joe", "/api/marcus/tickets", { ticketId, messageId: randomUUID(), text: "Plan Friday" });
  await waitForDeliveries(1);
  const firstId = deliveries[0].headers["webhook-id"];

  // The cron sweep retries once the backoff has passed, keeping the webhook-id.
  const db = await worker.getD1Database("DB", "mcp");
  await waitForRetry(db, "event_outbox", firstId);
  await db.prepare("UPDATE event_outbox SET next_attempt_at=0").run();
  hookStatus = 200;
  await (await worker.getWorker("mcp")).scheduled({ cron: "* * * * *" });
  const [, retry] = await waitForDeliveries(2);
  expect(retry?.headers["webhook-id"]).toBe(firstId);
  expect(verified(retry)).toBe(true);

  // After the subscription lapses, resubscribing with cursor 0 redelivers the message.
  await db.prepare("UPDATE event_subscriptions SET expires_at=0").run();
  const replay = await subscribe(token, hookUrl, "0");
  expect("result" in replay && replay.result.truncated).toBe(false);
  await waitForDeliveries(3);
  expect(JSON.parse(deliveries[2].body).data.ticketId).toBe(ticketId);
});

it("runs each of Marcus's changes once per Idempotency-Key and records whom it acted for", async () => {
  const { token } = await login(marcusClient, ["support"]);

  if (!token) throw new Error("No support token");
  const ticketId = randomUUID();
  const messageId = randomUUID();
  await site("shannon", "/api/marcus/tickets", { ticketId, messageId, text: "Add a lentil soup recipe" });

  const recipe = {
    title: "Lentil soup",
    servings: 4,
    minutes: 40,
    category: "Vegetarian",
    ingredients: [{ name: "Lentils", quantity: 1, unit: "cup" }],
    instructions: ["Simmer until soft."],
  };

  const create = (key: string | undefined, args: Json) =>
    rpc(
      token,
      "tools/call",
      { name: "create_recipes", arguments: args },
      { "Hearth-Ticket-Message": messageId, ...(key && { "Idempotency-Key": key }) },
    );

  // A write without a key is refused before it runs; reads need none.
  expect((await create(undefined, { recipes: [recipe] })).status).toBe(400);
  expect(
    (await tool(token, "list_collections", {}, { "Hearth-Ticket-Message": messageId })).isError,
  ).not.toBe(true);

  // A replayed call returns the first result and creates nothing more.
  const first = await create("task-1", { recipes: [recipe] });
  const replay = await create("task-1", { recipes: [recipe] });
  expect(first.status).toBe(200);
  expect(replay.status).toBe(200);
  const firstResult = JSONRPCResponseSchema.parse(JSON.parse(first.body));
  const replayResult = JSONRPCResponseSchema.parse(JSON.parse(replay.body));
  expect("result" in replayResult && replayResult.result).toEqual(
    "result" in firstResult && firstResult.result,
  );

  const db = await worker.getD1Database("DB", "mcp");
  const count = await db.prepare("SELECT COUNT(*) AS n FROM recipes WHERE title='Lentil soup'").first("n");
  expect(count).toBe(1);

  // The same key with different arguments is refused and changes nothing.
  expect((await create("task-1", { recipes: [{ ...recipe, title: "Other soup" }] })).status).toBe(422);
  expect(await db.prepare("SELECT 1 FROM recipes WHERE title='Other soup'").first()).toBeNull();

  // One change is recorded, for the person who wrote the message, and Joe sees it in the ticket.
  const detail = Schema.decodeUnknownSync(TicketDetailSchema)(
    await (await site("joe", `/api/marcus/tickets/${ticketId}`)).json(),
  );

  expect(detail.changes).toEqual([
    { tool: "create_recipes", for: { id: "shannon-sub", name: "Shannon" }, at: expect.any(String) },
  ]);
});

const refresh = (token: string) =>
  worker.dispatchFetch(`${mcpOrigin}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "refresh_token", client_id: marcusClient, refresh_token: token }),
  });

it("lets Marcus hold recipes and support in one grant, step up to it, and opt out of support", async () => {
  // Start with a recipes-only grant: household tools, no ticket plane.
  const before = await login(marcusClient, ["recipes"]);

  if (!before.token || !before.refresh) throw new Error("No recipes token");
  expect(before.scope).toBe("recipes");
  const recipesOnly = await result(before.token, "tools/list");
  expect(JSON.stringify(recipesOnly)).toContain("update_recipes");
  expect(JSON.stringify(recipesOnly)).not.toContain("support_messages");
  const refused = await result(before.token, "events/list");
  expect("error" in refused && refused.error.code).toBe(-32024);

  // Step up: one grant with both scopes, reported in the token response and on refresh.
  const both = await login(marcusClient, ["recipes", "support"]);

  if (!both.token || !both.refresh) throw new Error("No combined token");
  expect(both.scope?.split(" ").sort()).toEqual(["recipes", "support"]);
  const refreshed = await refresh(both.refresh);
  expect(refreshed.status).toBe(200);
  const next = OAuthTokensSchema.parse(await refreshed.json());
  expect(next.scope?.split(" ").sort()).toEqual(["recipes", "support"]);

  // The replaced recipes-only grant no longer refreshes.
  expect((await refresh(before.refresh)).status).toBe(400);

  // Without the header the combined token acts as its owner and sees both tool sets and Events.
  const combined = JSON.stringify(await result(next.access_token, "tools/list"));
  expect(combined).toContain("update_recipes");
  expect(combined).toContain("support_messages");
  expect((await tool(next.access_token, "list_collections", {})).isError).not.toBe(true);
  const subscribed = await subscribe(next.access_token, hookUrl, "0");
  expect("result" in subscribed).toBe(true);

  // A household write without the header needs no Idempotency-Key and leaves no Marcus record.
  const created = await tool(next.access_token, "create_recipes", {
    recipes: [
      {
        title: "Owner soup",
        servings: 2,
        minutes: 10,
        category: "",
        ingredients: [{ name: "Water", quantity: 1, unit: "cup" }],
        instructions: ["Heat."],
      },
    ],
  });

  expect(created.isError).not.toBe(true);
  const db = await worker.getD1Database("DB", "mcp");
  expect(await db.prepare("SELECT COUNT(*) AS n FROM marcus_actions").first("n")).toBe(0);

  // The combined grant also watches a cooking day, which its recipes scope covers.
  const names = async () =>
    (await db.prepare("SELECT name FROM event_subscriptions ORDER BY name").all()).results.map(
      (row) => row.name,
    );

  await db
    .prepare(
      `INSERT INTO event_subscriptions(id,principal,name,arguments,url,secret,expires_at)
       SELECT 'sub_cooking',principal,'cooking_day.changed','{"date":"2026-12-13"}',url,secret,expires_at
       FROM event_subscriptions`,
    )
    .run();
  expect(await names()).toEqual(["cooking_day.changed", "support.message"]);

  // Opt out: re-consent with support unchecked keeps recipes, ends the support subscription and keeps the day's.
  const out = await login(marcusClient, ["recipes"]);

  if (!out.token || !out.refresh) throw new Error("No opt-out token");
  expect(out.scope).toBe("recipes");
  expect(await names()).toEqual(["cooking_day.changed"]);
  expect((await refresh(next.refresh_token ?? "")).status).toBe(400);
  const afterRefresh = OAuthTokensSchema.parse(await (await refresh(out.refresh)).json());
  expect(afterRefresh.scope).toBe("recipes");
  const optedOut = await result(afterRefresh.access_token, "events/list");
  expect("error" in optedOut && optedOut.error.code).toBe(-32024);
  expect((await tool(afterRefresh.access_token, "list_collections", {})).isError).not.toBe(true);

  // A message sent after opting out queues no delivery, so it reaches nobody.
  const unheard = randomUUID();
  await site("joe", "/api/marcus/tickets", { ticketId: randomUUID(), messageId: unheard, text: "Anyone?" });
  expect((await db.prepare(outboxRows).bind(unheard).all()).results).toHaveLength(0);
  expect(deliveries).toHaveLength(0);

  // A grant without recipes cannot read a cooking day, so replacing the grant with one ends that subscription.
  await login(marcusClient, ["support"]);
  expect(await names()).toEqual([]);
});
