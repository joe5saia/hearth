import { beforeAll, beforeEach, afterAll, expect, it } from "vitest";
import { convertV4MiniflareOptions, type V4WorkerdStructuredLog } from "miniflare";
import { TestWorker as Miniflare, type JsonBody } from "./fixtures/test-worker";
import { snapshotTables, writeRace } from "./fixtures/write-race";
import { recipeMcp } from "../src/mcp";
import { rolldown } from "rolldown";
import { readFile, readdir } from "node:fs/promises";
import { Schema } from "effect";
import { HouseholdSchema, MatchReportSchema, GroceryItemSchema, RecipeSchema } from "../src/domain";

let worker: Miniflare;

let mode = "success";

let calls = 0;

let activeCalls = 0;

let peakCalls = 0;

let beforeSelect: (() => Promise<void>) | undefined;

let modelGate: Promise<void> | undefined;

let delayedModel: Promise<void> | undefined;

function delayModel(ms: number) {
  delayedModel = new Promise<void>((resolve) => setTimeout(resolve, ms));

  return delayedModel;
}

const seen = new Set<string>();

const histories: Record<string, readonly { recipeTitle: string; ingredientName: string }[]>[] = [];

const logs: V4WorkerdStructuredLog[] = [];

const matchingEventBase = { runId: Schema.String };

const elapsed = { elapsedMs: Schema.Number };

const matchingEventSchema = Schema.Union([
  Schema.Struct({
    ...matchingEventBase,
    event: Schema.Literal("ingredient_matching_started"),
    scope: Schema.Literals(["recipe_draft", "new_recipes", "household"]),
    cfRay: Schema.NullOr(Schema.String),
    normalizationModel: Schema.String,
    selectionModel: Schema.String,
  }),
  Schema.Struct({
    ...matchingEventBase,
    event: Schema.Literal("ingredient_matching_batch_started"),
    recipes: Schema.Number,
    groceries: Schema.Number,
    ingredients: Schema.Number,
    eligible: Schema.Number,
    concurrency: Schema.Number,
  }),
  Schema.Struct({
    ...matchingEventBase,
    ...elapsed,
    event: Schema.Literal("ingredient_matching_progress"),
    eligible: Schema.Number,
    completed: Schema.Number,
    inFlight: Schema.Number,
    remaining: Schema.Number,
    proposedMatches: Schema.Number,
    unmatched: Schema.Number,
    failed: Schema.Number,
    normalizationCalls: Schema.Number,
    selectionCalls: Schema.Number,
    normalizationCacheHits: Schema.Number,
    selectionCacheHits: Schema.Number,
  }),
  Schema.Struct({
    ...matchingEventBase,
    ...elapsed,
    event: Schema.Literal("ingredient_matching_persisting"),
    changedRecipes: Schema.Number,
    proposedMatches: Schema.Number,
  }),
  Schema.Struct({
    ...matchingEventBase,
    ...elapsed,
    event: Schema.Literal("ingredient_matching_ingredient_failed"),
    recipeIndex: Schema.Number,
    ingredientIndex: Schema.Number,
    stage: Schema.String,
    reason: Schema.String,
    candidates: Schema.Number,
  }),
  Schema.Struct({
    ...matchingEventBase,
    event: Schema.Literal("ingredient_matching_failed"),
    stage: Schema.String,
    reason: Schema.String,
    elapsedMs: Schema.optional(Schema.Number),
  }),
  Schema.Struct({
    ...matchingEventBase,
    event: Schema.Literal("ingredient_matching_deadline"),
    failed: Schema.Number,
  }),
  Schema.Struct({
    ...matchingEventBase,
    ...MatchReportSchema.fields,
    event: Schema.Literal("ingredient_matching_completed"),
    outcome: Schema.Literals(["partial", "complete"]),
  }),
]);

const decodeMatchingEvent = Schema.decodeUnknownSync(matchingEventSchema);

const logEvents = () =>
  logs.flatMap(({ message }) =>
    message.startsWith('{"event":"ingredient_matching_') ? [decodeMatchingEvent(JSON.parse(message))] : [],
  );

const recipe = Schema.decodeSync(RecipeSchema)({
  id: "matching",
  title: "Onion salad",
  description: "A raw salad.",
  servings: 3,
  minutes: 20,
  category: "",
  photo: "",
  source: "",

  ingredients: [
    {
      name: "Chopped white oninos",
      originalText: "2 white onions, finely chopped",
      quantity: 2,
      unit: "each",
    },
    { name: "Chopped white oninos", quantity: 1, unit: "each", groceryItemId: null },
    { name: "Chopped white oninos", quantity: 1, unit: "each", groceryItemId: "yellow-0" },
  ],
  instructions: ["Use raw white onions in this salad, finely chopping them at home."],
});

const product = (id: string, name: string) =>
  Schema.decodeSync(GroceryItemSchema)({
    id,
    name,
    aliases: [],
    quantity: 3,
    unit: "each",
    aisle: "2",
    url: "",
  });

const catalog = [
  ...Array.from({ length: 60 }, (_, i) => product(`yellow-${i}`, `Brand ${i} yellow onion`)),
  product("white", "White onion"),
  product("powder", "Onion powder"),
];

async function send(path: string, method = "GET", body?: JsonBody, background = false, cancel = false) {
  const headers = new Headers({ "Content-Type": "application/json" });

  if (background) headers.set("X-Test-Background", "true");

  if (cancel) headers.set("X-Test-Cancel", "true");

  return worker.dispatchFetch(`http://localhost/api/${path}`, {
    method,
    headers: Object.fromEntries(headers),
    body: method === "GET" ? null : JSON.stringify(body ?? {}),
  });
}

async function sendAtCurrentRevision(
  path: string,
  method: string,
  body?: JsonBody,
  background = false,
  cancel = false,
) {
  const table = path.split("/")[0];

  if ((method === "PUT" || method === "DELETE") && ["recipes", "groceries"].includes(table)) {
    const input = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(body ?? {});

    if (!("expectedRevision" in input)) {
      const db = await worker.getD1Database("DB");
      const id = method === "DELETE" ? decodeURIComponent(path.slice(table.length + 1)) : input.id;
      const row = await db.prepare(`SELECT revision FROM ${table} WHERE id=?`).bind(id).first();

      const revision = row
        ? Schema.decodeUnknownSync(Schema.Struct({ revision: Schema.String }))(row).revision
        : null;

      body = { ...input, expectedRevision: revision };
    }
  }

  return send(path, method, body, background, cancel);
}

const state = async () => Schema.decodeUnknownSync(HouseholdSchema)(await (await send("household")).json());

function mcpInput(name: string, args: JsonBody, cancel = false, background = false, key?: string) {
  const headers = new Headers({
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": "tools/call",
    "Mcp-Name": name,
  });

  if (cancel) headers.set("X-Test-Cancel", "true");

  if (background) headers.set("X-Test-Background", "true");

  if (key) headers.set("Idempotency-Key", key);

  return {
    method: "POST",
    headers: Object.fromEntries(headers),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "matching-test", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  };
}

function mcpRequest(...args: Parameters<typeof mcpInput>) {
  return worker.dispatchFetch("http://localhost/mcp", mcpInput(...args));
}

