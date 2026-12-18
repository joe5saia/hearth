import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { randomBytes, createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { pathToFileURL } from "node:url";
import { Schema } from "effect";
import { z } from "zod";
import { readyGet } from "./readiness.ts";
import { CollectionSchema, GroceryItemSchema, RecipeSchema, IngredientSchema, MealSchema, GroceryId, ShoppingListSchema, ShoppingListItemSchema, ShoppingOrderSchema, MatchReportSchema } from "../src/domain.ts";

async function runPreview() {
  const root = ".wrangler/mcp-preview";
  const state = z.object({ url: z.url(), client_id: z.string(), client_secret: z.string() }).parse(JSON.parse(await readFile(`${root}/state.json`, "utf8")));
  const origin = state.url;
  const accessHeaders = { "CF-Access-Client-Id": state.client_id, "CF-Access-Client-Secret": state.client_secret };
  const redirectUri = "http://localhost:3456/callback";
  const deadline = performance.now() + 60_000;

  async function request(path: string, init: RequestInit = {}) {
    const url = new URL(path, origin);
    assert.equal(url.origin, origin, "Refusing cross-origin request");
    return fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(30000) });
  }

  async function login() {
    const resource = await readyGet(new URL("/.well-known/oauth-protected-resource/mcp", origin), [200], deadline);
    const { scopes_supported: scopes } = z.object({ scopes_supported: z.array(z.string()) }).parse(await resource.json());
    assert.deepEqual(scopes, ["recipes"], "Single household scope advertised");
    const clientId = `${origin}/test-client.json`;
    const verifier = Buffer.from(randomBytes(48)).toString("base64url");
    const oauthState = Buffer.from(randomBytes(24)).toString("base64url");
    const query = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope: scopes.join(" "), resource: `${origin}/mcp`, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state: oauthState });
    const page = await readyGet(new URL(`/authorize?${query}`, origin), [200], deadline, accessHeaders);
    const html = await page.text();
    const handle = html.match(/name="handle" value="([^"]+)"/)?.[1];
    assert.ok(handle, "Consent form handle");
    // Inert, credential-free capture for browser inspection; never persist a live consent handle.
    await writeFile(`${root}/consent.html`, html.replace(handle, "visual-inspection-only").replace('<form method="post" action="/authorize">', '<form onsubmit="return false">'));
    const cookies = page.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ");
    const form = new URLSearchParams({ handle, decision: "approve" });
    scopes.forEach((scope) => form.append("scope", scope));
    const approved = await request("/authorize", { method: "POST", headers: { ...accessHeaders, Cookie: cookies, Origin: origin }, body: form });
    await approved.body?.cancel();
    assert.equal(approved.status, 302, "Consent approval");
    const location = approved.headers.get("location");
    assert.ok(location, "Consent approval must include a callback location");
    const callback = new URL(location);
    assert.ok(callback.searchParams.get("state") === oauthState, "OAuth state matched");
    assert.ok(callback.searchParams.get("iss") === origin, "OAuth issuer matched");
    const code = callback.searchParams.get("code");
    assert.ok(code, "Consent callback must include an authorization code");
    const response = await request("/oauth/token", { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, redirect_uri: redirectUri, code, code_verifier: verifier, resource: `${origin}/mcp` }) });
    assert.equal(response.status, 200, "PKCE token exchange");
    const token = z.object({ access_token: z.string().min(1) }).parse(await response.json());
    assert.ok(token.access_token, "Access token issued");
    return { token: token.access_token, clientId };
  }

  async function rpc(token: string, method: string, params: Record<string, unknown> = {}, expectedProtocolError?: number) {
    const headers = new Headers({ Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": method });
    if (params.name) headers.set("Mcp-Name", String(params.name));
    const response = await request("/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "hearth-preview-test", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} } } }) });
    assert.equal(response.status, 200, `MCP ${method} HTTP status`);
    const message = z.object({ result: z.unknown().optional(), error: z.object({ code: z.number() }).optional() }).parse(await response.json());
    if (expectedProtocolError !== undefined) {
      assert.equal(message.error?.code, expectedProtocolError, `MCP ${method} rejected`);
      return message.error;
    }
    assert.ok(!message.error, `MCP ${method} protocol success`);
    return message.result;
  }

  const metadata = await readyGet(new URL("/.well-known/oauth-authorization-server", origin), [200], deadline);
  z.object({ issuer: z.literal(origin), token_endpoint: z.literal(`${origin}/oauth/token`), client_id_metadata_document_supported: z.literal(true) }).parse(await metadata.json());
  const anonymous = await readyGet(new URL("/mcp", origin), [401], deadline);
  await anonymous.body?.cancel();
  assert.match(anonymous.headers.get("WWW-Authenticate") ?? "", /^Bearer/i);
  const denied = await readyGet(new URL("/authorize", origin), [302, 401, 403], deadline);
  await denied.body?.cancel();
  // Check the actual token route before obtaining a single-use code. Discovery alone may already be live.
  const tokenRoute = await readyGet(new URL("/oauth/token", origin), [405], deadline);
  await tokenRoute.body?.cancel();
  assert.match(tokenRoute.headers.get("Allow") ?? "", /\bPOST\b/);
  const auth = await login();
  const { tag, matchingReport } = await checkHousehold((method, params) => rpc(auth.token, method, params), true);
  await writeFile(`${root}/evaluation.json`, JSON.stringify({ tag, count: 28, url: `${origin}/eval/mcp`, matchingReport }, null, 2));
  console.log(JSON.stringify({ checks: "Public discovery, Access consent, PKCE and household tool contracts passed", matchingReport, evaluationTag: tag, fixtures: 28, eval: `${origin}/eval/mcp` }, null, 2));
}

/** Runs the same post-login wire contracts in CI and on an empty Preview; leaves the evaluation recipes in its disposable D1. */
export async function checkHousehold(rpc: (method: string, params?: { name: string; arguments: Record<string, unknown> }) => Promise<unknown>, liveModels: boolean) {
  const wireProperty = z.object({ type: z.string() });
  const tools = z.object({ tools: z.array(z.object({ name: z.string(), outputSchema: z.object({ type: z.string() }).optional(), inputSchema: z.unknown() })) }).parse(await rpc("tools/list")).tools;
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    "add_demo_data", "add_shopping_items", "apply_cooking_day", "create_recipes", "create_shopping_list",
    "delete_collection", "delete_grocery", "delete_meal", "delete_recipe", "delete_shopping_list", "feedback",
    "get_cooking_day", "get_recipes", "get_shopping_list", "import_recipe", "list_collections", "list_groceries",
    "list_meals", "list_shopping_lists", "match_groceries", "propose_cooking_day", "remove_shopping_items",
    "save_collection", "save_grocery", "save_meal", "search_recipes", "set_shopping_item", "set_shopping_order",
    "update_cooking_task", "update_recipes", "update_shopping_list",
  ]);
  assert.ok(tools.every((tool) => tool.outputSchema?.type === "object"));
  const createTool = tools.find((tool) => tool.name === "create_recipes");
  assert.ok(createTool, "Recipe creation tool is advertised");
  const ingredientProperties = z.object({ properties: z.object({ recipes: z.object({ items: z.object({ properties: z.object({ ingredients: z.object({ items: z.object({ properties: z.object({ name: wireProperty, quantity: wireProperty, unit: wireProperty }) }) }) }) }) }) }) }).parse(createTool.inputSchema).properties.recipes.items.properties.ingredients.items.properties;
  assert.equal(ingredientProperties.name.type, "string", "Ingredient name is typed on the wire");
  assert.equal(ingredientProperties.quantity.type, "number", "Ingredient quantity is typed on the wire");
  assert.equal(ingredientProperties.unit.type, "string", "Ingredient unit is typed on the wire");
  // These response projections reuse domain schemas; MCP owns their envelope shapes.
  const recipesOutput = Schema.Struct({ recipes: Schema.Array(RecipeSchema) });
  const ok = Schema.Struct({ ok: Schema.Literal(true) });
  const outputs = {
    list_collections: Schema.Struct({ collections: Schema.Array(CollectionSchema) }),
    save_collection: Schema.Struct({ collection: CollectionSchema }),
    save_grocery: Schema.Struct({ grocery: GroceryItemSchema }),
    list_groceries: Schema.Struct({ groceries: Schema.Array(GroceryItemSchema) }),
    create_recipes: recipesOutput,
    update_recipes: recipesOutput,
    get_recipes: Schema.Struct({ ...recipesOutput.fields, missingIds: Schema.Array(Schema.String) }),
    search_recipes: Schema.Struct({ recipes: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, ingredients: Schema.Array(IngredientSchema) })), pagination: Schema.Struct({ total: Schema.Number, nextOffset: Schema.NullOr(Schema.Number), hasMore: Schema.Boolean }) }),
    match_groceries: Schema.Struct({ ...ok.fields, report: MatchReportSchema }),
    save_meal: Schema.Struct({ meal: MealSchema }),
    list_meals: Schema.Struct({ meals: Schema.Array(MealSchema) }),
    list_shopping_lists: Schema.Struct({ lists: Schema.Array(Schema.Struct({ ...ShoppingListSchema.fields, items: Schema.Number, checked: Schema.Number })) }),
    create_shopping_list: Schema.Struct({ list: ShoppingListSchema }),
    get_shopping_list: Schema.Struct({ list: ShoppingListSchema, items: Schema.Array(Schema.Struct({ key: Schema.String, groceryId: GroceryId, checked: Schema.Boolean, grocery: GroceryItemSchema, packages: ShoppingListItemSchema.fields.packages, sources: ShoppingListItemSchema.fields.sources })), shoppingOrder: ShoppingOrderSchema }),
    add_shopping_items: Schema.Struct({ added: Schema.Array(GroceryId), updated: Schema.Array(GroceryId), unchanged: Schema.Array(GroceryId), conflicts: Schema.Array(Schema.Struct({ groceryId: GroceryId, checked: Schema.Boolean, packages: Schema.Number })) }),
    remove_shopping_items: Schema.Struct({ removed: Schema.Number }),
    delete_recipe: ok, delete_grocery: ok, delete_collection: ok, delete_meal: ok,
    delete_shopping_list: ok, set_shopping_item: ok, set_shopping_order: ok,
  };
  const toolResult = z.object({ isError: z.boolean().optional(), content: z.array(z.object({ type: z.literal("text"), text: z.string() })), structuredContent: z.unknown().optional() });
  const call = async <N extends keyof typeof outputs>(name: N, args: Record<string, unknown>) => {
    const result = toolResult.parse(await rpc("tools/call", { name, arguments: args }));
    assert.ok(!result.isError, `${name} succeeded`);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    // Non-transforming output contracts validate without stripping extra wire fields,
    // so whole-recipe equality checks still detect unexpected changes.
    const structuredContent = result.structuredContent;
    assert.ok(Schema.is(outputs[name])(structuredContent), `${name} returned its expected output contract`);
    return structuredContent;
  };
  assert.equal((await call("search_recipes", { query: "" })).pagination.total, 0, "Use a fresh mcp:preview up --empty; never run fixture/bulk matching against seeded household data.");
  assert.equal((await call("list_groceries", {})).groceries.length, 0, "Use a fresh empty fixture grocery catalog.");
  const collections = await call("list_collections", {});
  for (const collection of [
    { id: "comfort", name: "Comfort food" },
    { id: "special", name: "Something special" },
    { id: "vegetarian", name: "Vegetarian" },
    { id: "weeknight", name: "Weeknight favorites" },
  ]) assert.ok(collections.collections.some((saved) => saved.id === collection.id && saved.name === collection.name), "Default collection remains available alongside eval fixtures");
  const tag = `Evaluation ${Date.now()}`;
  const fixture = (i: number) => ({ title: `${tag} ${String(i).padStart(2, "0")}`, servings: 3, minutes: 24 + i, category: "Vegetarian", ingredients: [{ name: "Chickpeas", quantity: 1.5, unit: "can" }, { name: "Lemon", quantity: 0.5, unit: "each" }], instructions: ["Rinse chickpeas.", "Mix with lemon."] });
  const withoutRevision = <T extends { readonly revision?: string | undefined }>({ revision: _revision, ...value }: T) => value;
  // Exercise real AI through the same OAuth token before adding bulk unlinked fixtures.
  async function liveMatching() {
    const { grocery: onion } = await call("save_grocery", { expectedRevision: null, name: "White onion", url: "", aisle: "Produce", quantity: 1, unit: "each", aliases: [] });
    const { recipes: [matching] } = await call("create_recipes", { recipes: [{ ...fixture(98), title: `${tag} onion salad`, instructions: ["Finely chop the raw white onions and serve."], ingredients: [
      { name: "Chopped white oninos", originalText: "2 white onions, finely chopped", quantity: 2, unit: "each" },
      { name: "White onion", quantity: 1, unit: "each", groceryItemId: null },
      { name: "White onion", quantity: 3, unit: "each", groceryItemId: onion.id },
    ] }] });
    assert.equal(matching.ingredients[0].groceryItemId, undefined, "Typo is not an exact save-time match");
    const { report: matchingReport } = await call("match_groceries", {});
    // The background run can also finish before this run takes its snapshot, or fill its cache.
    assert.ok(matchingReport.attempted === 0 || matchingReport.attempted === 1);
    assert.equal(matchingReport.matched + matchingReport.conflicts, matchingReport.attempted);
    assert.equal(matchingReport.failed, 0);
    assert.equal(typeof matchingReport.totalMs, "number");
    const matched = (await call("get_recipes", { ids: [matching.id] })).recipes[0];
    assert.deepEqual(withoutRevision(matched), {
      ...withoutRevision(matching), ingredients: [{ ...matching.ingredients[0], groceryItemId: onion.id }, ...matching.ingredients.slice(1)],
    }, "Only the automatic ingredient link changed; amounts, context, existing links and explicit null survived");
    await call("delete_recipe", { id: matching.id, expectedRevision: matched.revision });
    await call("delete_grocery", { id: onion.id, expectedRevision: onion.revision });
    return matchingReport;
  }
  const matchingReport = liveModels ? await liveMatching() : undefined;
  const a = await call("create_recipes", { recipes: Array.from({ length: 25 }, (_, i) => fixture(i)) });
  await call("create_recipes", { recipes: [fixture(25), fixture(26), fixture(27)] });
  const first = await call("search_recipes", { query: tag });
  assert.equal(first.recipes.length, 25); assert.equal(first.pagination.total, 28); assert.equal(first.pagination.nextOffset, 25);
  const end = await call("search_recipes", { query: tag, offset: first.pagination.nextOffset });
  assert.equal(end.recipes.length, 3); assert.equal(end.pagination.nextOffset, null);
  const empty = await call("search_recipes", { query: `${tag} impossible` });
  assert.equal(empty.pagination.total, 0); assert.equal(empty.pagination.hasMore, false);
  const fetched = await call("get_recipes", { ids: [a.recipes[1].id, "does-not-exist", a.recipes[0].id] });
  assert.deepEqual(fetched.missingIds, ["does-not-exist"]);
  assert.equal(fetched.recipes[0].id, a.recipes[1].id);
  const updated = await call("update_recipes", { updates: [{ id: a.recipes[0].id, expectedRevision: a.recipes[0].revision, changes: { minutes: 73 } }, { id: a.recipes[1].id, expectedRevision: a.recipes[1].revision, changes: { title: "Preview renamed" } }] });
  assert.deepEqual(withoutRevision(updated.recipes[0]), { ...withoutRevision(a.recipes[0]), minutes: 73 });
  assert.deepEqual(withoutRevision(updated.recipes[1]), { ...withoutRevision(a.recipes[1]), title: "Preview renamed" });
  const categorized = await call("update_recipes", { updates: [{ id: a.recipes[2].id, expectedRevision: a.recipes[2].revision, changes: { category: "Comfort food" } }] });
  assert.deepEqual(withoutRevision(categorized.recipes[0]), { ...withoutRevision(a.recipes[2]), category: "Comfort food" });
  const uncategorized = await call("update_recipes", { updates: [{ id: a.recipes[2].id, expectedRevision: categorized.recipes[0].revision, changes: { category: "" } }] });
  assert.deepEqual(withoutRevision(uncategorized.recipes[0]), { ...withoutRevision(a.recipes[2]), category: "" });

  // Exercise new shared-state capabilities through the same recipes OAuth grant.
  const { collection } = await call("save_collection", { expectedRevision: null, name: `${tag} collection` });
  const { grocery } = await call("save_grocery", { expectedRevision: null, name: `${tag} rice`, url: "", aisle: "Pantry", quantity: 400, unit: "g", aliases: [`${tag} grain`] });
  const { recipes: [planned] } = await call("create_recipes", { recipes: [{ ...fixture(99), category: collection.name, ingredients: [{ name: `${tag} grain`, quantity: 250, unit: "g" }] }] });
  assert.equal(planned.ingredients[0].groceryItemId, grocery.id);
  const { collection: renamed } = await call("save_collection", { id: collection.id, expectedRevision: collection.revision, name: `${tag} renamed` });
  assert.equal((await call("get_recipes", { ids: [planned.id] })).recipes[0].category, `${tag} renamed`);
  const { meal } = await call("save_meal", { expectedRevision: null, recipeId: planned.id, date: "2035-06-04", slot: "Dinner", scale: 2.5, note: "Live OAuth workflow" });
  const range = { start: meal.date, end: meal.date };
  assert.ok((await call("list_meals", range)).meals.some((entry) => entry.id === meal.id));
  const { list: shoppingTarget } = await call("create_shopping_list", { date: meal.date, label: `${tag} list` });
  const listId = shoppingTarget.id;
  const source = { title: planned.title, mealId: meal.id, date: meal.date };
  assert.deepEqual(await call("add_shopping_items", { listId, items: [{ groceryId: grocery.id, packages: 2, sources: [source] }] }), { added: [grocery.id], updated: [], unchanged: [], conflicts: [] });
  let shopping = await call("get_shopping_list", { listId });
  const item = shopping.items.find((entry) => entry.groceryId === grocery.id);
  assert.ok(item, "Added grocery appears on the dated list");
  assert.equal(item.packages, 2); assert.equal(item.checked, false); assert.deepEqual(item.sources, [source]);
  await call("set_shopping_item", { listId, groceryId: grocery.id, checked: true });
  assert.deepEqual((await call("add_shopping_items", { listId, items: [{ groceryId: grocery.id }] })).conflicts, [{ groceryId: grocery.id, checked: true, packages: 2 }], "Checked rows are reported, not overwritten");
  const { meal: scaled } = await call("save_meal", { ...meal, expectedRevision: meal.revision, scale: 3 });
  shopping = await call("get_shopping_list", { listId });
  assert.equal(shopping.items.find((entry) => entry.key === item.key)?.checked, true, "Meal edits do not change list rows");
  await call("set_shopping_order", { expectedRevision: shopping.shoppingOrder.revision, aisles: ["Pantry"], items: [item.key] });
  assert.deepEqual(withoutRevision((await call("get_shopping_list", { listId })).shoppingOrder), { aisles: ["Pantry"], items: [item.key] });
  assert.ok((await call("list_shopping_lists", {})).lists.some((entry) => entry.id === listId && entry.items === 1 && entry.checked === 1));
  assert.ok((await call("list_groceries", {})).groceries.some((entry) => entry.id === grocery.id));
  for (const [name, args] of [["delete_recipe", { id: planned.id, expectedRevision: "stale" }], ["delete_grocery", { id: grocery.id, expectedRevision: "stale" }], ["add_demo_data", { today: meal.date }], ["import_recipe", { url: "https://example.com/recipe" }]] as const) {
    assert.equal(toolResult.parse(await rpc("tools/call", { name, arguments: args })).isError, true, `${name} rejects unsafe operation`);
  }
  await call("delete_collection", { id: collection.id, expectedRevision: renamed.revision });
  const cleared = (await call("get_recipes", { ids: [planned.id] })).recipes[0];
  assert.equal(cleared.category, "");
  const currentMeal = (await call("list_meals", range)).meals.find(entry => entry.id === scaled.id);
  await call("delete_meal", { id: meal.id, expectedRevision: currentMeal?.revision });
  await call("delete_recipe", { id: planned.id, expectedRevision: cleared.revision });
  assert.equal((await call("remove_shopping_items", { listId, groceryIds: [grocery.id] })).removed, 1);
  await call("delete_grocery", { id: grocery.id, expectedRevision: grocery.revision });
  await call("set_shopping_order", { expectedRevision: (await call("get_shopping_list", { listId })).shoppingOrder.revision, aisles: [], items: [] });
  await call("delete_shopping_list", { id: listId, expectedRevision: shoppingTarget.revision });

  return { tag, matchingReport };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runPreview();
