import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { convertV4MiniflareOptions } from "miniflare";
import { TestWorker as Miniflare } from "./fixtures/test-worker";
import { checkReplay, lateAnswer, waitForRetry } from "./fixtures/webhook";
import { interceptWrite, snapshotTables, writeRace } from "./fixtures/write-race";
import { rolldown } from "rolldown";
import { readFile, readdir } from "node:fs/promises";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet } from "jose";
import { Schema } from "effect";
import {
  CallToolResultSchema,
  JSONRPCResponseSchema,
  ListToolsResultSchema,
  OAuthTokensSchema,
} from "@modelcontextprotocol/core";
import { TicketDetailSchema, TicketSummarySchema } from "../src/tickets-contract";
import { ticketMessage } from "../src/marcus-actions";
import { Storage } from "../src/storage";
import { recipeMcp } from "../src/mcp";
import server from "../src/server";
import type { WebsiteEnv } from "../alchemy.run";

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

let hookGate: Promise<void> | undefined;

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

  if (new URL(request.url).hostname === "cloudflare-dns.com")
    return Response.json({ Status: 0, Answer: [{ type: 1, data: "1.1.1.1" }] });

  if (request.url === "https://recipes.example.com/coq-au-vin")
    return new Response(await readFile("tests/fixtures/nyt-coq-au-vin.html", "utf8"));

  if (request.url === hookUrl) {
    deliveries.push({ headers: Object.fromEntries(request.headers), body: await request.text() });
    delivered();
    await hookGate;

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
  hookGate = undefined;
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
            FEEDBACK_WEBHOOK_URL: hookUrl,
            FEEDBACK_SIGNING_KEY: "disposable-marcus-feedback-key",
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

it("requires a ticket key exactly for the writes advertised by discovery", async () => {
  const { token } = await login(marcusClient, ["support"]);

  if (!token) throw new Error("No support token");
  const messageId = randomUUID();
  await site("joe", "/api/marcus/tickets", { ticketId: randomUUID(), messageId, text: "Review a recipe" });
  const headers = { "Hearth-Ticket-Message": messageId };
  const listed = await result(token, "tools/list", {}, headers);

  if (!("result" in listed)) throw new Error("Missing ticket tools");
  const { tools } = ListToolsResultSchema.parse(listed.result);
  expect(tools).toHaveLength(33);
  expect(tools.filter((tool) => tool.annotations?.readOnlyHint)).toHaveLength(11);
  expect(tools.find(({ name }) => name === "import_recipe")?.annotations).toMatchObject({
    readOnlyHint: true,
    openWorldHint: true,
    destructiveHint: false,
  });
  expect(tools.find(({ name }) => name === "create_recipes")?.annotations?.readOnlyHint).toBe(false);
  expect(tools.find(({ name }) => name === "support_update")?.annotations?.readOnlyHint).toBe(false);

  for (const { name, annotations } of tools) {
    const response = await rpc(token, "tools/call", { name, arguments: {} }, headers);
    expect(annotations?.readOnlyHint, name).toBeDefined();
    expect.soft(response.status, name).toBe(annotations?.readOnlyHint ? 200 : 400);

    if (!annotations?.readOnlyHint) expect(response.body, name).toContain("Idempotency-Key");
  }
}, 30000);

it("checks ticket access and the import URL before fetching an unsaved draft without a key", async () => {
  const { token } = await login(marcusClient, ["support"]);

  if (!token) throw new Error("No support token");
  const messageId = randomUUID();
  const url = "https://recipes.example.com/coq-au-vin";
  const params = { name: "import_recipe", arguments: { url } };
  const headers = { "Hearth-Ticket-Message": messageId };
  expect((await rpc(token, "tools/call", params, headers)).status).toBe(403);
  const denied = await result(token, "tools/call", params);
  expect("error" in denied || denied.result.isError).toBe(true);
  await site("joe", "/api/marcus/tickets", { ticketId: randomUUID(), messageId, text: "Check this page" });

  const invalid = await rpc(
    token,
    "tools/call",
    { name: params.name, arguments: { url: "http://localhost" } },
    headers,
  );

  expect.soft(invalid.body).toContain("Use an HTTPS recipe link from a public website.");
  const imported = await rpc(token, "tools/call", params, headers);
  expect.soft(imported.status, imported.body).toBe(200);
  const keyed = await tool(token, params.name, params.arguments, { ...headers, "Idempotency-Key": "unused" });
  expect(keyed.structuredContent).toMatchObject({ recipe: { title: "Coq au Vin", source: url } });
  const db = await worker.getD1Database("DB", "mcp");

  const counts = await db
    .prepare(`SELECT (SELECT count(*) FROM recipes) recipes,
    (SELECT count(*) FROM marcus_actions) audits, (SELECT count(*) FROM mcp_idempotency) receipts`)
    .first();

  expect.soft(counts).toEqual({ recipes: 0, audits: 0, receipts: 0 });
  expect(JSON.parse(imported.body)).toMatchObject({
    result: { structuredContent: { recipe: { title: "Coq au Vin", source: url } } },
  });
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

it("applies one replay cutoff to fresh and lapsed support subscriptions", async () => {
  const { token } = await login(marcusClient, ["support"]);

  if (!token) throw new Error("No support token");
  const db = await worker.getD1Database("DB", "mcp");

  for (const text of ["First", "Second", "Third", "Fourth"]) {
    expect(
      (await site("joe", "/api/marcus/tickets", { ticketId: randomUUID(), messageId: randomUUID(), text }))
        .status,
    ).toBe(200);
  }

  await db.prepare("UPDATE marcus_messages SET created_at='2020-01-01T00:00:00.000Z' WHERE seq<=2").run();
  await checkReplay(db, "event_outbox", (maxAgeMs) =>
    result(token, "events/subscribe", {
      name: "support.message",
      delivery: { mode: "webhook", url: hookUrl, secret },
      cursor: "0",
      maxAgeMs,
    }),
  );
});

it("keeps a late subscriber out of an opening retry but honors explicit cursor replay", async () => {
  const { token } = await login(marcusClient, ["support"]);

  if (!token) throw new Error("No support token");
  const opening = { ticketId: randomUUID(), messageId: randomUUID(), text: "Plan Friday" };
  const path = "/api/marcus/tickets";
  const first = await site("joe", path, opening);
  expect(first.status).toBe(200);
  expect(await subscribe(token)).toMatchObject({ result: { cursor: "1" } });
  expect(await (await site("joe", path, opening)).json()).toEqual(await first.json());

  const db = await worker.getD1Database("DB", "mcp");
  const queued = db.prepare("SELECT seq FROM event_outbox");
  expect((await queued.all()).results).toEqual([]);
  expect(deliveries).toHaveLength(0);

  await db.prepare("UPDATE event_subscriptions SET expires_at=0").run();
  expect(await subscribe(token, hookUrl, "0")).toMatchObject({ result: { truncated: false } });
  const [post] = await waitForDeliveries(1);
  expect(verified(post)).toBe(true);
  expect(JSON.parse(post.body).data).toEqual({
    ticketId: opening.ticketId,
    messageId: opening.messageId,
    seq: 1,
  });
  expect((await queued.all()).results).toEqual([{ seq: 1 }]);
  expect(deliveries).toHaveLength(1);
});

it("binds opening and reply IDs to the original author, operation and content", async () => {
  const { token } = await login(marcusClient, ["support"]);

  if (!token) throw new Error("No support token");
  await subscribe(token);
  const db = await worker.getD1Database("DB", "mcp");
  const path = "/api/marcus/tickets";
  const ticketId = randomUUID();
  const replies = `${path}/${ticketId}/messages`;
  const first = { messageId: randomUUID(), text: "Make soup" };
  const opening = { ticketId, ...first };
  const reply = { messageId: randomUUID(), text: "With beans" };
  expect((await site("joe", path, opening)).status).toBe(200);
  expect((await site("joe", replies, reply)).status).toBe(200);
  await waitForDeliveries(2);
  await tool(token, "support_update", {
    ticketId,
    updateId: "done",
    statusSeq: 7,
    status: "done",
    statusLine: "Saved",
  });

  const read = async () =>
    Schema.decodeUnknownSync(TicketDetailSchema)(await (await site("joe", `${path}/${ticketId}`)).json());

  const saved = await read();
  expect(saved.status).toBe("done");
  expect(await (await site("joe", path, opening)).json()).toEqual(saved);
  expect(await (await site("joe", replies, reply)).json()).toEqual(saved);
  expect
    .soft({
      openingText: (await site("joe", path, { ...opening, text: "Make stew" })).status,
      openingAuthor: (await site("shannon", path, opening)).status,
      replyText: (await site("joe", replies, { ...reply, text: "With peas" })).status,
      replyAuthor: (await site("shannon", replies, reply)).status,
      openingAsReply: (await site("joe", replies, first)).status,
      replyAsOpening: (await site("joe", path, { ticketId, ...reply })).status,
      anotherOpening: (await site("joe", path, { ...opening, messageId: randomUUID() })).status,
    })
    .toEqual({
      openingText: 409,
      openingAuthor: 409,
      replyText: 409,
      replyAuthor: 409,
      openingAsReply: 409,
      replyAsOpening: 409,
      anotherOpening: 409,
    });
  expect.soft(await read()).toEqual(saved);
  expect
    .soft((await db.prepare("SELECT seq FROM event_outbox ORDER BY seq").all()).results)
    .toEqual([{ seq: 1 }, { seq: 2 }]);
  expect(deliveries).toHaveLength(2);
});

it("binds an opening to its recipe and revision", async () => {
  const path = "/api/marcus/tickets";
  const resource = { kind: "recipe", id: "soup", revision: "before" };
  const opening = { ticketId: randomUUID(), messageId: randomUUID(), text: "Review soup" };

  const open = async (target?: typeof resource) =>
    (await site("joe", path, { ...opening, resource: target })).status;

  expect(await open(resource)).toBe(200);
  expect(await open({ ...resource })).toBe(200);
  expect([
    await open(),
    await open({ ...resource, id: "stew" }),
    await open({ ...resource, revision: "after" }),
  ]).toEqual([409, 409, 409]);
});

it("refuses reused Marcus update IDs before writing a reply, status or success audit", async () => {
  const { token } = await login(marcusClient, ["support"]);

  if (!token) throw new Error("No support token");
  const db = await worker.getD1Database("DB", "mcp");
  const ticketId = randomUUID();
  const messageId = randomUUID();
  const path = "/api/marcus/tickets";
  await site("joe", path, { ticketId, messageId, text: "Plan Friday" });
  const other = randomUUID();
  await site("joe", path, { ticketId: other, messageId: randomUUID(), text: "Saturday" });
  const post = (args: Json, headers?: Record<string, string>) => tool(token, "support_update", args, headers);
  const reply = { ticketId, updateId: "reply", statusSeq: 1, status: "working", text: "On it" };
  const done = { ticketId, updateId: "status", statusSeq: 2, status: "done", statusLine: "Saved" };

  for (const update of [reply, done, reply, done]) expect((await post(update)).isError).not.toBe(true);

  const read = async (id: string) =>
    Schema.decodeUnknownSync(TicketDetailSchema)(await (await site("joe", `${path}/${id}`)).json());

  const saved = [await read(ticketId), await read(other)];
  expect(saved[0].messages.map((m) => m.text)).toEqual(["Plan Friday", "On it"]);
  expect(saved[0].status).toBe("done");
  const headers = { "Hearth-Ticket-Message": messageId, "Idempotency-Key": "changed" };

  for (const update of [
    { ...reply, text: "Different", statusSeq: 3 },
    { ...reply, statusSeq: 4 },
    { ...reply, ticketId: other },
    { ...done, statusLine: "Changed" },
    { ...done, status: "failed" },
    { ...done, text: "Extra" },
  ])
    expect.soft((await post(update)).isError, JSON.stringify(update)).toBe(true);
  expect.soft((await post({ ...reply, text: "Different" }, headers)).isError).toBe(true);
  expect.soft(await db.prepare("SELECT count(*) AS n FROM marcus_actions").first("n")).toBe(0);
  expect([await read(ticketId), await read(other)]).toEqual(saved);
});

it("keeps a reply from the previous Worker immutable after the update migration", async () => {
  const { token } = await login(marcusClient, ["support"]);

  if (!token) throw new Error("No support token");
  const db = await worker.getD1Database("DB", "mcp");
  const ticketId = randomUUID();
  const path = "/api/marcus/tickets";
  await site("joe", path, { ticketId, messageId: randomUUID(), text: "Plan Friday" });
  const old = { ticketId, updateId: "old", text: "Saved", status: "done", statusSeq: 2 };
  // The previous Worker can still commit between migration and cutover.
  await db.batch([
    db
      .prepare(
        "INSERT OR IGNORE INTO marcus_messages(id,ticket_id,update_id,text) VALUES(lower(hex(randomblob(16))),?,?,?)",
      )
      .bind(ticketId, old.updateId, old.text),
    db
      .prepare(
        "UPDATE marcus_tickets SET status=?, status_line=?, status_seq=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND status_seq < ?",
      )
      .bind(old.status, "", old.statusSeq, ticketId, old.statusSeq),
  ]);
  expect((await tool(token, "support_update", old)).isError).not.toBe(true);

  for (const change of [{ text: "Other" }, { statusSeq: 3, status: "working" }])
    expect.soft((await tool(token, "support_update", { ...old, ...change })).isError).toBe(true);

  const ticket = Schema.decodeUnknownSync(TicketDetailSchema)(
    await (await site("joe", `${path}/${ticketId}`)).json(),
  );

  expect(ticket.status).toBe("done");
  expect(ticket.messages.map((m) => m.text)).toEqual(["Plan Friday", "Saved"]);
});

// Let the competing request commit after any preflight reads, just before the real website write batch.
async function racingPost(path: string, body: Json, before?: () => Promise<void>) {
  const db = await worker.getD1Database("DB", "mcp");
  const { racingDb } = interceptWrite(db, "marcus_messages", before ? { before } : {});

  // SAFETY: The local website author and ticket endpoints require only DB in this fixture.
  const env = { DB: racingDb, LOCAL_DEV: "true" } as WebsiteEnv;

  return server.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
  );
}

it("preserves a newer Marcus status when a duplicate reply loses the race", async () => {
  const { token } = await login(marcusClient, ["support"]);

  if (!token) throw new Error("No support token");
  const ticketId = randomUUID();
  const path = `/api/marcus/tickets/${ticketId}`;
  const reply = { messageId: randomUUID(), text: "Add beans" };
  const db = await worker.getD1Database("DB", "mcp");

  const read = async () =>
    Schema.decodeUnknownSync(TicketDetailSchema)(await (await site("joe", path)).json());

  expect(
    (await site("joe", "/api/marcus/tickets", { ticketId, messageId: randomUUID(), text: "Chili" })).status,
  ).toBe(200);
  await tool(token, "support_update", { ticketId, updateId: "one", statusSeq: 1, status: "working" });
  expect((await read()).status).toBe("working");
  let updatedAt: string | undefined;

  const response = await racingPost(`${path}/messages`, reply, async () => {
    // Both requests must be from the local author for this to be an exact retry.
    const winner = await racingPost(`${path}/messages`, reply);
    expect(await winner.json()).toMatchObject({ status: "sent" });
    await tool(token, "support_update", {
      ticketId,
      updateId: "two",
      statusSeq: 2,
      status: "done",
      statusLine: "Added beans",
    });
    const updated = await read();
    expect(updated.status).toBe("done");
    updatedAt = updated.updatedAt;
    expect(await subscribe(token)).toMatchObject({ result: { cursor: "2" } });
  });

  const stored = await read();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(stored);
  expect(stored.messages.map((m) => m.text)).toEqual(["Chili", "Add beans"]);
  expect.soft(stored).toMatchObject({ status: "done", statusLine: "Added beans", updatedAt });
  expect((await db.prepare("SELECT seq FROM event_outbox").all()).results).toEqual([]);
});

it("refuses a competing opening that claimed the message ID for a different ticket", async () => {
  const path = "/api/marcus/tickets";
  const opening = { ticketId: randomUUID(), messageId: randomUUID(), text: "Plan Friday" };
  const winner = { ...opening, ticketId: randomUUID() };

  const response = await racingPost(path, opening, async () => {
    expect((await site("joe", path, winner)).status).toBe(200);
  });

  expect.soft(response.status).toBe(409);
  expect((await site("joe", `${path}/${opening.ticketId}`)).status).toBe(404);
  expect(
    (await site("joe", `${path}/${opening.ticketId}/messages`, { messageId: randomUUID(), text: "Hello" }))
      .status,
  ).toBe(404);
});

it.each(["success", "exhausted failure", "lease takeover"])(
  "ignores a late support answer: %s",
  async (scenario) => {
    const { token } = await login(marcusClient, ["support"]);

    if (!token) throw new Error("No support token");
    await subscribe(token);
    hookStatus = 503;
    await site("joe", "/api/marcus/tickets", {
      ticketId: randomUUID(),
      messageId: randomUUID(),
      text: "Plan Friday",
    });
    await lateAnswer(worker, "event_outbox", scenario, {
      hold(answer, gate) {
        hookStatus = answer;
        hookGate = gate;
      },
      receive: async (n) => (await waitForDeliveries(n))[n - 1].headers["webhook-id"],
      async replace() {
        expect(
          await result(token, "events/unsubscribe", { name: "support.message", delivery: { url: hookUrl } }),
        ).toMatchObject({ result: {} });
        expect(await subscribe(token, hookUrl, "0")).toMatchObject({ result: { cursor: "0" } });
      },
    });
  },
);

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

const soup = {
  title: "Lentil soup",
  servings: 4,
  minutes: 40,
  category: "Vegetarian",
  ingredients: [{ name: "Lentils", quantity: 1, unit: "cup" }],
  instructions: ["Simmer until soft."],
};

it.each(["stale count", "missing attachment target"])(
  "replays a refused shopping change after a shopper restores the target: %s",
  async (scenario) => {
    const { token } = await login(marcusClient, ["support"]);

    if (!token) throw new Error("No support token");
    const db = await worker.getD1Database("DB", "mcp");
    const messageId = randomUUID();
    await site("joe", "/api/marcus/tickets", { ticketId: randomUUID(), messageId, text: "Adjust beans" });
    const headers = { "Hearth-Ticket-Message": messageId, "Idempotency-Key": "beans" };
    const target = { listId: "trip", groceryId: "beans" };
    const count = scenario === "stale count";
    const name = count ? "set_shopping_item" : "add_shopping_items";

    const args = count
      ? { ...target, expectedPackages: 3, packages: 2 }
      : { listId: "trip", items: [{ groceryId: "beans", attachOnly: true, sources: [{ title: "Soup" }] }] };

    const run = () => tool(token, name, args, headers);

    await db.batch([
      db.prepare("INSERT INTO shopping_lists(id,date) VALUES('trip','2033-06-11')"),
      db.prepare(
        "INSERT INTO groceries(id,name,url,aisle,quantity,unit,aliases) VALUES('beans','Beans','','',1,'can','[]')",
      ),
    ]);

    if (count)
      await db
        .prepare("INSERT INTO shopping_list_items(list_id,grocery_id,packages) VALUES('trip','beans',5)")
        .run();

    const first = await run();
    expect(first.isError).toBe(true);
    expect(JSON.stringify(first.content)).toContain(count ? "amount changed" : "no longer on this list");

    const receipts = await db
      .prepare("SELECT count(*) AS n FROM mcp_idempotency WHERE result IS NOT NULL")
      .first("n");

    const otherKey = { ...headers, "Idempotency-Key": "another" };
    expect(await tool(token, name, args, otherKey)).toEqual(first);

    const changed = await rpc(
      token,
      "tools/call",
      { name, arguments: { ...args, listId: "other" } },
      otherKey,
    );

    await db
      .prepare(`INSERT INTO shopping_list_items(list_id,grocery_id,packages) VALUES('trip','beans',3)
      ON CONFLICT(list_id,grocery_id) DO UPDATE SET packages=3`)
      .run();
    const replay = await run();
    const purchase = await db.prepare("SELECT packages,checked,sources FROM shopping_list_items").first();
    const audits = await db.prepare("SELECT count(*) AS n FROM marcus_actions").first("n");

    expect({ receipts, replay, changed: changed.status, purchase, audits }).toEqual({
      receipts: 1,
      replay: first,
      changed: 422,
      purchase: { packages: 3, checked: 0, sources: "[]" },
      audits: 0,
    });
  },
);

function ticketRequest(messageId: string, name: string, args: Json, id = 1) {
  return new Request(`${mcpOrigin}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
      "Idempotency-Key": "soup",
      "Hearth-Ticket-Message": messageId,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "marcus", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

const answers = ["refused", "late", "lost"] as const;

async function ticketRace() {
  const db = await worker.getD1Database("DB", "mcp");
  const messageId = randomUUID();
  await site("joe", "/api/marcus/tickets", { ticketId: randomUUID(), messageId, text: "Plan dinner" });
  const message = await ticketMessage(new Storage(db), messageId);

  if (!message) throw new Error("Missing ticket message");

  const counts = () =>
    db
      .prepare(`SELECT
    (SELECT count(*) FROM marcus_actions) audits,
    (SELECT count(*) FROM mcp_idempotency WHERE result IS NOT NULL) receipts,
    (SELECT count(*) FROM event_outbox) outbox`)
      .first();

  const send = async (connection: D1Database, input: Request) => {
    const response = await recipeMcp(
      connection,
      undefined,
      undefined,
      undefined,
      undefined,
      {},
      {
        household: true,
        ticket: { principal: "support", message },
        support: { principal: "support", env: {}, delivered: () => {} },
      },
    ).fetch(input);

    const rpc = JSONRPCResponseSchema.parse(await response.json());

    if ("error" in rpc) throw new Error(rpc.error.message);

    return CallToolResultSchema.parse(rpc.result);
  };

  return { db, messageId, ticketId: message.ticketId, send, counts };
}

it.each(answers)("freezes ticket updates at the D1 boundary: %s", async (answer) => {
  const { db, messageId, ticketId, send, counts } = await ticketRace();
  const updateId = randomUUID();
  const refused = answer === "refused";

  const request = ticketRequest(messageId, "support_update", {
    ticketId,
    updateId,
    statusSeq: 2,
    status: "working",
    text: "Cooking",
  });

  const snapshot = snapshotTables(
    db,
    "marcus_tickets",
    "marcus_messages",
    "marcus_updates",
    "marcus_actions",
    "mcp_idempotency",
    "event_outbox",
  );

  const first = await writeRace(db, {
    request,
    answer,
    snapshot,
    send,
    table: "marcus_updates",
    async before() {
      const inserted = await db
        .prepare(
          `INSERT INTO marcus_updates(update_id,ticket_id,status_seq,status,status_line) VALUES(?,?,1,'done','') RETURNING ticket_id`,
        )
        .bind(refused ? updateId : randomUUID(), ticketId)
        .all();

      expect(inserted.results).toEqual([{ ticket_id: ticketId }]);
    },
    async committed() {
      const [tickets, messages, updates] = await snapshot();
      expect(tickets[0].status).toBe(refused ? "sent" : "working");
      expect(messages).toHaveLength(refused ? 1 : 2);
      expect(updates).toHaveLength(refused ? 1 : 2);
      expect(await counts()).toEqual({ audits: refused ? 0 : 1, receipts: refused ? 0 : 1, outbox: 0 });
    },
    async later() {
      if (refused) await db.prepare("DELETE FROM marcus_updates WHERE update_id=?").bind(updateId).run();
      await db
        .prepare("UPDATE marcus_tickets SET status='done',status_seq=3 WHERE id=?")
        .bind(ticketId)
        .run();
    },
  });

  expect(Boolean(first.isError)).toBe(refused);
  expect(await counts()).toEqual({ audits: refused ? 0 : 1, receipts: 1, outbox: 0 });
});

it.each(answers)("freezes human replies at the D1 boundary: %s", async (answer) => {
  const { db, ticketId, counts } = await ticketRace();
  const messageId = randomUUID();
  const refused = answer === "refused";
  const path = `/api/marcus/tickets/${ticketId}/messages`;

  const request = new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messageId, text: "Approved" }),
  });

  const snapshot = snapshotTables(db, "marcus_tickets", "marcus_messages", "event_outbox");

  const first = await writeRace(db, {
    request,
    answer,
    snapshot,
    table: "marcus_messages",
    async send(DB, request) {
      // SAFETY: The local website author and ticket endpoints require only DB in this fixture.
      const response = await server.fetch(request, { DB, LOCAL_DEV: "true" } as WebsiteEnv);

      return { status: response.status, body: await response.json() };
    },
    async before() {
      const other = await racingPost(path, { messageId: refused ? messageId : randomUUID(), text: "Other" });
      expect(other.status).toBe(200);
      await db.prepare("UPDATE marcus_tickets SET status='working' WHERE id=?").bind(ticketId).run();
    },
    async committed() {
      const [tickets, messages] = await snapshot();
      expect(tickets[0].status).toBe(refused ? "working" : "sent");
      expect(messages.map((m) => m.text)).toEqual(["Plan dinner", "Other", ...(refused ? [] : ["Approved"])]);
      expect(await counts()).toEqual({ audits: 0, receipts: 0, outbox: 0 });
    },
    async later() {
      await db.prepare("UPDATE marcus_tickets SET status='done' WHERE id=?").bind(ticketId).run();
    },
    replay: (reply) => {
      expect(reply.status).toBe(refused ? 409 : 200);

      if (!refused) expect(reply.body).toMatchObject({ status: "done" });
    },
  });

  expect(first.status).toBe(refused ? 409 : answer === "lost" ? 500 : 200);

  if (answer === "late") expect(first.body).toMatchObject({ status: "sent" });
});

it.each(answers)("freezes a recipe batch at the D1 boundary: %s", async (answer) => {
  const { db, messageId, send, counts } = await ticketRace();
  const refused = answer === "refused";

  const create = ticketRequest(messageId, "create_recipes", {
    recipes: ["First", "Second", "Neighbor"].map((title) => ({ ...soup, title, category: "" })),
  });

  create.headers.set("Idempotency-Key", randomUUID());
  const created = await send(db, create);

  const { recipes: originals } = Schema.decodeUnknownSync(
    Schema.Struct({ recipes: Schema.Array(Schema.Struct({ id: Schema.String, revision: Schema.String })) }),
  )(created.structuredContent);

  const request = ticketRequest(messageId, "update_recipes", {
    updates: originals.slice(0, 2).map(({ id, revision }) => ({
      id,
      expectedRevision: revision,
      changes: { title: "Approved" },
    })),
  });

  const snapshot = snapshotTables(
    db,
    "recipes",
    "marcus_action_recipes",
    "marcus_actions",
    "mcp_idempotency",
  );

  const competing = originals[refused ? 1 : 2];

  const first = await writeRace(db, {
    table: "recipes",
    request,
    answer,
    snapshot,
    send,
    async before() {
      const change = await db
        .prepare("UPDATE recipes SET title='Other' WHERE id=? RETURNING id")
        .bind(competing.id)
        .all();

      expect(change.results).toEqual([{ id: competing.id }]);
    },
    async committed() {
      const [recipes, copies] = await snapshot();
      expect(recipes.map((r) => r.title)).toEqual(
        refused ? ["First", "Other", "Neighbor"] : ["Approved", "Approved", "Other"],
      );
      expect(copies).toHaveLength(refused ? 3 : 5);
      expect(await counts()).toEqual({ audits: refused ? 1 : 2, receipts: refused ? 1 : 2, outbox: 0 });
    },
    async later() {
      await db.prepare("UPDATE recipes SET title='Second' WHERE id=?").bind(originals[1].id).run();
      await db
        .prepare("UPDATE recipes SET revision=? WHERE id=?")
        .bind(originals[1].revision, originals[1].id)
        .run();
    },
  });

  expect(Boolean(first.isError)).toBe(refused);

  if (!refused)
    expect(first.structuredContent).toMatchObject({
      recipes: [{ title: "Approved" }, { title: "Approved" }],
    });
  expect(await counts()).toEqual({ audits: refused ? 1 : 2, receipts: 2, outbox: 0 });
});

it.each(answers)("freezes versioned writes at the D1 boundary: %s", async (answer) => {
  const { db, messageId, send, counts } = await ticketRace();

  const read = async () =>
    (await db.prepare("SELECT * FROM collections WHERE id IN ('alpha','beta') ORDER BY id").all()).results;

  const snapshot = async () => ({ rows: await read(), counts: await counts() });
  await db.prepare("INSERT INTO collections(id,name) VALUES('alpha','Original'),('beta','Neighbor')").run();
  const refused = answer === "refused";

  for (const remove of [false, true]) {
    const [original, neighbor] = await read();
    const expectedRevision = Schema.decodeUnknownSync(Schema.String)(original.revision);

    const request = ticketRequest(messageId, remove ? "delete_collection" : "save_collection", {
      id: "alpha",
      expectedRevision,
      ...(!remove && { name: "Approved" }),
    });

    request.headers.set("Idempotency-Key", randomUUID());
    let saved;
    const n = remove ? 2 : 1;

    const first = await writeRace(db, {
      request,
      answer,
      table: "collections",
      send,
      snapshot,
      async before() {
        const row = refused ? original : neighbor;

        const changed = await db
          .prepare("UPDATE collections SET name=? WHERE id=? RETURNING id")
          .bind(`Other ${n}`, row.id)
          .all();

        expect(changed.results).toEqual([{ id: row.id }]);
      },
      async committed() {
        const rows = await read();
        expect(rows.at(-1)).toMatchObject(refused ? neighbor : { id: "beta", name: `Other ${n}` });

        if (remove && !refused) expect(rows).toHaveLength(1);
        else {
          expect(rows[0]).toMatchObject({ id: "alpha", name: refused ? `Other ${n}` : "Approved" });
          expect(rows[0].revision).not.toBe(expectedRevision);
          saved = rows[0];
        }

        expect(await counts()).toEqual({ audits: refused ? 0 : n, receipts: refused ? n - 1 : n, outbox: 0 });
      },
      async later() {
        await db.prepare("DELETE FROM collections WHERE id='alpha'").run();
        await db.prepare("INSERT INTO collections(id,name) VALUES('alpha','Restored')").run();
        // Restore the *exact* observed token, so a missing refusal receipt would authorize this retry.
        await db.prepare("UPDATE collections SET revision=? WHERE id='alpha'").bind(expectedRevision).run();
      },
    });

    if (refused) expect(first.isError).toBe(true);
    else expect(first.structuredContent).toEqual(remove ? { ok: true } : { collection: saved });
    expect(await counts()).toEqual({ audits: refused ? 0 : n, receipts: n, outbox: 0 });
  }
});

it.each(answers)("freezes shopping writes at the D1 boundary: %s", async (answer) => {
  const { db, messageId, send, counts } = await ticketRace();
  await db.batch([
    db.prepare("INSERT INTO shopping_lists(id,date) VALUES('trip','2033-06-11'),('other','2033-06-12')"),
    db.prepare(`INSERT INTO groceries(id,name,url,aisle,quantity,unit,aliases) VALUES
      ('beans','Beans','','',1,'can','[]'),('rice','Rice','','',1,'bag','[]')`),
    db.prepare(`INSERT INTO shopping_list_items(list_id,grocery_id,packages) VALUES
      ('trip','beans',3),('other','beans',7)`),
  ]);

  const rows = async () =>
    (
      await db
        .prepare(`SELECT list_id,grocery_id,packages,checked,sources
    FROM shopping_list_items ORDER BY list_id,grocery_id`)
        .all()
    ).results;

  const snapshot = async () => ({
    rows: await rows(),
    counts: await counts(),
  });

  const neighbor = (await rows())[0];

  for (const patch of [true, false]) {
    await db.batch([
      db.prepare("DELETE FROM marcus_actions"),
      db.prepare("DELETE FROM mcp_idempotency"),
      db.prepare("UPDATE shopping_list_items SET packages=3,checked=0 WHERE list_id='trip'"),
    ]);
    const refused = answer === "refused";
    const target = { listId: "trip", groceryId: "beans" };

    const request = patch
      ? ticketRequest(messageId, "set_shopping_item", { ...target, expectedPackages: 3, packages: 2 })
      : ticketRequest(messageId, "add_shopping_items", {
          listId: "trip",
          items: [
            {
              groceryId: "beans",
              replace: true,
              packages: 2,
              expectedPurchase: { ...target, packages: 3, checked: false },
            },
            { groceryId: "rice" },
          ],
        });

    const result = await writeRace(db, {
      request,
      answer,
      table: "shopping_list_items",
      snapshot,
      send,
      async before() {
        const change =
          refused && !patch
            ? "DELETE FROM shopping_list_items"
            : `UPDATE shopping_list_items SET ${refused ? "packages=5" : "checked=1"}`;

        expect((await db.prepare(`${change} WHERE list_id='trip'`).run()).meta.changes).toBe(1);
      },
      async committed() {
        const saved = await snapshot();
        expect(saved.counts).toEqual({ audits: refused ? 0 : 1, receipts: refused ? 0 : 1, outbox: 0 });
        expect(saved.rows).toEqual([
          neighbor,
          ...(!patch && refused
            ? []
            : [
                {
                  list_id: "trip",
                  grocery_id: "beans",
                  packages: refused ? 5 : patch ? 2 : 3,
                  checked: refused ? 0 : 1,
                  sources: "[]",
                },
              ]),
          ...(!patch && !refused
            ? [{ list_id: "trip", grocery_id: "rice", packages: 1, checked: 0, sources: "[]" }]
            : []),
        ]);
      },
      async later() {
        await db
          .prepare(`INSERT INTO shopping_list_items(list_id,grocery_id,packages) VALUES('trip','beans',3)
          ON CONFLICT(list_id,grocery_id) DO UPDATE SET packages=3,checked=0`)
          .run();
      },
    });

    expect((await snapshot()).counts).toEqual({ audits: refused ? 0 : 1, receipts: 1, outbox: 0 });

    if (refused) expect(result.isError).toBe(true);
    else
      expect(result.structuredContent).toEqual(
        patch
          ? { ok: true }
          : {
              added: ["rice"],
              updated: [],
              unchanged: [],
              conflicts: [{ groceryId: "beans", packages: 3, checked: true }],
            },
      );
  }
});

const interruptions = ["audit rejected", "response lost", "catalog unavailable", "D1 acknowledgement lost"];

it.each(interruptions)("replays one Marcus commit after %s", async (failure) => {
  const db = await worker.getD1Database("DB", "mcp");
  const ticketId = randomUUID();
  const messageId = randomUUID();
  await site("shannon", "/api/marcus/tickets", { ticketId, messageId, text: "Add soup" });
  const message = await ticketMessage(new Storage(db), messageId);

  if (!message) throw new Error("Missing ticket message");

  const counts = () =>
    db
      .prepare(`SELECT (SELECT count(*) FROM recipes) recipes,
    (SELECT count(*) FROM marcus_actions) audits,
    (SELECT count(*) FROM mcp_idempotency WHERE result IS NOT NULL) receipts`)
      .first();

  let loseResponse = failure === "response lost";
  let lostAcknowledgement = false;

  // Commit to real D1, then lose the answer before the MCP handler can see the batch result.
  const { racingDb: interruptedDb } = interceptWrite(db, "recipes", {
    async after() {
      lostAcknowledgement = !!(await db.prepare("SELECT 1 FROM recipes").first());
      throw new Error("D1 acknowledgement lost");
    },
  });

  const create = async (id: number, title = soup.title) => {
    const request = ticketRequest(messageId, "create_recipes", { recipes: [{ ...soup, title }] }, id);

    const response = await recipeMcp(
      failure === "D1 acknowledgement lost" ? interruptedDb : db,
      undefined,
      undefined,
      undefined,
      undefined,
      {},
      { household: true, ticket: { principal: "support", message } },
    ).fetch(request);

    if (loseResponse) {
      loseResponse = false;
      throw new Error("response lost");
    }

    return response;
  };

  if (failure === "D1 acknowledgement lost") {
    const recovered = await (await create(1)).json();
    expect(lostAcknowledgement).toBe(true);
    expect(recovered).toMatchObject({ id: 1, result: { structuredContent: { recipes: [soup] } } });
  } else if (failure === "catalog unavailable") {
    await db.prepare("ALTER TABLE groceries RENAME TO unavailable").run();
    expect(await (await create(1)).json()).toMatchObject({ result: { isError: true } });
    await db.prepare("ALTER TABLE unavailable RENAME TO groceries").run();
  } else if (failure === "audit rejected") {
    await db
      .prepare(
        "CREATE TRIGGER reject_audit BEFORE INSERT ON marcus_actions BEGIN SELECT RAISE(ABORT,'reject audit'); END",
      )
      .run();
    const failed = await create(1).catch(() => null);

    if (failed?.ok) expect(await failed.json()).toMatchObject({ result: { isError: true } });
    await db.prepare("DROP TRIGGER reject_audit").run();
  } else await expect(create(1)).rejects.toThrow("response lost");
  const interrupted = await counts();
  await db.prepare("UPDATE mcp_idempotency SET created_at=created_at-61000").run();
  const retry = await (await create(2)).json();
  const row = await db.prepare("SELECT id,title,revision FROM recipes LIMIT 1").first();
  await db.prepare("UPDATE recipes SET title='Later'").run();
  const replay = await (await create(3)).json();
  expect((await create(4, "Other")).status).toBe(422);
  const one = { recipes: 1, audits: 1, receipts: 1 };
  expect({ interrupted, final: await counts() }).toEqual({
    interrupted:
      failure === "response lost" || lostAcknowledgement ? one : { recipes: 0, audits: 0, receipts: 0 },
    final: one,
  });
  expect(retry).toMatchObject({ id: 2, result: { structuredContent: { recipes: [row] } } });
  expect(replay).toEqual({ ...JSONRPCResponseSchema.parse(retry), id: 3 });
});

it("keeps an attributed recipe batch larger than a D1 row replayable", async () => {
  const { token } = await login(marcusClient, ["support"]);

  if (!token) throw new Error("No support token");
  const db = await worker.getD1Database("DB", "mcp");
  const messageId = randomUUID();
  await site("joe", "/api/marcus/tickets", { ticketId: randomUUID(), messageId, text: "Save both" });

  const recipes = ["Beans", "Peas"].map((title) => ({
    ...soup,
    title,
    instructions: Array.from({ length: 80 }, () => "é".repeat(8000)),
  }));

  const run = () =>
    tool(
      token,
      "create_recipes",
      { recipes },
      {
        "Hearth-Ticket-Message": messageId,
        "Idempotency-Key": "large",
      },
    );

  const first = await run();
  expect(first.isError).not.toBe(true);
  expect(first.structuredContent).toMatchObject({ recipes });
  await db.prepare("DELETE FROM recipes").run();
  expect(await run()).toEqual(first);
  expect(await db.prepare("SELECT count(*) FROM marcus_actions").first("count(*)")).toBe(1);
  const parts = await db.prepare("SELECT part FROM marcus_action_arguments ORDER BY position").all();
  expect(parts.results.map(({ part }) => part).join("")).toEqual(JSON.stringify({ recipes }));
}, 30000);

it("delivers feedback only after commit and resumes with the same envelope", async () => {
  const { token } = await login(marcusClient, ["support"]);

  if (!token) throw new Error("No support token");
  const db = await worker.getD1Database("DB", "mcp");
  const messageId = randomUUID();
  await site("joe", "/api/marcus/tickets", { ticketId: randomUUID(), messageId, text: "Report issue" });

  const send = () =>
    tool(
      token,
      "feedback",
      { request: "Wrong quantity" },
      {
        "Hearth-Ticket-Message": messageId,
        "Idempotency-Key": "report",
      },
    );

  await db
    .prepare(
      "CREATE TRIGGER reject_audit BEFORE INSERT ON marcus_actions BEGIN SELECT RAISE(ABORT,'reject audit'); END",
    )
    .run();
  expect((await send()).isError).toBe(true);
  expect(deliveries).toHaveLength(0);
  expect(await db.prepare("SELECT id FROM feedback").first()).toBeNull();
  await db.prepare("DROP TRIGGER reject_audit").run();
  hookStatus = 503;
  expect((await send()).isError).toBe(true);
  expect(deliveries).toHaveLength(1);
  const id = deliveries[0].headers["idempotency-key"];
  expect(await db.prepare("SELECT id,queued FROM feedback").first()).toEqual({ id, queued: 0 });
  hookStatus = 200;
  const accepted = await send();
  expect(accepted.structuredContent).toEqual({ id, status: "queued" });
  expect(await send()).toEqual(accepted);
  expect(deliveries).toHaveLength(2);
  expect(deliveries[1].body).toBe(deliveries[0].body);
  expect(deliveries[1].headers["idempotency-key"]).toBe(id);
  expect(await db.prepare("SELECT count(*) FROM marcus_actions").first("count(*)")).toBe(1);
});

it("replays a ticket's plan, cooking progress and shop after later edits and deletions", async () => {
  const { token } = await login(marcusClient, ["support"]);

  if (!token) throw new Error("No support token");
  const db = await worker.getD1Database("DB", "mcp");
  const messageId = randomUUID();
  const ticketId = randomUUID();
  await site("shannon", "/api/marcus/tickets", { ticketId, messageId, text: "Plan lentil soup" });
  const replays: (() => Promise<void>)[] = [];

  const write = async (name: string, args: Json) => {
    const headers = { "Hearth-Ticket-Message": messageId, "Idempotency-Key": randomUUID() };
    const run = () => tool(token, name, args, headers);
    const first = await run();
    expect(first.isError, `${name}: ${JSON.stringify(first.content)}`).not.toBe(true);
    replays.push(async () => expect(await run(), name).toEqual(first));

    return Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(first.structuredContent);
  };

  const version = Schema.Struct({ id: Schema.String, revision: Schema.String });
  const saved = Schema.decodeUnknownSync(version);

  const remove = (name: string, { id, revision }: typeof version.Type) =>
    write(name, { id, expectedRevision: revision });

  const date = "2033-06-11";

  const collection = saved(
    (await write("save_collection", { name: "Soups", expectedRevision: null }))?.collection,
  );

  const grocery = saved(
    (
      await write("save_grocery", {
        name: "Lentils",
        url: "",
        aisle: "Dry",
        quantity: 1,
        unit: "cup",
        aliases: [],
        expectedRevision: null,
      })
    )?.grocery,
  );

  const recipes = Schema.decodeUnknownSync(Schema.Array(version));

  const [a, b] = recipes(
    (await write("create_recipes", { recipes: [soup, { ...soup, title: "Split pea" }] }))?.recipes,
  );

  const [updatedB, updatedA] = recipes(
    (
      await write("update_recipes", {
        updates: [b, a].map(({ id, revision }) => ({
          id,
          expectedRevision: revision,
          changes: { category: "Soups" },
        })),
      })
    )?.recipes,
  );

  expect([updatedB.id, updatedA.id]).toEqual([b.id, a.id]);

  const meal = saved(
    (
      await write("save_meal", {
        date,
        slot: "Dinner",
        scale: 1,
        recipeId: a.id,
        note: "",
        expectedRevision: null,
      })
    )?.meal,
  );

  await write("apply_cooking_day", {
    date,
    requestId: randomUUID(),
    expectedRevision: null,
    draft: {
      timeZone: "UTC",
      groups: [{ id: "dinner", label: "Dinner", serveAt: 1110 }],
      dishes: [{ mealId: meal.id, revision: meal.revision, title: "Soup", groupId: "dinner" }],
      tasks: [
        {
          kind: "step",
          id: "simmer",
          mealId: meal.id,
          title: "Simmer",
          detail: "Until soft.",
          steps: [1],
          quantities: [],
          minutes: 40,
          after: [],
          attention: "hands-on",
        },
      ],
    },
  });

  for (const type of ["complete", "complete", "uncheck"])
    await write("update_cooking_task", { date, taskId: "simmer", requestId: randomUUID(), action: { type } });
  const list = saved((await write("create_shopping_list", { date }))?.list);

  const renamed = saved(
    (
      await write("update_shopping_list", {
        id: list.id,
        expectedRevision: list.revision,
        label: "Market",
        date,
      })
    )?.list,
  );

  const target = { listId: list.id, groceryId: grocery.id };
  const removal = { listId: list.id, groceryIds: [grocery.id] };
  expect(await write("remove_shopping_items", removal)).toEqual({ removed: 0 });
  await write("add_shopping_items", { listId: list.id, items: [{ groceryId: grocery.id, packages: 2 }] });
  await write("set_shopping_item", { ...target, checked: true });
  expect(
    await write("add_shopping_items", { listId: list.id, items: [{ groceryId: grocery.id }] }),
  ).toMatchObject({ conflicts: [{ checked: true, packages: 2 }] });
  const order = await db.prepare("SELECT revision FROM shopping_order").first<string>("revision");
  const route = await write("set_shopping_order", { expectedRevision: order, aisles: ["Dry"], items: [] });
  const storedOrder = await db.prepare("SELECT revision FROM shopping_order").first<string>("revision");
  expect(storedOrder).not.toBe(order);
  expect(route).toEqual({ ok: true, revision: storedOrder });
  await write("set_shopping_order", { expectedRevision: route.revision, aisles: ["Other"], items: [] });
  expect(await write("remove_shopping_items", removal)).toEqual({ removed: 1 });
  await remove("delete_shopping_list", renamed);
  await remove("delete_recipe", updatedB);
  await remove("delete_recipe", updatedA);
  await remove("delete_collection", collection);
  await remove("delete_grocery", grocery);
  await write("support_update", {
    ticketId,
    updateId: randomUUID(),
    statusSeq: 1,
    status: "done",
    text: "Done",
  });

  for (const replay of replays) await replay();
  expect(
    await db
      .prepare(`SELECT count(*) FROM marcus_actions a JOIN mcp_idempotency i
    ON a.receipt=json_extract(i.result,'$.receipt') WHERE a.message_id=? AND a.author_id='shannon-sub'`)
      .bind(messageId)
      .first("count(*)"),
  ).toBe(replays.length);
  expect(await db.prepare("SELECT count(*) FROM cooking_events").first("count(*)")).toBe(3);
  expect(await db.prepare("SELECT count(*) FROM recipes").first("count(*)")).toBe(0);
}, 30000);

it("runs each of Marcus's changes once per Idempotency-Key and records whom it acted for", async () => {
  const { token } = await login(marcusClient, ["support"]);

  if (!token) throw new Error("No support token");
  const ticketId = randomUUID();
  const messageId = randomUUID();
  await site("shannon", "/api/marcus/tickets", { ticketId, messageId, text: "Add a lentil soup recipe" });

  const recipe = soup;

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
  const [first, concurrent] = await Promise.all([
    create("task-1", { recipes: [recipe] }),
    create("task-1", { recipes: [recipe] }),
  ]);

  const replay = await create("task-1", { recipes: [recipe] });
  expect(concurrent).toEqual(first);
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
