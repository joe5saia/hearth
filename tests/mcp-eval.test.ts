import { beforeAll, afterAll, expect, it } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { rolldown } from "rolldown";
import { readFile, readdir } from "node:fs/promises";
import { generateKeyPair, exportJWK, SignJWT, type JWTPayload } from "jose";
import { z } from "zod";
import { CallToolRequestParamsSchema, CallToolResultSchema } from "@modelcontextprotocol/core";
import { Schema } from "effect";
import { CollectionSchema, RecipeSchema, RecipeId } from "../src/domain.ts";
import { checkHousehold } from "../tools/mcp-preview-test";
import { bufferResponse } from "./fixtures/test-worker";

const CollectionsOutput = Schema.Struct({ collections: Schema.Array(CollectionSchema) });

const RecipesOutput = Schema.Struct({ recipes: Schema.Array(RecipeSchema) });

const GetRecipesOutput = Schema.Struct({ ...RecipesOutput.fields, missingIds: Schema.Array(RecipeId) });

let worker: Miniflare;

let signingKey: CryptoKey;

let forgedKey: CryptoKey;

const origin = "https://preview.example.com";

const issuer = "https://ampcode.com/api/workload-identity";

const claims = {
  iss: issuer,
  aud: origin,
  sub: "user:owner:project:meal-planning:user:owner:thread:eval-a",
  project_id: "meal-planning",
  user_id: "owner",
  thread_id: "eval-a",
  token_use: "exchanged",
};

// An `undefined` override removes the claim, so `{ exp: undefined }` signs a token without an expiry.
const sign = (
  overrides: { readonly [Claim in keyof JWTPayload]?: JWTPayload[Claim] | undefined } = {},
  key = signingKey,
) =>
  new SignJWT(
    Object.fromEntries(
      Object.entries({ ...claims, exp: Math.floor(Date.now() / 1000) + 600, ...overrides }).filter(
        ([, value]) => value !== undefined,
      ),
    ),
  )
    .setProtectedHeader({ alg: "RS256", kid: "amp-test" })
    .sign(key);

