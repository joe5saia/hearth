import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Schema } from "effect";
import { HouseholdSchema, type Household } from "../src/domain.ts";
import { smokeArgs } from "./smoke-args.ts";

// Supplied by task ui:setup, outside the production dependency graph.
// @ts-ignore External browser declarations.
import type * as Playwright from "/tmp/hearth-ui/node_modules/@playwright/test/index.d.ts";
// @ts-expect-error External browser runtime.
const { chromium, webkit, devices, expect }: typeof Playwright = await import("/tmp/hearth-ui/node_modules/@playwright/test/index.mjs");

const { url, only, selected } = smokeArgs();
const root = new URL(url).origin;
assert(["localhost", "127.0.0.1"].includes(new URL(root).hostname), "Disposable local fixtures only");
const artifacts = resolve(".amp/in/artifacts");
await mkdir(artifacts, { recursive: true });
const household = async () => Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
const original = await household();
const content = (data: Household) => JSON.parse(JSON.stringify(data, (key, value) => key === "revision" ? undefined : value));
const ids = { recipe: crypto.randomUUID(), meal: crypto.randomUUID(), grocery: crypto.randomUUID(), other: crypto.randomUUID(), collection: crypto.randomUUID(), list: crypto.randomUUID() };
const owned = [
  ["meals", "meals", ids.meal], ["recipes", "recipes", ids.recipe], ["shopping-lists", "shoppingLists", ids.list],
  ["groceries", "groceries", ids.grocery], ["groceries", "groceries", ids.other], ["collections", "collections", ids.collection],
] as const;