const match = async () => {
  const previous = logEvents().filter((event) => event.event === "ingredient_matching_completed").length;
  const response = await send("groceries/match", "POST");
  expect(response.status, await response.clone().text()).toBe(200);

  const report = Schema.decodeUnknownSync(Schema.Struct({ report: MatchReportSchema }))(
    await response.json(),
  ).report;

  await expect
    .poll(() => logEvents().filter((event) => event.event === "ingredient_matching_completed").length)
    .toBe(previous + 1);
  expect(logEvents().at(-1)).toMatchObject(report);

  return report;
};

beforeAll(async () => {
  const bundle = await rolldown({ input: "tests/fixtures/matching-worker.ts", platform: "browser" });
  const result = await bundle.generate({ format: "esm" });
  await bundle.close();
  const entry = result.output.find((output) => output.type === "chunk" && output.isEntry);

  if (!entry || entry.type !== "chunk") throw new Error("Integration Worker bundle missing.");
  worker = new Miniflare(
    convertV4MiniflareOptions({
      handleStructuredLogs: (log) => logs.push(log),
      workers: [
        {
          name: "matching",
          modules: true,
          script: entry.code,
          compatibilityDate: "2026-09-08",
          d1Databases: ["DB"],
          bindings: { LOCAL_DEV: "true" },
          outboundService: async (request) => {
            calls++;
            await modelGate;

            if (mode === "deadline" && (await request.clone().text()).includes("Slow onion"))
              await delayModel(12_000);

            if (mode === "cancel") await delayModel(200);

            if (mode === "concurrency") {
              peakCalls = Math.max(peakCalls, ++activeCalls);
              await new Promise((resolve) => setTimeout(resolve, 20));
              activeCalls--;
            }

            if (mode === "outage") return new Response("Unavailable", { status: 503 });

            if (mode === "private-invalid-json") return new Response("private-model-response-secret");

            if (request.url.endsWith("llama-3.2-3b-instruct")) {
              if (mode === "timeout") await delayModel(16_000);

              if (mode === "partial") {
                const input = Schema.decodeUnknownSync(
                  Schema.Struct({ messages: Schema.Array(Schema.Struct({ content: Schema.String })) }),
                )(await request.json());

                const { ingredient } = Schema.decodeUnknownSync(Schema.Struct({ ingredient: Schema.String }))(
                  JSON.parse(input.messages[1].content),
                );

                if (ingredient === recipe.ingredients[0].name) return Response.json({ core: "" });
              }

              return Response.json({
                response: mode === "bad-normalization" ? { core: "" } : { core: "White Onion" },
              });
            }

            const input = Schema.decodeUnknownSync(
              Schema.Struct({
                state: Schema.Struct({
                  ingredient: Schema.Struct({ originalText: Schema.String }),
                  recipe: Schema.Struct({ instructions: Schema.Array(Schema.String) }),
                  linkedRecipeExamples: Schema.optional(
                    Schema.Record(
                      Schema.String,
                      Schema.Array(
                        Schema.Struct({ recipeTitle: Schema.String, ingredientName: Schema.String }),
                      ),
                    ),
                  ),
                }),
                questions: Schema.Struct({
                  product: Schema.Struct({ criteria: Schema.Record(Schema.String, Schema.String) }),
                }),
              }),
            )(await request.json());

            expect(input.state.ingredient.originalText).toBe(recipe.ingredients[0].originalText);
            expect(input.state.recipe.instructions).toEqual(recipe.instructions);

            for (const value of Object.values(input.questions.product.criteria)) seen.add(value);
            await beforeSelect?.();
            beforeSelect = undefined;

            if (mode === "bad-selection")
              return Response.json({ state: "Completed", result: { answers: {} } });

            if (mode.startsWith("suggestions") || mode === "history") {
              const criteria = input.questions.product.criteria;
              const white = Object.keys(criteria).find((key) => criteria[key].startsWith("White onion;"));

              const yellow = Object.keys(criteria).find((key) =>
                criteria[key].startsWith("Brand 0 yellow onion;"),
              );

              const third = Object.keys(criteria).find((key) =>
                criteria[key].startsWith("Brand 1 yellow onion;"),
              );

              if (white === undefined || yellow === undefined || third === undefined)
                throw new Error("Matching shortlist is missing an expected onion product.");

              if (input.state.linkedRecipeExamples) {
                histories.push(input.state.linkedRecipeExamples);

                if (mode === "suggestions-outage") return new Response("Unavailable", { status: 503 });

                if (mode === "history")
                  return Response.json({
                    answers: {
                      product: {
                        choice: yellow,
                        confidence: 0.93,
                        probabilities: { [yellow]: 0.95, [white]: 0.04, none: 0.01 },
                      },
                    },
                  });
              }

              return Response.json({
                answers: {
                  product: {
                    choice: mode === "suggestions-none" ? "none" : white,
                    confidence: 0.43,
                    probabilities: {
                      [white]: 0.46,
                      [yellow]: 0.32,
                      [third]: mode === "suggestions-invalid" ? -0.1 : 0.18,
                      none: mode === "suggestions-none" ? 0.8 : 0.04,
                    },
                  },
                },
              });
            }

            const choice =
              mode === "unknown-id"
                ? "p9999"
                : mode === "none"
                  ? "none"
                  : (Object.entries(input.questions.product.criteria).find(([, value]) =>
                      value.startsWith("White onion;"),
                    )?.[0] ?? "none");

            return Response.json({
              state: "Completed",
              result: {
                answers: {
                  product: { type: "choice", choice, confidence: mode === "uncertain" ? 0.69 : 0.99 },
                },
              },
            });
          },
        },
      ],
    }),
  );
  const db = await worker.getD1Database("DB");

  for (const file of (await readdir("migrations")).filter((file) => file.endsWith(".sql")).sort()) {
    const sql = await readFile(`migrations/${file}`, "utf8");
    await db.batch(
      sql
        .replace(/^--.*$/gm, "")
        .split(/;\s*\n(?=CREATE|INSERT|DROP|ALTER|UPDATE)|;\s*$/)
        .flatMap((value) => (value.trim() ? [db.prepare(value)] : [])),
    );
  }
}, 30_000);

beforeEach(async () => {
  mode = "success";
  calls = 0;
  activeCalls = 0;
  peakCalls = 0;
  beforeSelect = undefined;
  modelGate = undefined;
  delayedModel = undefined;
  seen.clear();
  histories.length = 0;
  logs.length = 0;
  const db = await worker.getD1Database("DB");
  await db.batch([
    db.prepare("DELETE FROM recipes"),
    db.prepare("DELETE FROM groceries"),
    db.prepare("DELETE FROM ingredient_match_cache"),
  ]);

  // These tables were just cleared: create explicitly without a redundant version read per fixture.
  for (const item of catalog)
    expect((await send("groceries", "PUT", { ...item, expectedRevision: null })).status).toBe(200);
  expect((await send("recipes", "PUT", { ...recipe, expectedRevision: null })).status).toBe(200);
});

afterAll(async () => {
  await worker?.dispose();
});

it("never renews permission to save a matching draft without a revision", async () => {
  const before = await state();
  expect((await send("recipes", "PUT", recipe)).status).toBe(409);
  expect(await state()).toEqual(before);
});