async function request(
  bearer: string,
  method = "tools/list",
  params: Partial<Pick<z.infer<typeof CallToolRequestParamsSchema>, "name" | "arguments">> = {},
  path = "/eval/mcp",
  target = "preview",
  targetOrigin = origin,
) {
  const service = await worker.getWorker(target);

  const headers = new Headers({
    Authorization: `Bearer ${bearer}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  });

  if (params.name) headers.set("Mcp-Name", params.name);

  return service
    .fetch(targetOrigin + path, {
      method: "POST",
      headers: Object.fromEntries(headers),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "eval-smoke", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    })
    .then(bufferResponse);
}

beforeAll(async () => {
  const keys = await generateKeyPair("RS256");
  signingKey = keys.privateKey;
  forgedKey = (await generateKeyPair("RS256")).privateKey;
  const publicKeys = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: "amp-test", alg: "RS256" }] };
  const workers = [];

  for (const name of ["preview", "unconfigured", "production"]) {
    const bundle = await rolldown({
      input: name === "production" ? "src/mcp-worker.ts" : "tools/mcp-preview-worker.ts",
      platform: "browser",
      external: ["cloudflare:workers", "node:async_hooks"],
      resolve: { conditionNames: ["workerd", "browser", "import", "default"] },
    });

    const output = await bundle.generate({ format: "esm" });
    await bundle.close();
    const script = output.output.find((item) => item.type === "chunk");

    if (!script || script.type !== "chunk") throw new Error("Bundle missing");

    const config = {
      name,
      modules: true,
      script: script.code,
      compatibilityDate: "2026-09-08",
      compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
      d1Databases: ["DB"],
      kvNamespaces: ["OAUTH_KV"],
      bindings: {
        MCP_ORIGIN: origin,
        ACCESS_AUD: "oauth-test",
        AMP_EVAL_PROJECT_ID: name === "unconfigured" ? "" : "meal-planning",
        AMP_EVAL_USER_ID: "owner",
        // Production lists the owner for /amp/mcp; a Preview lists nobody.
        ...(name === "production" && {
          AMP_USER_IDS: "someone-else, owner",
          COOKING_WEBHOOK_PREFIXES: "https://ampcode.com/api/plugin-triggers/webhooks/",
        }),
      },
      outboundService: async (req: Request) =>
        req.url === `${issuer}/jwks.json`
          ? Response.json(publicKeys)
          : new Response("Not found", { status: 404 }),
    };

    workers.push(config);

    // "unmigrated" is a Preview whose database has no tables, so its cron sweep cannot do its work.
    if (name === "preview")
      workers.push(
        { ...config, name: "contracts", d1Databases: { DB: "contract-database" } },
        { ...config, name: "unmigrated", d1Databases: { DB: "unmigrated-database" } },
      );
  }

  worker = new Miniflare(convertV4MiniflareOptions({ workers }));

  for (const name of ["preview", "contracts"]) {
    const db = await worker.getD1Database("DB", name);

    for (const file of (await readdir("migrations")).filter((name) => name.endsWith(".sql")).sort()) {
      const sql = await readFile(`migrations/${file}`, "utf8");
      await db.batch(
        sql
          .replace(/^--.*$/gm, "")
          .split(/;\s*\n(?=CREATE|INSERT|DROP|ALTER|UPDATE)|;\s*$/)
          .filter((statement) => statement.trim())
          .map((statement) => db.prepare(statement)),
      );
    }
  }
}, 30000);

afterAll(async () => worker?.dispose());

it("runs the Preview household contract probes against an isolated Worker and D1", async () => {
  const bearer = await sign();
  await checkHousehold(async (method, params) => {
    const response = await request(bearer, method, params, "/eval/mcp", "contracts");
    expect(response.status).toBe(200);

    return z.object({ result: z.object({}).passthrough() }).parse(await response.json()).result;
  }, false);
});

it("lets separate authorized eval threads discover collections and patch recipes through real D1", async () => {
  const first = await sign();
  const second = await sign({ thread_id: "eval-b", sub: "user:owner:project:meal-planning:thread:eval-b" });
  const listed = await request(first, "tools/call", { name: "list_collections", arguments: {} });
  expect(listed.status).toBe(200);
  const collections = z.object({ result: CallToolResultSchema }).parse(await listed.json()).result;

  const collectionData = Schema.decodeUnknownSync(CollectionsOutput, { onExcessProperty: "error" })(
    collections.structuredContent,
  );

  expect(collectionData.collections).toEqual(
    [
      { id: "comfort", name: "Comfort food" },
      { id: "special", name: "Something special" },
      { id: "vegetarian", name: "Vegetarian" },
      { id: "weeknight", name: "Weeknight favorites" },
    ].map((collection) => ({ ...collection, revision: expect.any(String) })),
  );
  const content = collections.content[0];

  if (!content || content.type !== "text") throw new Error("Missing collections text content");
  expect(JSON.parse(content.text)).toEqual(collections.structuredContent);

  const created = await request(first, "tools/call", {
    name: "create_recipes",
    arguments: {
      recipes: [
        {
          title: "Identity eval soup",
          servings: 3,
          minutes: 27,
          category: "Vegetarian",
          ingredients: [{ name: "Lentils", quantity: 1.5, unit: "cup" }],
          instructions: ["Simmer lentils."],
        },
      ],
    },
  });

  expect(created.status).toBe(200);
  const createdResult = z.object({ result: CallToolResultSchema }).parse(await created.json()).result;

  const saved = Schema.decodeUnknownSync(RecipesOutput, { onExcessProperty: "error" })(
    createdResult.structuredContent,
  ).recipes[0];

  if (!saved) throw new Error("Missing created recipe");

  const updated = await request(second, "tools/call", {
    name: "update_recipes",
    arguments: {
      updates: [
        { id: saved.id, expectedRevision: saved.revision, changes: { category: "Something special" } },
      ],
    },
  });

  expect(updated.status).toBe(200);
  const updatedResult = z.object({ result: CallToolResultSchema }).parse(await updated.json()).result;

  const updatedRecipes = Schema.decodeUnknownSync(GetRecipesOutput, { onExcessProperty: "error" })(
    updatedResult.structuredContent,
  );

  expect(updatedRecipes.recipes[0]).toEqual({
    ...saved,
    category: "Something special",
    revision: expect.any(String),
  });

  const read = await request(await sign({ jti: "fresh-token" }), "tools/call", {
    name: "get_recipes",
    arguments: { ids: [saved.id] },
  });

  const readResult = z.object({ result: CallToolResultSchema }).parse(await read.json()).result;

  const readRecipes = Schema.decodeUnknownSync(GetRecipesOutput, { onExcessProperty: "error" })(
    readResult.structuredContent,
  );

  expect(readRecipes.recipes[0]).toEqual(updatedRecipes.recipes[0]);
  expect(readRecipes.recipes[0].revision).not.toBe(saved.revision);
});

it("rejects invalid identities before writes, fails closed without policy, and leaves production OAuth intact", async () => {
  const db = await worker.getD1Database("DB", "preview");
  await db
    .prepare(
      "INSERT INTO recipes(id,title,description,servings,minutes,category,photo,source,ingredients,instructions) VALUES('identity-control','Control','',1,1,'','','','[]','[]')",
    )
    .run();
  const before = (await db.prepare("SELECT * FROM recipes ORDER BY id").all()).results;

  const invalid = [
    "",
    "malformed",
    await sign({}, forgedKey),
    await sign({ iss: "https://other.example.com" }),
    await sign({ aud: "https://another-preview.example.com" }),
    await sign({ exp: Math.floor(Date.now() / 1000) - 1 }),
    await sign({ exp: undefined }),
    await sign({ nbf: Math.floor(Date.now() / 1000) + 60 }),
    await sign({ project_id: "other-project" }),
    await sign({ user_id: "other-user" }),
    await sign({ thread_id: "" }),
    await sign({ thread_id: undefined }),
    await sign({ token_use: "mcp" }),
  ];

  for (const bearer of invalid) {
    const denied = await request(bearer, "tools/call", {
      name: "update_recipes",
      arguments: { updates: [{ id: "identity-control", changes: { title: "Must not persist" } }] },
    });

    expect(denied.status).toBe(401);
    expect(await denied.json()).toEqual({ error: "invalid_token" });
  }

  expect((await db.prepare("SELECT * FROM recipes ORDER BY id").all()).results).toEqual(before);
  const valid = await sign();
  expect((await request(valid, "tools/list", {}, "/eval/mcp", "unconfigured")).status).toBe(401);
  expect(
    (await request(valid, "tools/list", {}, "/eval/mcp", "preview", "https://other.example.com")).status,
  ).toBe(421);
  expect((await request(valid, "tools/list", {}, "/mcp")).status).toBe(401);
  expect((await request(valid, "tools/list", {}, "/mcp", "production")).status).toBe(401);
  expect((await request(valid, "tools/list", {}, "/eval/mcp", "production")).status).toBe(404);

  // The cron stand-in takes the same identity and answers for the sweep it ran: done, or failed.
  expect((await request(valid, "tools/list", {}, "/eval/cron")).status).toBe(204);
  expect((await request(valid, "tools/list", {}, "/eval/cron", "unmigrated")).status).toBe(500);
  expect((await request("malformed", "tools/list", {}, "/eval/cron")).status).toBe(401);
  expect((await request(valid, "tools/list", {}, "/eval/cron", "production")).status).toBe(404);
});

it("signs a listed Amp user's threads in to production's /amp/mcp and refuses everyone else", async () => {
  // A remote MCP definition presents `mcp` and an orb's plugin presents `exchanged`; both reach the household
  // tools and cooking day events.
  for (const token_use of ["mcp", "exchanged"]) {
    const bearer = await sign({ token_use });
    const tools = await request(bearer, "tools/list", {}, "/amp/mcp", "production");
    expect(tools.status).toBe(200);

    expect(
      z
        .object({ result: z.object({ tools: z.array(z.object({ name: z.string() })) }) })
        .parse(await tools.json())
        .result.tools.map((tool) => tool.name),
    ).toContain("get_cooking_day");

    const events = await request(bearer, "events/list", {}, "/amp/mcp", "production");
    expect(JSON.stringify(await events.json())).toContain("cooking_day.changed");
  }

  const refused = [
    "",
    "malformed",
    await sign({}, forgedKey),
    await sign({ iss: "https://other.example.com" }),
    await sign({ aud: "https://another-preview.example.com" }),
    await sign({ exp: Math.floor(Date.now() / 1000) - 1 }),
    await sign({ user_id: "other-user" }),
    await sign({ user_id: undefined }),
    await sign({ user_id: "someone" }),
    await sign({ thread_id: "" }),
    await sign({ token_use: "id" }),
  ];

  for (const bearer of refused) {
    const denied = await request(bearer, "tools/list", {}, "/amp/mcp", "production");
    expect(denied.status).toBe(401);
    expect(await denied.json()).toEqual({ error: "invalid_token" });
  }

  // A Worker that lists no Amp user refuses every identity.
  expect((await request(await sign(), "tools/list", {}, "/amp/mcp", "preview")).status).toBe(401);
});