async function write(path: string, method: string, body: object, status = 200) {
  const response = await fetch(`${root}/api/${path}`, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  assert.equal(response.status, status, `${method} ${path}: ${await response.text()}`);
}

async function clean() {
  for (const [path, key, id] of owned) {
    const entry = (await household())[key].find(entry => entry.id === id);
    if (entry) await write(`${path}/${id}`, "DELETE", { expectedRevision: entry.revision });
  }
}

async function seed() {
  await write("collections", "PUT", { id: ids.collection, name: "State smoke collection", expectedRevision: null });
  await write("groceries", "PUT", { id: ids.grocery, name: "State smoke lentils", quantity: 500, unit: "g", aisle: "State smoke", url: "", aliases: [], expectedRevision: null });
  await write("recipes", "PUT", { id: ids.recipe, title: "State smoke soup", description: "Disposable two-device fixture", servings: 3, minutes: 20, category: "State smoke collection", photo: "", source: "", ingredients: [{ name: "Lentils", quantity: 100, unit: "g", groceryItemId: ids.grocery }], instructions: ["Simmer for twenty minutes."], expectedRevision: null });
  await write("meals", "PUT", { id: ids.meal, recipeId: ids.recipe, date: "2026-11-02", slot: "Dinner", scale: 1.5, note: "Add cauliflower", expectedRevision: null });
  await write("shopping-lists", "PUT", { id: ids.list, date: "2026-11-01", label: "State smoke", expectedRevision: null });
  await write(`shopping-lists/${ids.list}/items`, "POST", { items: [{ groceryId: ids.grocery }] });
}

let count = 0;
try {
  for (const [profile, engine, options] of [
    ["desktop", chromium, { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 }],
    ["iphone", webkit, { ...devices["iPhone 14"], deviceScaleFactor: 2 }],
  ] as const) {
    await seed();
    const browser = await engine.launch();
    const context = await browser.newContext(options);
    const a = await context.newPage();
    const b = await context.newPage();
    const errors: string[] = [];
    for (const page of [a, b]) page.on("pageerror", error => errors.push(error.message));
    const open = async (page: Playwright.Page, hash: string) => {
      await page.goto(`${root}/${hash}`, { waitUntil: "networkidle" });
      // Hash-only navigation need not remount the app; reload to capture a new editor base.
      await page.reload({ waitUntil: "networkidle" });
    };
    const resume = async (page: Playwright.Page, event = "focus") => {
      const response = page.waitForResponse(response => response.url().endsWith("/api/household"));
      await page.evaluate(event => {
        if (event === "visibilitychange") document.dispatchEvent(new Event(event));
        else window.dispatchEvent(new Event(event));
      }, event);
      await response;
    };
    const submit = async (page: Playwright.Page, label: string, path: string, status: number) => {
      const response = page.waitForResponse(response => new URL(response.url()).pathname === `/api/${path}` && response.request().method() !== "GET");
      await page.getByRole("button", { name: label, exact: true }).click();
      assert.equal((await response).status(), status);
      if (status === 409) await expect(page.getByRole("button", { name: "Load latest", exact: true })).toBeVisible();
    };
    const check = async (name: string, run: () => Promise<void>) => {
      if (!selected(`${profile}: ${name}`)) return;
      await run(); count++; console.log(`PASS ${profile}: ${name}`);
    };
    try {
      for (const race of ["removal", "filter", "aisle", "builder removal"]) {
        await check(`inline owner disappears via ${race}`, async () => {
          const path = `shopping-lists/${ids.list}/items`;
          const beans = crypto.randomUUID(), oil = crypto.randomUUID();
          const product = { quantity: 1, unit: "each", url: "", aliases: [], expectedRevision: null };
          const builder = race === "filter" || race === "builder removal";
          const aisle = race === "aisle";
          const mode = aisle ? "arrange" : builder ? "builder" : "list";
          try {
            await write("groceries", "PUT", { ...product, id: beans, name: "Beans", aisle: "Canned goods" });
            await write("groceries", "PUT", { ...product, id: oil, name: "Oil", aisle: "Oils" });
            await write(path, "POST", { items: [{ groceryId: beans, packages: 3 }, { groceryId: oil }] });
            await open(b, `#/shopping?list=${ids.list}&mode=${mode}`);
            const trigger = b.getByLabel(aisle ? "Rename Aisle Canned goods" : "Edit amount for Beans", { exact: true });
            const other = b.getByLabel(aisle ? "Rename Aisle Oils" : "Edit amount for Oil", { exact: true });
            const editor = b.locator(aisle ? ".aisle-rename" : ".purchase-amount-editor");
            const filter = b.getByLabel("Search grocery items", { exact: true });
            await trigger.click();
            await editor.locator("input").fill(aisle ? "Tins" : "2");
            await expect(other).toBeDisabled();
            if (race === "filter") await filter.fill("Oil");
            else {
              if (aisle) {
                const item = (await household()).groceries.find(item => item.id === beans);
                assert(item);
                await write("groceries", "PUT", { ...item, aisle: "Oils", expectedRevision: item.revision });
              } else await write(path, "DELETE", { groceryIds: [beans] });
              await resume(b);
            }
            if (race === "builder removal") {
              await expect(b.getByLabel("Add Beans to this list")).toBeVisible();
              console.log(`builder removal: save=${await editor.locator(".primary").isEnabled()} cancel=${await editor.locator(".secondary").isEnabled()}`);
              await expect(editor.locator(".primary")).toBeDisabled();
              await b.screenshot({ path: `${artifacts}/builder-removed-${profile}.png` });
              await editor.locator(".secondary").click();
            } else {
              await expect(editor).toHaveCount(0);
              const remove = b.getByLabel("Remove Oil from this list");
              console.log(`${race}: editors=${await editor.count()} nextEdit=${await other.isEnabled()}${aisle ? "" : ` remove=${await remove.isEnabled()}`}`);
              await expect(other).toBeEnabled();
              if (!aisle) await expect(remove).toBeEnabled();
            }
            if (race === "filter") {
              await filter.fill("");
              await expect(trigger).toBeVisible();
              await expect(editor).toHaveCount(0);
            }
            await other.click();
            await expect(editor.locator("input")).toHaveValue(aisle ? "Oils" : "1");
            await editor.locator(".secondary").click();
            const rows = (await household()).shoppingItems.filter(item => item.listId === ids.list);
            assert.equal(rows.find(item => item.groceryId === beans)?.packages, race.includes("removal") ? undefined : 3);
            assert.equal(rows.find(item => item.groceryId === oil)?.packages, 1);
          } finally {
            for (const id of [beans, oil]) {
              const item = (await household()).groceries.find(item => item.id === id);
              if (item) await write(`groceries/${id}`, "DELETE", { expectedRevision: item.revision });
            }
          }
        });
      }
      for (const race of ["check", "count", "count after refresh"]) {
        await check(`inline amount edit against a competing ${race}`, async () => {
          const path = `shopping-lists/${ids.list}/items/${ids.grocery}`;
          const amount = b.getByLabel("Edit amount for State smoke lentils");
          const draft = b.getByLabel("Packages to buy for State smoke lentils");
          const checking = race === "check";
          try {
            await write(path, "PATCH", { packages: 3 });
            await open(b, `#/shopping?list=${ids.list}`);
            await amount.click();
            await draft.fill("2");
            await write(path, "PATCH", checking ? { checked: 1 } : { packages: 5 });
            if (race === "count after refresh") {
              await resume(b);
              await expect(amount).toContainText("5 ×");
            }
            const response = b.waitForResponse(r => r.url().endsWith(`/api/${path}`) && r.request().method() === "PATCH");
            await b.locator(".purchase-amount-editor .primary").click();
            const result = await response;
            const saved = (await household()).shoppingItems.find(item => item.listId === ids.list && item.groceryId === ids.grocery);
            console.log(`inline ${race}: ${result.request().postData()} status=${result.status()} stored=${saved?.packages} checked=${saved?.checked}`);
            assert.equal(result.status(), checking ? 200 : 409);
            assert.equal(saved?.packages, checking ? 2 : 5);
            assert.equal(saved?.checked, checking ? 1 : 0);
            await expect(amount).toContainText(checking ? "2 ×" : "5 ×");
            if (checking) await expect(draft).toHaveCount(0);
            else {
              await expect(draft).toBeEnabled();
              await expect(draft).toHaveValue("2");
              await expect(b.getByRole("alert").first()).toContainText("amount changed");
            }
          } finally {
            await write(path, "PATCH", { packages: 1, checked: 0 });
          }
        });
      }
      await check("quick-add never switches lists when the opened list disappears", async () => {
        const target = crypto.randomUUID(), name = `Tomato ${target.slice(0, 8)}`;
        await write("shopping-lists", "PUT", { id: target, date: "2026-11-01", label: "Top up", expectedRevision: null });
        try {
          await open(b, `#/shopping?list=${target}`);
          await b.getByLabel("New household item").fill(name);
          await b.getByLabel("Add household item").click();
          await expect(b.getByLabel("Store product name")).toHaveValue(name);
          const list = (await household()).shoppingLists.find(item => item.id === target);
          assert(list);
          await write(`shopping-lists/${target}`, "DELETE", { expectedRevision: list.revision });
          await resume(b);
          await submit(b, "Save grocery item", "shopping-items", 400);
          await expect(b.getByRole("alert").first()).toContainText("nothing was saved");
          await expect(b.getByLabel("Store product name")).toHaveValue(name);
          assert(!(await household()).groceries.some(item => item.name === name));
        } finally {
          const current = await household();
          const list = current.shoppingLists.find(item => item.id === target);
          if (list) await write(`shopping-lists/${target}`, "DELETE", { expectedRevision: list.revision });
          for (const item of current.groceries.filter(item => item.name === name))
            await write(`groceries/${item.id}`, "DELETE", { expectedRevision: item.revision });
        }
      });
      await check("mixed receipt survives a failed refresh and Retry only reads", async () => {
        const path = `shopping-lists/${ids.list}/items`;
        const beans = crypto.randomUUID(), oil = crypto.randomUUID(), dinner = crypto.randomUUID();
        const requests: string[] = [];
        const observe = (request: Playwright.Request) => {
          if (request.url().endsWith(`/api/${path}`) || request.url().endsWith("/api/household")) requests.push(request.method());
        };
        try {
          for (const [id, name] of [[beans, "Beans"], [oil, "Oil"]])
            await write("groceries", "PUT", { id, name, quantity: 1, unit: "kg", aisle: "State smoke", url: "", aliases: [], expectedRevision: null });
          await write("recipes", "PUT", { id: dinner, title: "Bean stew", servings: 2, minutes: 15, category: "State smoke collection", description: "", photo: "", source: "", instructions: ["Cook."], ingredients: [
            { name: "Beans", groceryItemId: beans, quantity: 2, unit: "kg" }, { name: "Oil", groceryItemId: oil, quantity: 1, unit: "kg" },
          ], expectedRevision: null });
          await write(path, "POST", { items: [{ groceryId: beans, packages: 3 }] });
          await open(b, `#/shopping?list=${ids.list}&view=shopping-recipes`);
          const dialog = b.locator(".modal[data-open]");
          await dialog.getByRole("checkbox", { name: /Bean stew/ }).check();
          await dialog.getByRole("button", { name: "Review items" }).click();
          const row = dialog.locator(".shopping-review-item").filter({ hasText: "Beans" });
          await row.getByRole("checkbox").check();
          await expect(row.getByRole("spinbutton")).toHaveValue("2");
          await write(`${path}/${beans}`, "PATCH", { packages: 5 });
          b.on("request", observe);
          await b.route("**/api/household", route => route.abort(), { times: 1 });
          await submit(b, "Add 2 items", path, 200);
          const retry = b.getByRole("button", { name: "Retry", exact: true });
          await expect(retry).toBeVisible();
          const amount = b.getByLabel("Edit amount for Beans", { exact: true });
          const sources = b.locator(".item-info").filter({ hasText: "Beans" }).locator(".purchase-sources");
          const saved = (await household()).shoppingItems.find(item => item.groceryId === beans);
          console.log(`mixed: stored=${saved?.packages} displayed=${await amount.innerText()} rejectedSources=${await sources.count()} requests=${requests}`);
          assert.equal(saved?.packages, 5);
          assert.deepEqual(saved.sources, []);
          await expect(b.locator(".item-info").filter({ hasText: "Oil" })).toContainText("Bean stew");
          await expect(amount).toContainText("5 ×");
          await expect(sources).toHaveCount(0);
          await b.screenshot({ path: `${artifacts}/mixed-${profile}.png` });
          await retry.click();
          await expect(retry).toHaveCount(0);
          await expect(amount).toContainText("5 ×");
          assert.deepEqual(requests, ["POST", "GET", "GET"]);
          console.log(`mixed retry: requests=${requests}`);
        } finally {
          b.off("request", observe);
          await write(path, "DELETE", { groceryIds: [beans, oil] });
          for (const [resource, id] of [["recipes", dinner], ["groceries", beans], ["groceries", oil]] as const) {
            const entry = (await household())[resource].find(item => item.id === id);
            if (entry) await write(`${resource}/${id}`, "DELETE", { expectedRevision: entry.revision });
          }
        }
      });
      await check("a list missing its revision cannot become a create after deletion", async () => {
        const list = (await household()).shoppingLists.find(row => row.id === ids.list);
        assert(list);
        const page = await context.newPage();
        try {
          await page.route("**/api/household", async route => {
            const data = await household();
            await route.fulfill({ json: { ...data, shoppingLists: data.shoppingLists.map(row =>
              row.id === ids.list ? { ...row, revision: undefined } : row) } });
          });
          await page.goto(`${root}/#/shopping?list=${ids.list}&view=shopping-lists`, { waitUntil: "networkidle" });
          const edit = page.locator(".shopping-list-card").getByLabel(/Edit .*State smoke/);
          await expect(edit.or(page.getByText(/Household data couldn’t be loaded/)).first()).toBeVisible();
          if (await edit.isVisible()) {
            await edit.click();
            await page.locator(".shopping-list-card.editing input[maxlength]").fill("Stale edit");
            await write(`shopping-lists/${ids.list}`, "DELETE", { expectedRevision: list.revision });
            const response = page.waitForResponse(r => r.request().method() === "PUT");
            await page.getByRole("button", { name: "Save", exact: true }).click();
            const result = await response;
            console.log(`missing revision: PUT ${result.status()} expectedRevision=${result.request().postDataJSON().expectedRevision} recreated=${(await household()).shoppingLists.some(row => row.id === list.id)}`);
            assert.fail("A revisionless household must never open an editor");
          }
          await expect(page.getByText(/Household data couldn’t be loaded/).first()).toBeVisible();
        } finally { await page.close(); }
      });
      await check("list delete confirmation keeps the opened revision across resume", async () => {
        const list = (await household()).shoppingLists.find(row => row.id === ids.list);
        assert(list);
        await open(b, `#/shopping?list=${ids.list}&view=shopping-lists`);
        await b.locator(".shopping-list-card").getByLabel(/Edit .*State smoke/).click();
        const remove = b.getByRole("button", { name: "Delete list", exact: true });
        await remove.click();
        await write("shopping-lists", "PUT", { ...list, label: "Another shopper", expectedRevision: list.revision });
        await resume(b);
        const response = b.waitForResponse(r => r.request().method() === "DELETE");
        await remove.click();
        const result = await response;
        const remaining = (await household()).shoppingLists.find(row => row.id === list.id);
        console.log(`resumed delete: ${result.status()} originalGuard=${result.request().postDataJSON().expectedRevision === list.revision} kept=${remaining?.label}`);
        assert.equal(result.status(), 409);
        assert.equal(remaining?.label, "Another shopper");
        await write("shopping-lists", "PUT", { ...list, expectedRevision: remaining.revision });
      });
      await check("late amount result leaves a different rejected draft editable", async () => {
        await write("groceries", "PUT", { id: ids.other, name: "State smoke rice", quantity: 1, unit: "kg", aisle: "State smoke", url: "", aliases: [], expectedRevision: null });
        const path = `shopping-lists/${ids.list}/items`;
        await write(path, "POST", { items: [{ groceryId: ids.other }] });
        await open(b, `#/shopping?list=${ids.list}`);
        const edit = async (name: string, packages: string) => {
          await b.getByLabel(`Edit amount for State smoke ${name}`).click();
          await b.getByLabel(`Packages to buy for State smoke ${name}`).fill(packages);
          await b.locator(".purchase-amount-editor .primary").click();
        };
        let release = () => {};
        let captured = () => {};
        const gate = new Promise<void>(resolve => { release = resolve; });
        const committed = new Promise<void>(resolve => { captured = resolve; });
        await b.route(`**/api/${path}/${ids.grocery}`, async route => {
          const response = await route.fetch();
          assert.equal(response.status(), 200);
          captured();
          await gate;
          await route.fulfill({ response });
        });
        try {
          await edit("lentils", "4");
          await committed;
          await b.getByLabel("List Builder", { exact: true }).click();
          // Another shopper removed the rice. The second save must fail independently.
          await write(path, "DELETE", { groceryIds: [ids.other] });
          await edit("rice", "7");
          const refused = b.waitForResponse(response => response.url().endsWith(`${path}/${ids.other}`));
          release();
          assert.equal((await refused).status(), 400);
          await expect(b.locator(".shopping-save-status")).toHaveCount(0);
          const rice = b.getByLabel("Packages to buy for State smoke rice");
          console.log(`late response: lentils=200 rice=400 draft=${await rice.count() ? await rice.inputValue() : "closed"}`);
          await expect(rice).toHaveValue("7");
          await expect(rice).toBeEnabled();
          assert.equal((await household()).shoppingItems.find(row => row.groceryId === ids.grocery)?.packages, 4);
        } finally {
          release();
          await b.unroute(`**/api/${path}/${ids.grocery}`);
        }
      });
      await check("confirmed create retries only the failed read", async () => {
        await open(b, `#/shopping?list=${ids.list}&view=shopping-lists`);
        const label = `Weekend ${ids.list.slice(0, 8)}`;
        const requests: string[] = [];
        const observe = (request: Playwright.Request) => {
          if (/\/api\/(shopping-lists|household)$/.test(request.url())) requests.push(request.method());
        };
        b.on("request", observe);
        await b.route("**/api/household", route => route.abort(), { times: 1 });
        try {
          await b.getByPlaceholder("e.g. Top-up").fill(label);
          const create = b.getByRole("button", { name: "Create list", exact: true });
          await submit(b, "Create list", "shopping-lists", 200);
          await expect(b.getByRole("alert")).toContainText("was saved");
          const retry = b.getByRole("button", { name: "Retry", exact: true });
          console.log(`confirmed create: retry=${await retry.count()} createDisabled=${await create.isDisabled()} requests=${requests}`);
          await expect(create).toBeDisabled();
          await retry.click({ timeout: 3000 });
          await expect(b.getByLabel(/Shopping list: .*Weekend/)).toBeVisible();
          await b.waitForLoadState("networkidle");
          const lists = (await household()).shoppingLists.filter(list => list.label === label);
          console.log(`retry: requests=${requests} persisted=${lists.length}`);
          assert.deepEqual(requests, ["PUT", "GET", "GET"]);
          assert.equal(lists.length, 1);
        } finally {
          b.off("request", observe);
          for (const list of (await household()).shoppingLists.filter(list => list.label === label))
            await write(`shopping-lists/${list.id}`, "DELETE", { expectedRevision: list.revision });
        }
      });
      await check("lost write response reconciles against the household", async () => {
        const path = `shopping-lists/${ids.list}/items/${ids.grocery}`;
        await open(b, `#/shopping?list=${ids.list}&mode=focus`);
        let reads = 0;
        let writes = 0;
        await b.route("**/api/household", route => ++reads === 1 ? route.abort() : route.continue());
        await b.route(`**/api/${path}`, async route => {
          writes++;
          assert.equal((await route.fetch()).status(), 200);
          await route.abort();
        });
        try {
          const item = b.getByLabel("Picked up State smoke lentils", { exact: true });
          await item.click();
          await expect(b.getByRole("alert")).toContainText("couldn’t be confirmed");
          await b.waitForLoadState("networkidle");
          const saved = (await household()).shoppingItems.find(row => row.groceryId === ids.grocery);
          console.log(`lost response: writes=${writes} reads=${reads} stored=${saved?.checked} checked=${await item.isChecked()}`);
          assert.equal(saved?.checked, 1);
          assert.equal(reads, 1);
          await expect(item).toBeChecked();
          await expect(item).toBeDisabled();
          await b.getByRole("button", { name: "Retry", exact: true }).click();
          await expect(item).toBeEnabled();
          await expect(item).toBeChecked();
          await expect(b.getByRole("alert")).toHaveCount(0);
          assert.equal(writes, 1);
          assert.equal(reads, 2);
          console.log(`reconciled: writes=${writes} reads=${reads} checked=${await item.isChecked()}`);
        } finally {
          await b.unroute("**/api/household");
          await b.unroute(`**/api/${path}`);
          await write(path, "PATCH", { checked: 0 });
        }
      });
      await check("recipe conflict survives resume and explicit recovery", async () => {
        const route = `#/recipes?view=editor&id=${ids.recipe}`;
        await open(a, route); await open(b, route);
        await b.getByLabel("Recipe name", { exact: true }).fill("My unsaved soup title");
        await a.getByLabel("Step 1", { exact: true }).fill("Roast the vegetables first, then simmer.");
        await submit(a, "Save recipe", "recipes", 200);
        await resume(b, "visibilitychange");
        await expect(b.getByLabel("Recipe name", { exact: true })).toHaveValue("My unsaved soup title");
        await expect(b.getByLabel("Step 1", { exact: true })).toHaveValue("Simmer for twenty minutes.");
        await b.getByLabel("Recipe name", { exact: true }).scrollIntoViewIfNeeded();
        await b.screenshot({ path: `${artifacts}/state-draft-${profile}.png` });
        await submit(b, "Save recipe", "recipes", 409);
        await expect(b.getByLabel("Recipe name", { exact: true })).toHaveValue("My unsaved soup title");
        assert.equal((await household()).recipes.find(entry => entry.id === ids.recipe)?.title, "State smoke soup");
        await b.getByRole("button", { name: "Load latest", exact: true }).scrollIntoViewIfNeeded();
        await b.screenshot({ path: `${artifacts}/state-conflict-${profile}.png` });
        await b.getByRole("button", { name: "Load latest", exact: true }).click();
        await b.screenshot({ path: `${artifacts}/state-confirm-${profile}.png` });
        await b.getByRole("button", { name: "Keep editing", exact: true }).click();
        await expect(b.getByLabel("Recipe name", { exact: true })).toHaveValue("My unsaved soup title");
        await b.getByRole("button", { name: "Load latest", exact: true }).click();
        await b.getByRole("button", { name: "Replace draft", exact: true }).click();
        await expect(b.getByLabel("Step 1", { exact: true })).toHaveValue("Roast the vegetables first, then simmer.");
        await expect(b.getByLabel("Recipe name", { exact: true })).toHaveValue("State smoke soup");
        await b.getByLabel("Recipe name", { exact: true }).fill("My reviewed soup title");
        let releaseSave = () => {};
        const saving = new Promise<void>(resolve => { releaseSave = resolve; });
        await b.route("**/api/recipes", async route => { await saving; await route.continue(); });
        const savedResponse = b.waitForResponse(response => response.url().endsWith("/api/recipes") && response.request().method() === "PUT");
        try {
          await b.getByRole("button", { name: "Save recipe", exact: true }).click();
          await expect(b.getByLabel("Recipe name", { exact: true })).toBeDisabled();
          await expect(b.getByLabel("Step 1", { exact: true })).toBeDisabled();
          await b.screenshot({ path: `${artifacts}/state-saving-${profile}.png` });
        } finally { releaseSave(); }
        assert.equal((await savedResponse).status(), 200);
        await b.unroute("**/api/recipes");
        await expect(b.getByRole("dialog").and(b.locator(":not(.toast)"))).toHaveCount(0);
        const saved = (await household()).recipes.find(entry => entry.id === ids.recipe);
        assert.equal(saved?.title, "My reviewed soup title");
        assert.deepEqual(saved?.instructions, ["Roast the vegetables first, then simmer."]);
      });
      await check("meal edits cannot overwrite another device", async () => {
        const route = `#/plan?week=2026-10-31&view=editor&id=${ids.recipe}&meal=${ids.meal}`;
        await open(a, route); await open(b, route);
        await b.getByLabel("Meal note", { exact: true }).fill("My dinner note draft");
        await a.getByLabel("Ingredient 1 quantity", { exact: true }).fill("500");
        await submit(a, "Save meal", "meals", 200);
        await resume(b, "online");
        await submit(b, "Save meal", "meals", 409);
        await expect(b.getByLabel("Meal note", { exact: true })).toHaveValue("My dinner note draft");
        assert.equal((await household()).meals.find(entry => entry.id === ids.meal)?.recipe?.ingredients[0].quantity, 500);
      });
      await check("inline note preserves concurrent schedule and detects competing note", async () => {
        await open(b, `#/plan?week=2026-10-31&view=recipe&id=${ids.recipe}&meal=${ids.meal}`);
        await b.getByRole("button", { name: "Edit meal note", exact: true }).click();
        await b.getByLabel("Meal note", { exact: true }).fill("Bring the cauliflower");
        const meal = (await household()).meals.find(entry => entry.id === ids.meal);
        assert(meal);
        await write("meals", "PUT", { ...meal, date: "2026-11-05", scale: 2, expectedRevision: meal.revision });
        await resume(b);
        await expect(b.getByLabel("Meal note", { exact: true })).toHaveValue("Bring the cauliflower");
        await submit(b, "Save note", `meals/${ids.meal}`, 200);
        const saved = (await household()).meals.find(entry => entry.id === ids.meal);
        assert.equal(saved?.date, "2026-11-05"); assert.equal(saved?.scale, 2);
        assert.equal(saved?.recipe?.ingredients[0].quantity, 500);
        await b.getByRole("button", { name: "Edit meal note", exact: true }).click();
        await b.getByLabel("Meal note", { exact: true }).fill("My competing note");
        await write(`meals/${ids.meal}`, "PATCH", { note: "Their saved note", expectedNote: "Bring the cauliflower" });
        await resume(b, "online");
        await expect(b.getByLabel("Meal note", { exact: true })).toHaveValue("My competing note");
        await submit(b, "Save note", `meals/${ids.meal}`, 409);
        assert.equal((await household()).meals.find(entry => entry.id === ids.meal)?.note, "Their saved note");
      });
      await check("late background response cannot roll back a successful save", async () => {
        await open(b, `#/plan?week=2026-10-31&view=recipe&id=${ids.recipe}&meal=${ids.meal}`);
        await b.getByRole("button", { name: "Edit meal note", exact: true }).click();
        await b.getByLabel("Meal note", { exact: true }).fill("Newest saved note");
        let release = () => {};
        let captured = () => {};
        const gate = new Promise<void>(resolve => { release = resolve; });
        const ready = new Promise<void>(resolve => { captured = resolve; });
        let first = true;
        await b.route("**/api/household", async route => {
          if (!first) { await route.continue(); return; }
          first = false;
          const response = await route.fetch();
          captured();
          await gate;
          await route.fulfill({ response });
        });
        try {
          await b.evaluate(() => window.dispatchEvent(new Event("focus")));
          await ready;
          await submit(b, "Save note", `meals/${ids.meal}`, 200);
          await expect(b.locator(".meal-detail-note")).toContainText("Newest saved note");
        } finally { release(); }
        await b.waitForLoadState("networkidle");
        await b.unroute("**/api/household");
        await expect(b.locator(".meal-detail-note")).toContainText("Newest saved note");
      });
      await check("grocery and collection editors retain stale drafts", async () => {
        for (const config of [
          { table: "groceries", id: ids.grocery, route: `#/groceries?view=grocery&id=${ids.grocery}`, label: "Store product name", save: "Save grocery item" },
          { table: "collections", id: ids.collection, route: `#/recipes?view=collection&id=${ids.collection}`, label: "Collection name", save: "Save collection" },
        ] as const) {
          await open(b, config.route);
          await b.getByLabel(config.label, { exact: true }).fill("My unsaved name");
          const saved = (await household())[config.table].find(entry => entry.id === config.id);
          assert(saved);
          await write(config.table, "PUT", { ...saved, name: `New ${config.table} name`, expectedRevision: saved.revision });
          await resume(b);
          await submit(b, config.save, config.table, 409);
          await expect(b.getByLabel(config.label, { exact: true })).toHaveValue("My unsaved name");
          assert.equal((await household())[config.table].find(entry => entry.id === config.id)?.name, `New ${config.table} name`);
        }
      });
      await check("a recipe still on screen cannot overwrite a meal converted to a note", async () => {
        const meal = (await household()).meals.find(entry => entry.id === ids.meal);
        assert(meal?.recipe);
        await open(b, `#/plan?week=2026-10-31&view=recipe&id=${ids.recipe}&meal=${ids.meal}`);
        await write("meals", "PUT", { ...meal, recipeId: null, recipe: null, scale: 1, note: "Now a note", expectedRevision: meal.revision });
        await resume(b);
        await b.getByRole("button", { name: "Edit meal", exact: true }).click();
        await b.getByLabel("Meal name", { exact: true }).fill("Stale private recipe");
        const response = b.waitForResponse(r => r.request().method() === "PUT" && r.url().endsWith("/api/meals"));
        await b.getByRole("button", { name: "Save meal", exact: true }).click();
        const result = await response;
        const current = (await household()).meals.find(entry => entry.id === ids.meal);
        console.log(`converted meal: PUT ${result.status()} originalGuard=${result.request().postDataJSON().expectedRevision === meal.revision} noteOnly=${current?.recipe === null}`);
        assert.equal(result.status(), 409);
        assert.equal(result.request().postDataJSON().expectedRevision, meal.revision);
        assert.equal(current?.recipe, null);
        assert.equal(current.note, "Now a note");
        await open(b, `#/plan?week=2026-10-31&view=recipe&id=${ids.recipe}&meal=${ids.meal}`);
        await expect(b.locator(".recipe-detail")).toHaveCount(0);
        await write("meals", "PUT", { ...meal, expectedRevision: current.revision });
      });
      await check("deleted meal cannot be recreated by an open editor", async () => {
        await open(b, `#/plan?week=2026-10-31&view=editor&id=${ids.recipe}&meal=${ids.meal}`);
        await b.getByLabel("Meal name", { exact: true }).fill("A draft for a deleted dinner");
        const meal = (await household()).meals.find(entry => entry.id === ids.meal);
        assert(meal);
        await write(`meals/${ids.meal}`, "DELETE", { expectedRevision: meal.revision });
        await resume(b);
        await submit(b, "Save meal", "meals", 409);
        await expect(b.getByLabel("Meal name", { exact: true })).toHaveValue("A draft for a deleted dinner");
        assert(!(await household()).meals.some(entry => entry.id === ids.meal));
      });
      await check("Shop Mode check preserves a concurrent count and list edit", async () => {
        // The editor scenario above renamed the grocery on purpose.
        const picked = `Picked up ${(await household()).groceries.find(entry => entry.id === ids.grocery)?.name}`;
        await open(b, `#/shopping?list=${ids.list}&mode=focus`);
        await expect(b.getByLabel(picked, { exact: true })).not.toBeChecked();
        const list = (await household()).shoppingLists.find(entry => entry.id === ids.list);
        assert(list);
        await write("shopping-lists", "PUT", { ...list, label: "Renamed list", expectedRevision: list.revision });
        await write(`shopping-lists/${ids.list}/items/${ids.grocery}`, "PATCH", { packages: 3 });
        const response = b.waitForResponse(response => response.url().endsWith(`/api/shopping-lists/${ids.list}/items/${ids.grocery}`) && response.request().method() === "PATCH");
        await b.getByLabel(picked, { exact: true }).click();
        assert.equal((await response).status(), 200);
        await expect(b.getByLabel(picked, { exact: true })).toBeChecked();
        const saved = await household();
        assert.equal(saved.shoppingLists.find(entry => entry.id === ids.list)?.label, "Renamed list");
        const item = saved.shoppingItems.find(entry => entry.listId === ids.list && entry.groceryId === ids.grocery);
        assert.equal(item?.checked, 1); assert.equal(item?.packages, 3);
      });
      await check("a deleted list refuses the original edit and retains the draft", async () => {
        const list = (await household()).shoppingLists.find(row => row.id === ids.list);
        assert(list);
        await open(b, `#/shopping?list=${ids.list}&view=shopping-lists`);
        await b.locator(".shopping-list-card").getByRole("button", { name: new RegExp(`Edit .*${list.label}`) }).click();
        const label = b.locator(".shopping-list-card.editing input[maxlength]");
        await label.fill("Keep this draft");
        await write(`shopping-lists/${ids.list}`, "DELETE", { expectedRevision: list.revision });
        const response = b.waitForResponse(r => r.request().method() === "PUT");
        await b.getByRole("button", { name: "Save", exact: true }).click();
        const result = await response;
        assert.equal(result.status(), 409);
        assert.equal(result.request().postDataJSON().expectedRevision, list.revision);
        await resume(b);
        assert(!(await household()).shoppingLists.some(row => row.id === list.id));
        console.log(`deleted list: PUT ${result.status()} originalGuard=true recreated=false`);
        await expect(label).toHaveValue("Keep this draft");
        await b.screenshot({ path: `${artifacts}/state-deleted-list-${profile}.png` });
      });
      assert.deepEqual(errors, [], "No uncaught browser errors");
    } catch (error) {
      console.error({ profile, a: a.url(), b: b.url(), errors, alerts: await b.getByRole("alert").allTextContents() });
      throw error;
    } finally {
      await browser.close();
      await clean();
    }
  }
} finally {
  await clean();
  assert.deepEqual(content(await household()), content(original), "All household content restored; only revision metadata may rotate");
}
assert(!only || count > 0, `--only ${only} matched no checks`);
console.log(`PASS ${count} state-safety browser scenarios; original household content preserved`);