it.each([
  ["http", "history"],
  ["mcp", "history"],
  ["http", "outage"],
  ["mcp", "outage"],
  ["http", "conflict"],
  ["mcp", "conflict"],
  ["http", "cancel"],
  ["mcp", "cancel"],
])("saves through %s before background matching finishes (%s)", async (transport, outcome) => {
  mode = outcome;

  // Updating an existing recipe must not start AI work, even when background execution is available.
  const updated = await (transport === "http"
    ? sendAtCurrentRevision("recipes", "PUT", recipe, true)
    : mcpRequest(
        "update_recipes",
        {
          updates: [
            {
              id: recipe.id,
              expectedRevision: (await state()).recipes[0].revision ?? "missing",
              changes: { title: recipe.title },
            },
          ],
        },
        false,
        true,
      ));

  expect(updated.status).toBe(200);
  expect(logEvents()).toEqual([]);
  let release = () => {};

  modelGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { id: _id, ...input } = recipe;
  let responded = false;

  const pending = (
    transport === "http"
      ? sendAtCurrentRevision("recipes", "PUT", { ...input, id: "new-recipe" }, true, outcome === "cancel")
      : mcpRequest(
          "create_recipes",
          { recipes: [input, { ...input, title: "Second salad" }] },
          outcome === "cancel",
          true,
        )
  ).then((response) => {
    responded = true;

    return response;
  });

  let created: (typeof recipe)[] = [];

  try {
    // Inference cannot finish until released. A successful response here proves saves do not await it.
    await expect.poll(() => responded).toBe(true);
    const response = await pending;
    expect(response.status).toBe(200);

    // Cancellation can close MCP's response stream. Assert its saved state below instead of consuming it.
    if (transport === "mcp" && outcome !== "cancel") {
      const output = Schema.decodeUnknownSync(
        Schema.Struct({
          result: Schema.Struct({
            structuredContent: Schema.Struct({ recipes: Schema.Array(RecipeSchema) }),
          }),
        }),
      )(await response.json());

      expect(output.result.structuredContent.recipes).toHaveLength(2);
    }

    created = (await state()).recipes.filter((saved) => saved.id !== recipe.id);
    expect(created).toHaveLength(transport === "http" ? 1 : 2);

    for (const saved of created) expect(saved.ingredients).toEqual(recipe.ingredients);
    await expect.poll(() => calls).toBeGreaterThan(0);

    if (outcome === "cancel")
      await expect.poll(() => logs.some((entry) => entry.message === "test_request_aborted")).toBe(true);

    if (outcome === "conflict") {
      for (const saved of created)
        expect(
          (
            await sendAtCurrentRevision("recipes", "PUT", {
              ...saved,
              ingredients: [{ ...saved.ingredients[0], groceryItemId: null }, ...saved.ingredients.slice(1)],
            })
          ).status,
        ).toBe(200);
    }
  } finally {
    release();
    await pending;
    await expect
      .poll(() => logEvents().some((event) => event.event === "ingredient_matching_completed"))
      .toBe(true);
  }

  const saved = await state();
  // An older unmatched recipe provides history but must not itself be matched.
  expect(saved.recipes.find((entry) => entry.id === recipe.id)).toEqual({
    ...recipe,
    revision: expect.any(String),
  });

  for (const original of created) {
    const actual = saved.recipes.find((entry) => entry.id === original.id);
    expect(actual).toEqual({
      ...original,
      revision: expect.any(String),
      ingredients: [
        outcome === "history"
          ? {
              ...recipe.ingredients[0],
              groceryItemId: "yellow-0",
              grocerySuggestions: ["white", "yellow-0", "yellow-1"],
            }
          : outcome === "conflict"
            ? { ...recipe.ingredients[0], groceryItemId: null }
            : outcome === "cancel"
              ? { ...recipe.ingredients[0], groceryItemId: "white" }
              : recipe.ingredients[0],
        ...recipe.ingredients.slice(1),
      ],
    });
  }

  if (outcome === "history")
    expect(histories[0].p1).toContainEqual({
      recipeTitle: recipe.title,
      ingredientName: recipe.ingredients[2].name,
    });
  expect(logEvents().at(-1)).toMatchObject({
    attempted: created.length,
    matched: outcome === "history" || outcome === "cancel" ? created.length : 0,
    failed: outcome === "outage" ? created.length : 0,
    conflicts: outcome === "conflict" ? created.length : 0,
  });

  if (outcome === "cancel") expect(logs.some((entry) => entry.message === "test_model_aborted")).toBe(false);
});

it("rejects stale browser ingredient replacements after matching, then accepts a refreshed edit", async () => {
  const input = { ...recipe, id: "stale-edit" };
  let release = () => {};

  modelGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  expect((await send("recipes", "PUT", { ...input, expectedRevision: null }, true)).status).toBe(200);
  const original = (await state()).recipes.find((entry) => entry.id === input.id);
  release();

  if (!original?.revision) throw new Error("Missing original revision");
  await expect
    .poll(
      async () =>
        (await state()).recipes.find((entry) => entry.id === input.id)?.ingredients[0].groceryItemId,
    )
    .toBe("white");
  const current = (await state()).recipes.find((entry) => entry.id === input.id);

  if (!current?.revision) throw new Error("Background matching recipe is missing from household state.");
  expect(current.revision).not.toBe(original.revision);
  expect(
    (await send("recipes", "PUT", { ...input, minutes: 45, expectedRevision: original.revision }, true))
      .status,
  ).toBe(409);
  expect((await state()).recipes.find((entry) => entry.id === input.id)).toEqual(current);
  expect(
    (await send("recipes", "PUT", { ...current, minutes: 45, expectedRevision: current.revision }, true))
      .status,
  ).toBe(200);
  const edited = (await state()).recipes.find((entry) => entry.id === input.id);
  expect(edited).toEqual({ ...current, minutes: 45, revision: expect.any(String) });

  if (!edited?.revision) throw new Error("Missing edited revision");
  // An explicit Auto-match edit remains possible; omission of the new link is not treated as preservation.
  expect((await send("recipes", "PUT", { ...input, expectedRevision: edited.revision }, true)).status).toBe(
    200,
  );
  expect((await state()).recipes.find((entry) => entry.id === input.id)?.ingredients).toEqual(
    input.ingredients,
  );
  expect((await sendAtCurrentRevision(`recipes/${input.id}`, "DELETE")).status).toBe(200);
  expect((await send("recipes", "PUT", { ...input, expectedRevision: original.revision }, true)).status).toBe(
    409,
  );
  expect((await state()).recipes.some((entry) => entry.id === input.id)).toBe(false);
});

it("starts only one background run for overlapping saves of the same new ID", async () => {
  let release = () => {};

  modelGate = new Promise<void>((resolve) => {
    release = resolve;
  });

  try {
    const responses = await Promise.all(
      Array.from({ length: 8 }, () =>
        send("recipes", "PUT", { ...recipe, id: "overlap", expectedRevision: null }, true),
      ),
    );

    expect(responses.map((response) => response.status).sort()).toEqual([200, ...Array(7).fill(409)]);
    expect(logEvents().filter((event) => event.event === "ingredient_matching_started")).toHaveLength(1);
  } finally {
    release();
    await expect
      .poll(() => logEvents().filter((event) => event.event === "ingredient_matching_completed").length)
      .toBe(1);
  }

  expect((await state()).recipes.find((entry) => entry.id === "overlap")?.ingredients[0].groceryItemId).toBe(
    "white",
  );
});

it("persists completed background decisions when slow inference exceeds the deadline", async () => {
  mode = "deadline";

  const input = {
    ...recipe,
    id: "deadline",
    ingredients: [recipe.ingredients[0], { ...recipe.ingredients[0], name: "Slow onion" }],
  };

  expect((await sendAtCurrentRevision("recipes", "PUT", input, true)).status).toBe(200);
  await expect
    .poll(() => logEvents().some((event) => event.event === "ingredient_matching_completed"), {
      timeout: 25_000,
    })
    .toBe(true);
  expect(logEvents().some((event) => event.event === "ingredient_matching_deadline")).toBe(true);
  expect(logEvents().at(-1)).toMatchObject({ matched: 1, failed: 1, outcome: "partial" });
  const expected = [{ ...input.ingredients[0], groceryItemId: "white" }, input.ingredients[1]];
  expect((await state()).recipes.find((entry) => entry.id === input.id)?.ingredients).toEqual(expected);
  // The late upstream response must not write after the partial result has committed.
  expect(delayedModel).toBeDefined();
  await delayedModel;
  expect((await state()).recipes.find((entry) => entry.id === input.id)?.ingredients).toEqual(expected);
}, 30_000);

it.each(["success", "history", "outage"])(
  "syncs only an unsaved recipe draft, preserving manual choices and household data (%s)",
  async (scenario) => {
    mode = scenario;
    const other = { ...recipe, id: "other-recipe", title: "Untouched onion salad" };
    expect((await sendAtCurrentRevision("recipes", "PUT", other)).status).toBe(200);
    const before = await state();

    const draft = {
      ...recipe,
      title: "Unsaved dinner",
      ingredients: [
        { ...recipe.ingredients[0], name: "Finely diced white onoin", quantity: 7 },
        ...recipe.ingredients.slice(1),
      ],
    };

    const response = await send("recipes/match", "POST", draft);
    expect(response.status, await response.clone().text()).toBe(200);

    const result = Schema.decodeUnknownSync(
      Schema.Struct({ recipe: RecipeSchema, report: MatchReportSchema }),
    )(await response.json());

    expect(result.report).toMatchObject({
      attempted: 1,
      matched: scenario === "outage" ? 0 : 1,
      failed: scenario === "outage" ? 1 : 0,
    });
    expect(result.recipe).toMatchObject({ title: draft.title, instructions: draft.instructions });
    expect(result.recipe.ingredients[0]).toMatchObject({
      name: draft.ingredients[0].name,
      quantity: 7,
      unit: "each",
    });
    expect(result.recipe.ingredients[0].groceryItemId).toBe(
      scenario === "outage" ? undefined : scenario === "history" ? "yellow-0" : "white",
    );
    expect(result.recipe.ingredients.slice(1)).toEqual(draft.ingredients.slice(1));
    expect(await state()).toEqual(before);

    if (scenario !== "outage") {
      expect((await sendAtCurrentRevision("recipes", "PUT", result.recipe)).status).toBe(200);
      const after = await state();
      const saved = after.recipes.find((entry) => entry.id === recipe.id);
      expect(saved?.title).toBe(draft.title);
      expect(saved?.ingredients[0]).toEqual({
        ...draft.ingredients[0],
        groceryItemId: scenario === "history" ? "yellow-0" : "white",
      });
      expect(saved?.ingredients.slice(1)).toEqual(draft.ingredients.slice(1));
      expect(after.recipes.find((entry) => entry.id === other.id)).toEqual(
        before.recipes.find((entry) => entry.id === other.id),
      );
    }
  },
);

it.each(["exact", "ai"])("keeps near-limit recipe inputs readable after %s linking", async (kind) => {
  const input = {
    ...recipe,
    ingredients: [
      { ...recipe.ingredients[0], name: kind === "exact" ? "White onion" : recipe.ingredients[0].name },
    ],
    instructions:
      kind === "exact"
        ? [...Array.from({ length: 99 }, () => "🥘".repeat(4770)), "."]
        : [...recipe.instructions],
    photo: kind === "ai" ? "data:image/png;base64," : recipe.photo,
  };

  // Exact linking can grow large structured content. AI context is intentionally bounded;
  // its near-limit input uses an upload, which is now extracted before inference.
  const padding = 1_899_999 - new TextEncoder().encode(JSON.stringify(input)).length;

  if (kind === "exact")
    input.instructions[99] += "🥘".repeat(Math.floor(padding / 4)) + "a".repeat(padding % 4);
  else input.photo += "A".repeat(Math.floor(padding / 4) * 4);
  expect(new TextEncoder().encode(JSON.stringify(input)).length).toBeGreaterThan(1_899_995);
  expect((await sendAtCurrentRevision("recipes", "PUT", input)).status).toBe(200);

  if (kind === "ai") expect(await match()).toMatchObject({ matched: 1 });

  const response = await send("household");
  expect(response.status, await response.clone().text()).toBe(200);
  const saved = Schema.decodeUnknownSync(HouseholdSchema)(await response.json()).recipes[0];
  expect(saved.ingredients[0].groceryItemId).toBe("white");

  if (kind === "exact")
    expect(new TextEncoder().encode(JSON.stringify(saved)).length).toBeGreaterThan(1_900_000);
  else {
    expect(saved.photo).toMatch(/^\/photos\/upload-[a-p]{64}\.jpg$/);
    expect(new TextEncoder().encode(JSON.stringify(saved)).length).toBeLessThan(1000);
  }

  const mcpResponse = await mcpRequest("get_recipes", { ids: [recipe.id] });
  expect(mcpResponse.status).toBe(200);

  const mcpResult = Schema.decodeUnknownSync(
    Schema.Struct({
      result: Schema.Struct({ structuredContent: Schema.Struct({ recipes: Schema.Array(RecipeSchema) }) }),
    }),
  )(await mcpResponse.json());

  expect(mcpResult.result.structuredContent.recipes).toEqual([saved]);
  // Oversized structured input still fails; compact uploaded-photo references remain editable.
  expect((await sendAtCurrentRevision("recipes", "PUT", saved)).status).toBe(kind === "exact" ? 400 : 200);
});

it.each(["http", "mcp"])(
  "propagates %s cancellation to inference without subsequent matching writes",
  async (transport) => {
    mode = "cancel";

    const response = await (transport === "mcp"
      ? mcpRequest("match_groceries", {}, true)
      : worker.dispatchFetch("http://localhost/api/groceries/match", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Test-Cancel": "true" },
          body: "{}",
        }));

    expect(response.status).toBe(499);
    await expect.poll(() => logs.some((entry) => entry.message === "test_model_aborted")).toBe(true);
    // Wait beyond the upstream response. Cancellation must stop selection and persistence,
    // not merely stop the transport from delivering the result.
    expect(delayedModel).toBeDefined();
    await delayedModel;
    expect(calls).toBe(1);
    expect((await state()).recipes[0].ingredients).toEqual(recipe.ingredients);
    const db = await worker.getD1Database("DB");
    expect(await db.prepare("SELECT COUNT(*) AS count FROM ingredient_match_cache").first("count")).toBe(0);
    expect(logEvents().some((event) => event.event === "ingredient_matching_completed")).toBe(false);

    mode = "success";
    expect(await match()).toMatchObject({ matched: 1, failed: 0, normalizationCalls: 1, selectionCalls: 1 });
  },
);

it("persists a non-first selection from 60+ candidates with original context, while preserving explicit decisions and amounts", async () => {
  const report = await match();
  expect(report).toMatchObject({
    attempted: 1,
    matched: 1,
    failed: 0,
    conflicts: 0,
    normalizationCalls: 1,
    selectionCalls: 1,
  });
  expect(report.candidates).toBeGreaterThan(60);
  const actual = (await state()).recipes[0];
  expect(actual.ingredients).toEqual([
    { ...recipe.ingredients[0], groceryItemId: "white" },
    ...recipe.ingredients.slice(1),
  ]);
  expect(actual.instructions).toEqual(recipe.instructions);
  const events = logEvents();
  expect(events.map((event) => event.event)).toEqual([
    "ingredient_matching_started",
    "ingredient_matching_batch_started",
    "ingredient_matching_progress",
    "ingredient_matching_persisting",
    "ingredient_matching_completed",
  ]);
  expect(new Set(events.map((event) => event.runId)).size).toBe(1);
  expect(events[0]).toMatchObject({
    normalizationModel: "@cf/meta/llama-3.2-3b-instruct",
    selectionModel: "typesafe/jev",
  });
  expect(events[1]).toMatchObject({ recipes: 1, groceries: 62, ingredients: 3, eligible: 1, concurrency: 1 });
  expect(events[2]).toMatchObject({ completed: 1, inFlight: 0, remaining: 0, proposedMatches: 1 });
  expect(events[3]).toMatchObject({ changedRecipes: 1, proposedMatches: 1 });
  expect(events[4]).toMatchObject({ outcome: "complete", matched: 1 });
  const text = JSON.stringify(logs);

  for (const value of [recipe.title, recipe.description, recipe.ingredients[0].name, ...recipe.instructions])
    expect(text).not.toContain(value);
});

it("deduplicates identical in-flight model work across recipes", async () => {
  for (const id of ["duplicate-1", "duplicate-2"])
    expect((await sendAtCurrentRevision("recipes", "PUT", { ...recipe, id })).status).toBe(200);
  expect(await match()).toMatchObject({
    attempted: 3,
    matched: 3,
    normalizationCalls: 1,
    selectionCalls: 1,
    normalizationCacheHits: 2,
    selectionCacheHits: 2,
  });
  expect(calls).toBe(2);

  for (const actual of (await state()).recipes)
    expect(actual.ingredients).toEqual([
      { ...recipe.ingredients[0], groceryItemId: "white" },
      ...recipe.ingredients.slice(1),
    ]);
});

it("logs intermediate progress while running independent ingredients with at most three upstream requests", async () => {
  mode = "concurrency";
  const db = await worker.getD1Database("DB");
  await db.prepare("DELETE FROM recipes").run();

  for (let index = 0; index < 28; index++)
    expect(
      (
        await sendAtCurrentRevision("recipes", "PUT", {
          ...recipe,
          id: `parallel-${index}`,
          ingredients: [{ ...recipe.ingredients[0], name: `${recipe.ingredients[0].name} ${index}` }],
        })
      ).status,
    ).toBe(200);
  expect(await match()).toMatchObject({
    attempted: 28,
    matched: 28,
    normalizationCalls: 28,
    selectionCalls: 28,
  });
  expect(peakCalls).toBeGreaterThan(1);
  expect(peakCalls).toBeLessThanOrEqual(3);
  const progress = logEvents().filter((event) => event.event === "ingredient_matching_progress");
  expect(progress).toHaveLength(2);
  expect(progress[0]).toMatchObject({ eligible: 28, completed: 25, remaining: 3, proposedMatches: 25 });
  expect(progress[1]).toMatchObject({ completed: 28, remaining: 0, inFlight: 0, proposedMatches: 28 });

  for (const actual of (await state()).recipes) expect(actual.ingredients[0].groceryItemId).toBe("white");
});

it("reuses both persistent caches, but invalidates selection when recipe context or catalog changes", async () => {
  await match();
  expect((await sendAtCurrentRevision("recipes", "PUT", recipe)).status).toBe(200);
  expect(await match()).toMatchObject({
    matched: 1,
    normalizationCalls: 0,
    selectionCalls: 0,
    normalizationCacheHits: 1,
    selectionCacheHits: 1,
  });
  expect(
    (await sendAtCurrentRevision("recipes", "PUT", { ...recipe, title: "A different salad" })).status,
  ).toBe(200);
  expect(await match()).toMatchObject({ normalizationCalls: 0, selectionCalls: 1 });
  expect(
    (await sendAtCurrentRevision("groceries", "PUT", { ...catalog[60], aliases: ["white onions"] })).status,
  ).toBe(200);
  expect((await sendAtCurrentRevision("recipes", "PUT", recipe)).status).toBe(200);
  expect(await match()).toMatchObject({ normalizationCalls: 0, selectionCalls: 1 });
  const db = await worker.getD1Database("DB");
  await db.prepare("UPDATE ingredient_match_cache SET created_at=unixepoch()-604801").run();
  expect((await sendAtCurrentRevision("recipes", "PUT", recipe)).status).toBe(200);
  expect(await match()).toMatchObject({ normalizationCalls: 1, selectionCalls: 1 });
});

it("rejects corrupt cached decisions without making saved recipes unreadable", async () => {
  mode = "history";
  expect(
    (
      await sendAtCurrentRevision("recipes", "PUT", {
        ...recipe,
        id: "history",
        ingredients: [{ ...recipe.ingredients[0], groceryItemId: "white" }],
      })
    ).status,
  ).toBe(200);
  expect(await match()).toMatchObject({ matched: 1, selectionCalls: 2 });
  const db = await worker.getD1Database("DB");

  const { results } = await db
    .prepare("SELECT key,value FROM ingredient_match_cache WHERE key LIKE 'j%'")
    .all();

  const cached = Schema.decodeUnknownSync(
    Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.String })),
  )(results);

  expect(cached).toHaveLength(2);

  for (const { prefix, decision } of [
    { prefix: "j2:", decision: { id: null, suggestions: ["white", "white"] } },
    { prefix: "j2:", decision: { id: null, suggestions: ["white", "yellow-0", "yellow-1", "yellow-2"] } },
    { prefix: "j2:", decision: { id: "missing", suggestions: [] } },
    { prefix: "j2:", decision: { id: null, suggestions: ["missing"] } },
    // Powder is in the catalog, but not in the contextual shortlist.
    { prefix: "jh1:", decision: { id: "powder", suggestions: [] } },
    { prefix: "jh1:", decision: { id: null, suggestions: ["powder"] } },
  ]) {
    for (const row of cached)
      await db
        .prepare("UPDATE ingredient_match_cache SET value=? WHERE key=?")
        .bind(row.key.startsWith(prefix) ? JSON.stringify(decision) : row.value, row.key)
        .run();
    expect((await sendAtCurrentRevision("recipes", "PUT", recipe)).status).toBe(200);
    const previousCalls = calls;
    expect(await match()).toMatchObject({ matched: 0, unmatched: 0, failed: 1, selectionCalls: 0 });
    expect(calls).toBe(previousCalls);
    const actual = (await state()).recipes.find((entry) => entry.id === recipe.id);
    expect(actual?.ingredients).toEqual([
      prefix === "jh1:"
        ? { ...recipe.ingredients[0], grocerySuggestions: ["white", "yellow-0", "yellow-1"] }
        : recipe.ingredients[0],
      ...recipe.ingredients.slice(1),
    ]);
  }
});

it("leaves uncertain, absent, malformed and unavailable model results unlinked without caching failures", async () => {
  const db = await worker.getD1Database("DB");

  for (const failure of ["uncertain", "none", "bad-normalization", "bad-selection", "unknown-id", "outage"]) {
    await db.prepare("DELETE FROM ingredient_match_cache").run();
    logs.length = 0;
    mode = failure;
    const report = await match();
    expect(report.matched).toBe(0);
    expect(report.failed).toBe(["uncertain", "none"].includes(failure) ? 0 : 1);
    expect((await state()).recipes[0].ingredients).toEqual(recipe.ingredients);
    const failures = logEvents().filter((event) => event.event === "ingredient_matching_ingredient_failed");
    expect(failures).toHaveLength(report.failed);

    if (report.failed) {
      expect(failures[0]).toMatchObject({
        stage: ["bad-normalization", "outage"].includes(failure) ? "normalization" : "selection",
        reason:
          failure === "bad-normalization"
            ? "invalid_normalization"
            : failure === "bad-selection"
              ? "invalid_response"
              : failure === "unknown-id"
                ? "invalid_selection"
                : "dependency_or_internal_error",
        recipeIndex: 0,
        ingredientIndex: 0,
      });
      expect(logEvents().at(-1)).toMatchObject({ outcome: "partial", failed: 1, matched: 0 });
    }
  }

  mode = "success";
  expect(await match()).toMatchObject({ matched: 1, normalizationCalls: 1, selectionCalls: 1 });
});

it("shares failed in-flight work without cancelling healthy ingredients, then retries failures on the next run", async () => {
  mode = "partial";
  expect((await sendAtCurrentRevision("recipes", "PUT", { ...recipe, id: "duplicate" })).status).toBe(200);
  expect(
    (
      await sendAtCurrentRevision("recipes", "PUT", {
        ...recipe,
        id: "healthy",
        ingredients: [{ ...recipe.ingredients[0], name: "Fresh white onion, chopped" }],
      })
    ).status,
  ).toBe(200);

  expect(await match()).toMatchObject({
    attempted: 3,
    matched: 1,
    failed: 2,
    normalizationCalls: 2,
    selectionCalls: 1,
  });
  expect(calls).toBe(3);
  const after = (await state()).recipes;
  const healthy = after.find((entry) => entry.id === "healthy");

  if (!healthy) throw new Error("Healthy matching recipe is missing from household state.");
  expect(healthy.ingredients[0].groceryItemId).toBe("white");

  for (const id of [recipe.id, "duplicate"]) {
    const saved = after.find((entry) => entry.id === id);

    if (!saved) throw new Error(`Matching recipe ${id} is missing from household state.`);
    expect(saved.ingredients).toEqual(recipe.ingredients);
  }

  mode = "success";
  expect(await match()).toMatchObject({
    attempted: 2,
    matched: 2,
    failed: 0,
    normalizationCalls: 1,
    selectionCalls: 1,
    normalizationCacheHits: 1,
    selectionCacheHits: 1,
  });
  expect(calls).toBe(5);

  for (const entry of (await state()).recipes) expect(entry.ingredients[0].groceryItemId).toBe("white");
});

it("times out inference without persisting a late response and retries the ingredient on a later run", async () => {
  mode = "timeout";
  expect(await match()).toMatchObject({ attempted: 1, matched: 0, failed: 1, selectionCalls: 0 });
  expect(logEvents().find((event) => event.event === "ingredient_matching_ingredient_failed")).toMatchObject({
    stage: "normalization",
    reason: "timeout",
  });
  // Let the deliberately slow upstream finish; its late result must not reach D1.
  expect(delayedModel).toBeDefined();
  await delayedModel;
  expect((await state()).recipes[0].ingredients).toEqual(recipe.ingredients);
  const db = await worker.getD1Database("DB");
  expect(await db.prepare("SELECT COUNT(*) AS count FROM ingredient_match_cache").first("count")).toBe(0);

  mode = "success";
  expect(await match()).toMatchObject({ matched: 1, failed: 0, normalizationCalls: 1, selectionCalls: 1 });
}, 25_000);

it("persists ranked suggestions without linking, reuses them, and clears them on explicit selection", async () => {
  mode = "suggestions";
  expect(await match()).toMatchObject({ matched: 0, unmatched: 1, selectionCalls: 1 });
  let actual = (await state()).recipes[0];
  expect(actual.ingredients[0]).toEqual({
    ...recipe.ingredients[0],
    grocerySuggestions: ["white", "yellow-0", "yellow-1"],
  });
  expect(actual.ingredients.slice(1)).toEqual(recipe.ingredients.slice(1));
  expect(histories).toEqual([]); // The current recipe's own linked onion is not history.
  expect(await match()).toMatchObject({ matched: 0, unmatched: 1, selectionCalls: 0 });
  expect(
    (
      await sendAtCurrentRevision("recipes", "PUT", {
        ...actual,
        ingredients: actual.ingredients.map((item, index) =>
          index ? item : { ...item, groceryItemId: "yellow-1" },
        ),
      })
    ).status,
  ).toBe(200);
  actual = (await state()).recipes[0];
  expect(actual.ingredients[0]).toEqual({ ...recipe.ingredients[0], groceryItemId: "yellow-1" });
  expect(await match()).toMatchObject({ attempted: 0 });

  const db = await worker.getD1Database("DB");

  for (const value of ["suggestions-none", "suggestions-invalid"]) {
    mode = value;
    await db.prepare("DELETE FROM ingredient_match_cache").run();
    await sendAtCurrentRevision("recipes", "PUT", recipe);
    expect(await match()).toMatchObject({ matched: 0, failed: value === "suggestions-invalid" ? 1 : 0 });
    expect((await state()).recipes[0].ingredients).toEqual(recipe.ingredients);
  }
});

it("uses at most ten distinct other recipes per shortlisted product and invalidates contextual cache on history edits", async () => {
  mode = "history";

  for (let index = 0; index < 12; index++) {
    const ingredient = {
      name: `White onion example ${index}`,
      quantity: 1,
      unit: "each",
      groceryItemId: "white",
    };

    await sendAtCurrentRevision("recipes", "PUT", {
      ...recipe,
      id: `history-${index}`,
      title: `History ${String(index).padStart(2, "0")}`,
      ingredients: [ingredient, ingredient],
    });
  }

  const yellowRecipe = {
    ...recipe,
    id: "yellow-history",
    title: "Yellow dinner",
    ingredients: [{ name: "Diced yellow onion", quantity: 2, unit: "each", groceryItemId: "yellow-0" }],
  };

  await sendAtCurrentRevision("recipes", "PUT", yellowRecipe);
  expect(await match()).toMatchObject({ matched: 1, selectionCalls: 2 });
  expect(histories).toHaveLength(1);
  expect(histories[0]).toEqual({
    p0: Array.from({ length: 10 }, (_, index) => ({
      recipeTitle: `History ${String(index).padStart(2, "0")}`,
      ingredientName: `White onion example ${index}`,
    })),
    p1: [{ recipeTitle: "Yellow dinner", ingredientName: "Diced yellow onion" }],
    p2: [],
  });
  expect((await state()).recipes.find((r) => r.id === recipe.id)?.ingredients[0]).toEqual({
    ...recipe.ingredients[0],
    groceryItemId: "yellow-0",
    grocerySuggestions: ["white", "yellow-0", "yellow-1"],
  });
  await sendAtCurrentRevision("recipes", "PUT", recipe);
  expect(await match()).toMatchObject({ matched: 1, selectionCalls: 0, selectionCacheHits: 2 });
  await sendAtCurrentRevision("recipes", "PUT", {
    ...yellowRecipe,
    title: "Renamed dinner",
    ingredients: [{ ...yellowRecipe.ingredients[0], name: "New ingredient context" }],
  });
  await sendAtCurrentRevision("recipes", "PUT", recipe);
  expect(await match()).toMatchObject({ matched: 1, selectionCalls: 1 });
  expect(histories.at(-1)?.p1).toEqual([
    { recipeTitle: "Renamed dinner", ingredientName: "New ingredient context" },
  ]);
});

it("keeps suggestions when the history pass fails, retries it, and guards suggestion-only writes against concurrent edits", async () => {
  mode = "suggestions-outage";
  await sendAtCurrentRevision("recipes", "PUT", {
    ...recipe,
    id: "history",
    title: "Other recipe",
    ingredients: [{ ...recipe.ingredients[0], groceryItemId: "white" }],
  });
  expect(await match()).toMatchObject({ matched: 0, failed: 1, selectionCalls: 2 });
  expect((await state()).recipes.find((r) => r.id === recipe.id)?.ingredients[0].grocerySuggestions).toEqual([
    "white",
    "yellow-0",
    "yellow-1",
  ]);
  mode = "history";
  expect(await match()).toMatchObject({ matched: 1, failed: 0, selectionCalls: 1 });

  const db = await worker.getD1Database("DB");
  await db.prepare("DELETE FROM recipes WHERE id='history'").run();
  await db.prepare("DELETE FROM ingredient_match_cache").run();
  await sendAtCurrentRevision("recipes", "PUT", recipe);
  await db.prepare("INSERT INTO collections(id,name) VALUES('matching-category','Changed category')").run();
  mode = "suggestions";
  beforeSelect = async () => {
    await db.prepare("UPDATE recipes SET category='Changed category' WHERE id=?").bind(recipe.id).run();
  };

  expect(await match()).toMatchObject({ matched: 0, conflicts: 1 });
  expect((await state()).recipes[0].ingredients).toEqual(recipe.ingredients);
});

async function matchWithReplay(key: string) {
  const db = await worker.getD1Database("DB");
  await db
    .prepare(`INSERT INTO marcus_tickets(id,title,opened_by,opened_by_name)
    VALUES('matching','Match groceries','member','Member') ON CONFLICT(id) DO NOTHING`)
    .run();

  const run = async () => (await mcpRequest("match_groceries", {}, false, false, key)).json();
  const first = await run();
  const attempts = calls;
  expect(attempts).toBeGreaterThan(0);
  expect(await run()).toEqual(first);
  expect(calls).toBe(attempts);

  return Schema.decodeUnknownSync(
    Schema.Struct({
      result: Schema.Struct({ structuredContent: Schema.Struct({ report: MatchReportSchema }) }),
    }),
  )(first).result.structuredContent.report;
}

it.each(["late", "lost"] as const)("freezes mixed matching at the D1 boundary: %s", async (answer) => {
  const db = await worker.getD1Database("DB");
  const other = { ...recipe, id: "second", title: "Another salad" };
  expect((await send("recipes", "PUT", { ...other, expectedRevision: null })).status).toBe(200);
  // Warm the actual inference cache, then repeat the original proposal without a model call.
  expect(await match()).toMatchObject({ matched: 2 });
  await db.prepare("UPDATE recipes SET ingredients=?").bind(JSON.stringify(recipe.ingredients)).run();
  const ticketId = crypto.randomUUID();
  const message = { ticketId, messageId: crypto.randomUUID(), authorId: "member", authorName: "Member" };
  await db
    .prepare(
      "INSERT INTO marcus_tickets(id,title,opened_by,opened_by_name) VALUES(?,'Match','member','Member')",
    )
    .bind(ticketId)
    .run();
  const snapshot = snapshotTables(db, "recipes", "marcus_actions", "mcp_idempotency", "event_outbox");
  const [, audits, receipts] = await snapshot();
  let calls = 0;

  const ai = {
    run: () => {
      calls++;
      throw new Error("Unexpected cache miss");
    },
  };

  const first = await writeRace(db, {
    table: "recipes",
    answer,
    snapshot,
    request: new Request("http://localhost/mcp", mcpInput("match_groceries", {}, false, false, ticketId)),
    async send(connection, input) {
      const response = await recipeMcp(
        connection,
        ai,
        undefined,
        undefined,
        undefined,
        {},
        {
          household: true,
          ticket: { principal: "support", message },
        },
      ).fetch(input);

      return response.json();
    },
    async before() {
      const change = await db
        .prepare("UPDATE recipes SET title='Changed' WHERE id=? RETURNING id")
        .bind(recipe.id)
        .all();

      expect(change.results).toEqual([{ id: recipe.id }]);
    },
    async committed() {
      const [rows, actions, keys, outbox] = await snapshot();
      expect(rows[0]).toMatchObject({ title: "Changed", ingredients: JSON.stringify(recipe.ingredients) });
      expect(rows[1].ingredients).toContain('"groceryItemId":"white"');
      expect(actions).toHaveLength(audits.length + 1);
      expect(keys).toHaveLength(receipts.length + 1);
      expect(outbox).toHaveLength(0);
    },
    async later() {
      await db.prepare("UPDATE recipes SET title=? WHERE id=?").bind(recipe.title, recipe.id).run();
      await db.prepare("DELETE FROM recipes WHERE id=?").bind(other.id).run();
    },
  });

  expect(calls).toBe(0);
  expect(first).toMatchObject({ result: { structuredContent: { report: { matched: 1, conflicts: 1 } } } });
});

it("replays Marcus's committed matching conflicts without rerunning inference", async () => {
  const db = await worker.getD1Database("DB");
  beforeSelect = async () => {
    await db.prepare("UPDATE recipes SET title='Changed' WHERE id=?").bind(recipe.id).run();
  };

  const report = await matchWithReplay("match");
  expect(report).toMatchObject({ matched: 0, conflicts: 1 });

  // Earlier Workers stored adjusted counts with no per-recipe misses. Replay those exact counts once.
  const saved = await db
    .prepare(
      "UPDATE mcp_idempotency SET result=json_set(result,'$.data',json(?)) WHERE key='match' RETURNING key",
    )
    .bind(JSON.stringify({ ok: true, report }))
    .all();

  expect(saved.results).toEqual([{ key: "match" }]);
  const attempts = calls;
  const replay = await mcpRequest("match_groceries", {}, false, false, "match");
  expect(await replay.json()).toMatchObject({ result: { structuredContent: { ok: true, report } } });
  expect(calls).toBe(attempts);
  expect((await state()).recipes[0].ingredients).toEqual(recipe.ingredients);
});

it.each(["http", "marcus"])(
  "keeps repeated matches and conflicts with their recipe when one recipe changes (%s)",
  async (transport) => {
    const [automatic, excluded, linked] = recipe.ingredients;
    const stale = { ...recipe, ingredients: [automatic, excluded, automatic, linked] };

    const current = {
      ...recipe,
      id: "another",
      title: "Another salad",
      ingredients: [linked, automatic, automatic, excluded, automatic],
    };

    expect((await sendAtCurrentRevision("recipes", "PUT", stale)).status).toBe(200);
    expect((await sendAtCurrentRevision("recipes", "PUT", current)).status).toBe(200);
    const db = await worker.getD1Database("DB");
    beforeSelect = async () => {
      beforeSelect = undefined;
      await db.prepare("UPDATE recipes SET title='Changed salad' WHERE id=?").bind(stale.id).run();
    };

    const report = transport === "http" ? await match() : await matchWithReplay("mixed");
    expect(report).toMatchObject({ attempted: 5, matched: 3, conflicts: 2, failed: 0 });
    const { recipes } = await state();
    const changed = recipes.find(({ id }) => id === stale.id);
    expect(changed?.title).toBe("Changed salad");
    expect(changed?.ingredients).toEqual(stale.ingredients);
    const white = { ...automatic, groceryItemId: "white" };
    expect(recipes.find(({ id }) => id === current.id)?.ingredients).toEqual([
      linked,
      white,
      white,
      excluded,
      white,
    ]);
  },
);

it("skips stale selections when another writer changes recipe instructions", async () => {
  const db = await worker.getD1Database("DB");
  beforeSelect = async () => {
    await db
      .prepare("UPDATE recipes SET instructions=? WHERE id=?")
      .bind(JSON.stringify(["Use different ingredients."]), recipe.id)
      .run();
  };

  expect(await match()).toMatchObject({ matched: 0, conflicts: 1 });
  const actual = (await state()).recipes[0];
  expect(actual.ingredients).toEqual(recipe.ingredients);
  expect(actual.instructions).toEqual(["Use different ingredients."]);
  expect(logEvents().find((event) => event.event === "ingredient_matching_persisting")).toMatchObject({
    proposedMatches: 1,
  });
  expect(logEvents().at(-1)).toMatchObject({ outcome: "partial", matched: 0, conflicts: 1 });
});

it("skips stale selections when another writer deletes or edits a product", async () => {
  const db = await worker.getD1Database("DB");
  beforeSelect = async () => {
    await db.prepare("DELETE FROM groceries WHERE id='white'").run();
  };

  expect(await match()).toMatchObject({ matched: 0, conflicts: 1 });
  expect((await state()).recipes[0].ingredients).toEqual(recipe.ingredients);
  expect((await sendAtCurrentRevision("groceries", "PUT", catalog[60])).status).toBe(200);
  await db.prepare("DELETE FROM ingredient_match_cache").run();
  beforeSelect = async () => {
    await db.prepare("UPDATE groceries SET name='Red onion' WHERE id='white'").run();
  };

  expect(await match()).toMatchObject({ matched: 0, conflicts: 1 });
});

it("batches oversized candidate sets and compares finalists without truncating candidates", async () => {
  for (const item of catalog) {
    const aliases = Array.from({ length: 8 }, (_, i) => `${i} ${"onion ".repeat(20)}`.trim());
    expect((await sendAtCurrentRevision("groceries", "PUT", { ...item, aliases })).status).toBe(200);
  }

  expect(await match()).toMatchObject({ matched: 1, failed: 0 });
  expect(calls).toBeGreaterThan(2);

  for (const item of catalog) expect([...seen].some((value) => value.startsWith(`${item.name};`))).toBe(true);
});

it("fails oversized recipe context safely instead of truncating instructions or recursing indefinitely", async () => {
  const instructions = Array.from({ length: 4 }, () => "Follow this instruction. ".repeat(400));
  expect((await sendAtCurrentRevision("recipes", "PUT", { ...recipe, instructions })).status).toBe(200);
  expect(await match()).toMatchObject({
    attempted: 1,
    matched: 0,
    failed: 1,
    normalizationCalls: 1,
    selectionCalls: 0,
  });
  const actual = (await state()).recipes[0];
  expect(actual.ingredients).toEqual(recipe.ingredients);
  // Saves trim each step; nothing else is cut.
  expect(actual.instructions).toEqual(instructions.map((step) => step.trim()));
  expect(logEvents().find((event) => event.event === "ingredient_matching_ingredient_failed")).toMatchObject({
    stage: "selection",
    reason: "context_too_large",
  });
});

it("does not leak invalid model output into failure logs", async () => {
  mode = "private-invalid-json";
  expect(await match()).toMatchObject({ failed: 1, matched: 0 });
  expect(logEvents().find((event) => event.event === "ingredient_matching_ingredient_failed")).toMatchObject({
    stage: "normalization",
    reason: "invalid_response",
  });
  expect(JSON.stringify(logs)).not.toContain("private-model-response-secret");
});

it("logs no-work completion with distinct run IDs and only validated Ray IDs", async () => {
  await match();
  const runIds = new Set(logEvents().map((event) => event.runId));

  for (const ray of ["a43d8ff52b41e5d0-IAD", "private-header-secret"]) {
    logs.length = 0;

    const response = await worker.dispatchFetch("http://localhost/api/groceries/match", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Cf-Ray": ray },
    });

    expect(response.status).toBe(200);
    await expect.poll(() => logEvents().at(-1)?.event).toBe("ingredient_matching_completed");
    const events = logEvents();
    const started = events[0];

    if (started.event !== "ingredient_matching_started")
      throw new Error("Matching run did not begin with its started event.");
    expect(started.cfRay).toBe(ray === "private-header-secret" ? null : ray);
    expect(runIds.has(events[0].runId)).toBe(false);
    runIds.add(events[0].runId);
    expect(events.find((event) => event.event === "ingredient_matching_batch_started")).toMatchObject({
      eligible: 0,
      concurrency: 0,
    });
    expect(events.at(-1)).toMatchObject({
      attempted: 0,
      matched: 0,
      failed: 0,
      normalizationCalls: 0,
      selectionCalls: 0,
      outcome: "complete",
    });
    expect(JSON.stringify(logs)).not.toContain("private-header-secret");
  }
});

it("logs persistence failure without claiming proposed matches were saved", async () => {
  const db = await worker.getD1Database("DB");
  await db.exec(
    "CREATE TRIGGER matching_write_failure BEFORE UPDATE OF ingredients ON recipes BEGIN SELECT RAISE(ABORT, 'private-database-error-secret'); END;",
  );

  try {
    expect((await send("groceries/match", "POST")).status).toBe(500);
    await expect.poll(() => logEvents().at(-1)?.event).toBe("ingredient_matching_failed");
    expect(logEvents().at(-1)).toMatchObject({ stage: "persistence", reason: "database_error" });
    expect(logEvents().some((event) => event.event === "ingredient_matching_completed")).toBe(false);
    expect(JSON.stringify(logs)).not.toContain("private-database-error-secret");
    expect((await state()).recipes[0].ingredients).toEqual(recipe.ingredients);
  } finally {
    await db.exec("DROP TRIGGER matching_write_failure");
  }
});
