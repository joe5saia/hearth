import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Schema } from "effect";
import { HouseholdSchema, RecipeId } from "../src/domain.ts";
import { shoppingContent } from "./shopping-fixtures.ts";
import { smokeArgs } from "./smoke-args.ts";

import { chromium, webkit, devices, expect } from "@playwright/test";
import type * as Playwright from "@playwright/test";

declare global {
  /** Browser-only capture used to verify the share payload without opening a native sheet. */
  interface Window {
    /** Share payload captured by this smoke's platform-boundary replacement. */
    shared?: ShareData;
  }
}

const { url, racing, selected, verify } = smokeArgs();
const root = new URL(url).origin;
assert(["localhost", "127.0.0.1"].includes(new URL(root).hostname), "Disposable local data only");
const artifacts = resolve(".amp/in/artifacts");
await mkdir(artifacts, { recursive: true });
const withoutRevision = <T extends { readonly revision?: string | undefined }>({ revision: _revision, ...value }: T) => value;
// Fixture restoration rotates tokens; compare every household domain field separately.
const householdContent = (state: typeof HouseholdSchema.Encoded) => ({ ...state,
  recipes: state.recipes.map(withoutRevision), meals: state.meals.map(withoutRevision),
  groceries: state.groceries.map(withoutRevision), collections: state.collections.map(withoutRevision),
  ...shoppingContent(state), shoppingOrder: withoutRevision(state.shoppingOrder),
});
const original = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
const id = () => crypto.randomUUID();
const collection = { id: id(), name: "Navigation smoke collection" };
const grocery = { id: id(), name: "Navigation smoke lentils", unit: "g", quantity: 500, url: "", aisle: "Pantry", aliases: ["Navigation lentils", "Brown lentils"] };
const recipe = { id: RecipeId.make(id()), title: "Navigation smoke lentil soup", description: "Disposable browser fixture", servings: 3, minutes: 20, category: collection.name, photo: "", source: "", ingredients: [{ name: grocery.name, quantity: 250, unit: "g", groceryItemId: grocery.id }], instructions: ["Simmer until tender."] };
const meal = { id: id(), recipeId: recipe.id, date: "2026-11-02", slot: "Dinner", scale: 1.5, note: "Soak the lentils before cooking and keep a portion mild for the kids.\nPack the leftovers for tomorrow's lunch. This final sentence must remain visible, not truncated." };
// Shopping scenarios add to their own list so the household's real lists are never written.
const list = { id: id(), date: "2026-11-01", label: "Navigation smoke" };
const listItems = (state: typeof HouseholdSchema.Type) => state.shoppingItems.filter(entry => entry.listId === list.id);
const noteMeal = { ...meal, id: id(), recipeId: null, note: "Navigation smoke note-only control" };
const edgeMeals = [
  { ...noteMeal, id: id(), date: "2026-10-31", note: "Navigation first-column meal" },
  { ...noteMeal, id: id(), date: "2026-11-06", note: "Navigation final-row meal" },
  { ...noteMeal, id: id(), date: "2026-11-08", note: "Navigation next-week meal" },
  { ...noteMeal, id: id(), date: "2026-10-23", note: "Navigation earlier-week meal" },
];
async function api(path: string, method: string, body?: unknown, expectedStatus?: number) {
  // Fill in a guard only for fixture resets. An explicit create or stale edit must reach the Worker unchanged.
  const resource = path.split("/")[0];
  if (!Object.hasOwn(body ?? {}, "expectedRevision") && (method === "PUT" || method === "DELETE") && (resource === "recipes" || resource === "meals" || resource === "groceries" || resource === "collections" || resource === "shopping-lists") && path.split("/").length <= 2) {
    const current = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
    const id = method === "DELETE" ? decodeURIComponent(path.slice(resource.length + 1)) : Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(body).id;
    const saved = current[resource === "shopping-lists" ? "shoppingLists" : resource].find(item => item.id === id);
    if (method === "DELETE" && !saved) return;
    body = { ...(typeof body === "object" && body !== null ? body : {}), expectedRevision: saved?.revision ?? null };
  }
  const response = await fetch(`${root}/api/${path}`, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? null : JSON.stringify(body) });
  if (expectedStatus !== undefined) assert.equal(response.status, expectedStatus, `${method} ${path}`);
  else assert(response.ok, `${method} ${path}: HTTP ${response.status}`);
}
const errors: string[] = [];
let count = 0;
try {
  await api("collections", "PUT", collection);
  await api("shopping-lists", "PUT", list);
  await api("groceries", "PUT", grocery);
  await api("recipes", "PUT", { ...recipe, expectedIngredients: null });
  await api("meals", "PUT", meal);
  await api("meals", "PUT", noteMeal);
  for (const entry of edgeMeals) await api("meals", "PUT", entry);
  for (const [engine, profile, options] of [
    [chromium, "desktop", { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 }],
    [chromium, "touch", { ...devices["iPhone SE"], deviceScaleFactor: 2 }],
    [webkit, "iphone", devices["iPhone 14"]],
    [webkit, "ipad", devices["iPad (gen 7)"]],
  ] as const) {
    if (racing && profile !== "desktop") continue;
    const browser = await engine.launch();
    const context = await browser.newContext(options);
    const page = await context.newPage();
    let scenario = "initial load";
    page.on("pageerror", error => {
      const message = `${profile}: ${scenario}: ${error.name}: ${error.message}`;
      errors.push(message);
      console.error(message);
    });
    try {
      const check = async (name: string, run: () => Promise<void>) => {
        if (!selected(`${profile}: ${name}`)) return;
        scenario = name;
        await run(); count++; console.log(`PASS ${profile}: ${name}`);
      };
      const open = async (hash: string) => {
        await page.goto(`${root}/${hash}`, { waitUntil: "networkidle" });
        // Hash-only navigation does not reread fixtures restored through the API between scenarios.
        await page.reload({ waitUntil: "networkidle" });
        await expect(page.locator(".calendar,.recipe-list,.shopping-layout,.grocery-catalog").first()).toBeVisible();
      };
      const shot = async (name: string) => {
        if (racing) return;
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: resolve(artifacts, `navigation-${profile}-${name}.png`) });
      };
      const dialog = () => page.locator(".modal[data-open]");
      await check("legacy plan link opens the shared meal and week", async () => {
        await page.goto(`${root}/#plan?week=2026-10-31&view=recipe&id=${recipe.id}&meal=${meal.id}&scale=2`);
        await expect(dialog()).toHaveAttribute("aria-label", "Meal details");
        await expect(dialog().locator("h1")).toHaveText(recipe.title);
        await expect(dialog().getByLabel("Preview recipe scale")).toHaveValue("2");
        await dialog().getByRole("button", { name: "Close dialog" }).click();
        await expect(dialog()).toHaveCount(0);
        await expect(page.getByRole("heading", { name: "Oct 31 – Nov 6, 2026" })).toBeVisible();
      });
      if (profile === "touch") await check("scrolled iPhone SE meal actions survive activation and dismiss only when moved", async () => {
        await open("#/plan?week=2026-11-02");
        const toggle = page.getByRole("button", { name: `Actions for meal ${recipe.title}`, exact: true });
        const nextFrame = () => page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
        await toggle.evaluate(element => element.scrollIntoView({ block: "center" }));
        await nextFrame();
        assert(await page.evaluate(() => scrollY) > 0, "Regression requires a scrolled small screen");
        // Chromium's pointer activation can queue a same-position scroll after opening.
        // Cover it as well as native touch; neither should close an anchored menu.
        for (const input of ["click", "tap"] as const) {
          await toggle[input]();
          // Re-deliver a queued scroll at the current position deterministically.
          await page.evaluate(() => document.dispatchEvent(new Event("scroll")));
          await nextFrame();
          await expect(toggle).toHaveAttribute("aria-expanded", "true");
          const edit = page.getByRole("button", { name: "Edit meal", exact: true });
          await expect(edit).toBeVisible();
          if (input === "click") await shot("scrolled-meal-actions");
          await edit[input]();
          await expect(dialog()).toHaveAttribute("aria-label", "Edit meal");
          await expect(dialog().getByLabel("Meal note", { exact: true })).toHaveValue(meal.note);
          await dialog().getByRole("button", { name: "Close dialog", exact: true })[input]();
          await expect(dialog()).toHaveCount(0);
        }
        await toggle.tap();
        await nextFrame();
        await expect(toggle).toHaveAttribute("aria-expanded", "true");
        const before = await toggle.boundingBox();
        assert(before);
        await page.evaluate(() => scrollBy(0, -60));
        await expect.poll(async () => (await toggle.boundingBox())?.y).not.toBe(before.y);
        await expect(toggle).toHaveAttribute("aria-expanded", "false");
        await expect(page.locator(".meal-actions")).toHaveCount(0);
        await toggle.tap();
        await expect(toggle).toHaveAttribute("aria-expanded", "true");
        await page.touchscreen.tap(8, 300);
        await expect(toggle).toHaveAttribute("aria-expanded", "false");
        await toggle.tap();
        await expect(toggle).toHaveAttribute("aria-expanded", "true");
        const viewport = page.viewportSize();
        assert(viewport);
        await page.setViewportSize({ ...viewport, width: viewport.width + 1 });
        await expect(toggle).toHaveAttribute("aria-expanded", "false");
        await page.setViewportSize(viewport);
      });
      if (profile === "touch") await check("native touch tap, swipe, cancellation, scrolling, hold-to-edit and exact meal deletion", async () => {
        const cdp = await context.newCDPSession(page);
        const card = page.locator(".meal-card").filter({ hasText: recipe.title });
        const remove = page.getByRole("button", { name: `Delete meal ${recipe.title}`, exact: true });
        const touch = async (dx: number, dy: number, duration = 160, cancel = false) => {
          // Center the card: a partly visible card's center can sit under the sticky toolbar.
          await card.evaluate((element: HTMLElement) => element.scrollIntoView({ block: "center" }));
          const box = await card.boundingBox();
          assert(box);
          const x = box.x + box.width / 2;
          const y = box.y + box.height / 2;
          await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
          for (let step = 1; step <= 8; step++) {
            await page.waitForTimeout(duration / 8);
            await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + dx * step / 8, y: y + dy * step / 8 }] });
          }
          await cdp.send("Input.dispatchTouchEvent", { type: cancel ? "touchCancel" : "touchEnd", touchPoints: [] });
        };
        try {
          await open("#/plan?week=2026-10-31");
          await card.tap();
          await expect(dialog()).toHaveAttribute("aria-label", "Meal details");
          await expect(dialog().getByRole("button", { name: "Edit meal", exact: true })).toHaveText("Edit meal");
          await expect(dialog().getByText("Manage ingredient links", { exact: true })).toHaveCount(0);
          await expect(dialog().getByRole("button", { name: "Edit recipe", exact: true })).toHaveCount(0);
          await dialog().getByRole("button", { name: "Close dialog" }).tap();
          await touch(-16, 0, 400);
          await expect(remove).toBeHidden();
          await expect(dialog()).toHaveCount(0);
          await touch(-110, 0);
          await expect(remove).toBeVisible();
          await expect(dialog()).toHaveCount(0);
          await shot("swipe-delete");
          await page.evaluate(() => document.dispatchEvent(new Event("scroll")));
          await expect(remove).toBeHidden();
          await touch(-110, 0);
          await expect(remove).toBeVisible();
          await touch(110, 0);
          await expect(remove).toBeHidden();
          await touch(-110, 0, 160, true);
          await expect(remove).toBeHidden();
          await card.scrollIntoViewIfNeeded();
          const beforeScroll = await page.evaluate(() => scrollY);
          await touch(2, -100);
          await page.waitForTimeout(600);
          assert(await page.evaluate(() => scrollY) > beforeScroll, "Vertical touch on a card must scroll the page");
          await expect(dialog()).toHaveCount(0);
          await expect(remove).toBeHidden();
          await card.scrollIntoViewIfNeeded();
          const heldBox = await card.boundingBox();
          assert(heldBox);
          await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: heldBox.x + heldBox.width / 2, y: heldBox.y + heldBox.height / 2 }] });
          await page.evaluate(() => document.dispatchEvent(new Event("scroll")));
          await page.waitForTimeout(650);
          await expect(dialog()).toHaveCount(0);
          await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
          await touch(0, 0, 650);
          await expect(dialog()).toHaveAttribute("aria-label", "Edit meal");
          await shot("hold-edit");
          await dialog().getByLabel("Meal note", { exact: true }).fill("Edited with a long press");
          await dialog().getByRole("button", { name: "Save meal", exact: true }).tap();
          await expect(dialog()).toHaveCount(0);
          const edited = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
          assert.equal(edited.meals.find(item => item.id === meal.id)?.note, "Edited with a long press");
          await touch(-110, 0);
          // Chromium briefly suppresses taps after a native swipe to prevent accidental activation.
          await page.waitForTimeout(400);
          await remove.tap();
          await expect(card).toHaveCount(0);
          const remaining = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
          assert(!remaining.meals.some(item => item.id === meal.id));
          assert(remaining.meals.some(item => item.id === noteMeal.id));
          assert(remaining.recipes.some(item => item.id === recipe.id), "Deleting a meal must preserve its recipe");
          await page.reload();
          await expect(card).toHaveCount(0);
          await page.locator(".meal-card").filter({ hasText: noteMeal.note }).tap();
          await expect(dialog()).toHaveAttribute("aria-label", "Edit meal");
          await expect(dialog().getByLabel(/^What’s the plan\?/)).toHaveValue(noteMeal.note);
          await expect(dialog().getByRole("button", { name: "Save", exact: true })).toBeVisible();
        } finally {
          await cdp.detach();
          await api("meals", "PUT", meal);
        }
      });
      await check("grocery packaging and individual alternative names save, cancel and reopen in the mobile fullscreen editor", async () => {
        try {
          await open(`#/groceries?view=grocery&id=${grocery.id}`);
          const editor = page.getByRole("dialog", { name: "Grocery item", exact: true });
          if ((page.viewportSize()?.width ?? 0) <= 850) {
            const box = await editor.boundingBox();
            assert.deepEqual(box, { x: 0, y: 0, ...page.viewportSize() });
          }
          await editor.getByRole("button", { name: "Navigation lentils", exact: true }).click();
          await editor.getByLabel("Alternative 1", { exact: true }).fill("  Red lentils  ");
          await editor.getByLabel("Alternative 1", { exact: true }).press("Enter");
          await editor.getByRole("button", { name: "Remove alternative Brown lentils", exact: true }).click();
          await editor.getByRole("button", { name: "Add Alternative", exact: true }).click();
          await editor.getByLabel("Alternative 2", { exact: true }).fill("Puy lentils");
          await editor.getByLabel("Alternative 2", { exact: true }).press("Enter");
          await editor.getByLabel("Package quantity", { exact: true }).fill("3.75");
          await editor.getByLabel("Package unit", { exact: true }).selectOption("cup");
          await shot("grocery-packaging-alternatives");
          await editor.getByRole("button", { name: "Save grocery item", exact: true }).click();
          await expect(dialog()).toHaveCount(0);
          const saved = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
          const product = saved.groceries.find(item => item.id === grocery.id);
          assert(product);
          assert.deepEqual(product.aliases, ["Red lentils", "Puy lentils"]);
          assert.equal(product.quantity, 3.75);
          assert.equal(product.unit, "cup");
          await open(`#/groceries?view=grocery&id=${grocery.id}`);
          await expect(editor.getByRole("button", { name: "Red lentils", exact: true })).toBeVisible();
          await expect(editor.getByLabel("Package quantity", { exact: true })).toHaveValue("3.75");
          await editor.getByRole("button", { name: "Add Alternative", exact: true }).click();
          await editor.getByLabel("Alternative 3", { exact: true }).fill("Unsaved alternative");
          await editor.getByRole("button", { name: "Cancel", exact: true }).click();
          const canceled = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
          assert.deepEqual(canceled.groceries.find(item => item.id === grocery.id), product);
          await open(`#/recipes?view=editor&id=${recipe.id}`);
          await dialog().getByLabel("Recipe name", { exact: true }).fill("Unsaved nested recipe");
          await dialog().locator(".ingredient-link-editor > summary").first().click();
          await dialog().getByRole("button", { name: "Edit product", exact: true }).click();
          const nested = page.getByRole("dialog", { name: "Grocery item for ingredient", exact: true });
          await expect(nested.getByRole("heading", { name: "Packaging", exact: true })).toBeVisible();
          if ((page.viewportSize()?.width ?? 0) <= 850)
            assert.deepEqual(await nested.boundingBox(), { x: 0, y: 0, ...page.viewportSize() });
          await nested.getByRole("button", { name: "Cancel", exact: true }).click();
          await expect(dialog().getByLabel("Recipe name", { exact: true })).toHaveValue("Unsaved nested recipe");
        } finally { await api("groceries", "PUT", grocery); }
      });
      await check("nested editors keep the outer scroll lock and Back restores page scrolling", async () => {
        await open("#/plan?week=2026-10-31");
        const bodyStyle = await page.evaluate(() => document.body.style.cssText);
        await page.locator(".meal-card").filter({ hasText: recipe.title }).click();
        await dialog().getByRole("button", { name: "Edit meal", exact: true }).click();
        await dialog().locator(".ingredient-link-editor > summary").first().click();
        await dialog().getByRole("button", { name: "Edit product", exact: true }).click();
        const nested = page.getByRole("dialog", { name: "Grocery item for ingredient", exact: true });
        await nested.getByRole("button", { name: "Cancel", exact: true }).click();
        if ((page.viewportSize()?.width ?? 0) <= 850)
          assert.equal(await page.evaluate(() => document.body.style.position), "fixed");
        await dialog().getByRole("button", { name: "Edit product", exact: true }).click();
        await expect(nested).toBeVisible();
        await page.goBack();
        // WebKit can return from Back before the two editors have left the page.
        await expect(dialog()).toHaveCount(1);
        await expect(dialog()).toHaveAttribute("aria-label", "Meal details");
        await page.goBack();
        await expect(dialog()).toHaveCount(0);
        assert.equal(await page.evaluate(() => document.body.style.cssText), bodyStyle);
        if ((page.viewportSize()?.width ?? 0) <= 600) {
          await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" }));
          await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(0);
        }
      });
      await check("meal actions remain pointer-accessible at the calendar's first column and final row", async () => {
        try {
          for (const entry of edgeMeals) {
            await open(`#/plan?week=${entry.date}`);
            const toggle = page.getByRole("button", { name: `Actions for meal ${entry.note}`, exact: true });
            await toggle.scrollIntoViewIfNeeded();
            await toggle.click();
            const panel = page.locator(".meal-actions");
            await expect(panel).toBeVisible();
            for (const name of ["Edit meal", "Delete meal"]) {
              const button = panel.getByRole("button", { name, exact: true });
              assert(await button.evaluate(element => {
                const box = element.getBoundingClientRect();
                return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
              }), `${name} must not be clipped or covered`);
            }
            await shot(entry === edgeMeals[0] ? "meal-actions-first" : "meal-actions-last");
            await panel.getByRole("button", { name: "Edit meal", exact: true }).click();
            await expect(dialog()).toHaveAttribute("aria-label", "Edit meal");
            await dialog().getByRole("button", { name: "Close dialog", exact: true }).click();
            await toggle.click();
            await panel.getByRole("button", { name: "Delete meal", exact: true }).click();
            await expect(toggle).toHaveCount(0);
            const state = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
            assert(!state.meals.some(item => item.id === entry.id));
          }
        } finally { for (const entry of edgeMeals) await api("meals", "PUT", entry); }
      });
      for (const change of ["list", "recipe"]) await check(`review owns its choice after ${change} refresh`, async () => {
        const alpha = { ...list, id: id(), label: "Alpha" };
        const beta = { ...list, id: id(), label: "Beta", date: new Date().toISOString().slice(0, 10) };
        const path = `shopping-lists/${alpha.id}/items`;
        const beans = { ...grocery, id: id(), name: "Beans", aliases: [] }, oil = { ...beans, id: id(), name: "Oil" };
        const dinner = { ...recipe, id: id(), title: "Roasted beans", ingredients: [
          { name: beans.name, groceryItemId: beans.id, quantity: 1000, unit: "g" },
          { name: oil.name, groceryItemId: oil.id, quantity: 500, unit: "g" },
        ] };
        try {
          for (const target of [alpha, beta]) await api("shopping-lists", "PUT", { ...target, expectedRevision: null });
          for (const product of [beans, oil]) await api("groceries", "PUT", product);
          await api("recipes", "PUT", dinner);
          if (change === "recipe") await api(path, "POST", { items: [{ groceryId: oil.id, packages: 3 }] });
          await open(`#/shopping?list=${alpha.id}&view=shopping-recipes`);
          await dialog().getByRole("checkbox", { name: /Roasted beans/ }).check();
          await dialog().getByRole("button", { name: "Review items" }).click();
          await expect(dialog().locator(".shopping-target")).toContainText("Alpha");
          await dialog().getByLabel("Packages to buy for Beans").fill("4");
          const row = dialog().locator(".shopping-review-item").filter({ hasText: "Oil" });
          if (change === "list") await api(`shopping-lists/${alpha.id}`, "DELETE");
          else {
            await row.getByRole("checkbox").check();
            await expect(row.getByRole("spinbutton")).toHaveValue("1");
            const state = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
            const observed = state.recipes.find(item => item.id === dinner.id);
            assert(observed);
            const draft = { ...dinner, expectedRevision: observed.revision };
            await api("recipes", "PUT", { ...draft, ingredients: dinner.ingredients.map(line => ({ ...line, quantity: 4000 })) });
            // Neither a stale save nor a create may undo the competing change before the browser sees it.
            await api("recipes", "PUT", draft, 409);
            await api("recipes", "PUT", { ...dinner, expectedRevision: null }, 409);
          }
          await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          if (change === "list") await expect(page.locator(".list-switcher summary")).toContainText("Beta");
          else await expect(row).toContainText("Recipes need 4 kg");
          await shot(`review-${change}-refresh`);
          const submit = dialog().locator(".primary");
          const enabled = await submit.isEnabled();
          if (enabled) {
            const response = page.waitForResponse(r => r.url().endsWith("/items") && r.request().method() === "POST");
            await submit.click();
            assert.equal((await response).status(), 200);
          }
          const { shoppingItems } = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
          const saved = (product: typeof oil) => shoppingItems.find(item => item.listId === alpha.id && item.groceryId === product.id)?.packages;
          const betaRows = shoppingItems.filter(item => item.listId === beta.id).length;
          console.log(`refresh=${change} enabled=${enabled} Beta rows=${betaRows} Alpha beans=${saved(beans)} oil=${saved(oil)}`);
          assert.equal(betaRows, 0);
          if (change === "list") {
            assert(!enabled);
            await dialog().getByRole("button", { name: "Cancel" }).click();
            await page.getByRole("button", { name: "Add from meals" }).click();
            await expect(dialog().getByRole("checkbox", { name: /Roasted beans/ })).not.toBeChecked();
          } else {
            assert.equal(saved(beans), 4);
            assert.equal(saved(oil), 1);
          }
        } finally {
          for (const target of [alpha, beta]) await api(`shopping-lists/${target.id}`, "DELETE");
          await api(`recipes/${dinner.id}`, "DELETE");
          for (const product of [beans, oil]) await api(`groceries/${product.id}`, "DELETE");
        }
      });
      for (const refresh of [false, true]) await check(`removed rice stays off ${refresh ? "with" : "without"} refresh`, async () => {
        const path = `shopping-lists/${list.id}/items`;
        const rice = { ...grocery, id: id(), name: "Rice", aliases: [] }, oil = { ...rice, id: id(), name: "Oil" };
        const dinner = { ...recipe, id: id(), title: "Fried rice", ingredients: [
          { name: rice.name, groceryItemId: rice.id, quantity: 2000, unit: "g" },
          { name: oil.name, groceryItemId: oil.id, quantity: 200, unit: "g" },
        ] };
        try {
          for (const product of [rice, oil]) await api("groceries", "PUT", product);
          await api("recipes", "PUT", dinner);
          await api(path, "POST", { items: [{ groceryId: rice.id, packages: 4 }] });
          await open(`#/shopping?list=${list.id}&view=shopping-recipes`);
          await dialog().getByRole("checkbox", { name: /Fried rice/ }).check();
          await dialog().getByRole("button", { name: "Review items" }).click();
          await expect(dialog()).toContainText("1 already on this list");
          await api(path, "DELETE", { groceryIds: [rice.id] });
          const removed = dialog().getByRole("checkbox", { name: /Rice/ });
          if (refresh) {
            await page.evaluate(() => window.dispatchEvent(new Event("focus")));
            await expect(removed).toBeVisible();
            console.log(`refreshed rice selected=${await removed.isChecked()}`);
            await expect(removed).not.toBeChecked();
          }
          const response = page.waitForResponse(r => r.url().endsWith(path) && r.request().method() === "POST");
          await dialog().getByRole("button", { name: "Add 1 item" }).click();
          const result = await response;
          const state = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
          const rows = listItems(state);
          console.log(`refresh=${refresh} status=${result.status()} rice=${rows.find(row => row.groceryId === rice.id)?.packages ?? "absent"} oil=${rows.some(row => row.groceryId === oil.id)}`);
          assert.equal(rows.some(row => row.groceryId === rice.id), false);
          assert.equal(rows.some(row => row.groceryId === oil.id), refresh);
          assert.equal(result.status(), refresh ? 200 : 400);
          if (!refresh) {
            await expect(dialog()).toContainText("no items were added");
            await expect(removed).toBeVisible();
            await expect(removed).not.toBeChecked();
            await expect(dialog().getByRole("checkbox", { name: /Oil/ })).toBeChecked();
            await shot("rice-removed");
          }
        } finally {
          await api(path, "DELETE", { groceryIds: [rice.id, oil.id] });
          await api(`recipes/${dinner.id}`, "DELETE");
          for (const product of [rice, oil]) await api(`groceries/${product.id}`, "DELETE");
        }
      });
      for (const refresh of [false, true]) await check(`replacement approval keeps 5 ${refresh ? "with" : "without"} refresh`, async () => {
        const path = `shopping-lists/${list.id}/items`;
        const dinner = { ...recipe, id: id(), title: "Two bags of lentils", ingredients: [{ ...recipe.ingredients[0], quantity: 1000 }] };
        try {
          await api("recipes", "PUT", dinner);
          await api(path, "POST", { items: [{ groceryId: grocery.id, packages: 3 }] });
          await open(`#/shopping?list=${list.id}&view=shopping-recipes`);
          await dialog().getByRole("checkbox", { name: /Two bags of lentils/ }).check();
          await dialog().getByRole("button", { name: "Review items", exact: true }).click();
          const row = dialog().locator(".shopping-review-item").filter({ hasText: grocery.name });
          await expect(row).toContainText("On this list as 3");
          await row.getByRole("checkbox").check();
          await expect(row.getByRole("spinbutton")).toHaveValue("2");
          await api(`${path}/${grocery.id}`, "PATCH", { packages: 5 });
          if (refresh) {
            await page.evaluate(() => window.dispatchEvent(new Event("focus")));
            await expect(row).toContainText("On this list as 5");
            await shot("replacement-refreshed");
            assert.equal(await row.getByRole("checkbox").isChecked(), false, "Approval must lapse when 3 becomes 5");
            await expect(row.getByRole("spinbutton")).toBeDisabled();
            await expect(dialog().locator(".primary")).toBeDisabled();
          } else {
            await dialog().getByRole("button", { name: "Add 1 item", exact: true }).click();
            await expect(dialog()).toHaveCount(0);
          }
          const state = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
          assert.equal(listItems(state).find(entry => entry.groceryId === grocery.id)?.packages, 5);
          if (!refresh) {
            await expect(page.locator(".toast")).toContainText("1 conflict");
          } else {
            // Seeing the original count again must not revive a lapsed decision.
            await api(`${path}/${grocery.id}`, "PATCH", { packages: 3 });
            await page.evaluate(() => window.dispatchEvent(new Event("focus")));
            await expect(row).toContainText("On this list as 3");
            await expect(row.getByRole("checkbox")).not.toBeChecked();
            await row.getByRole("checkbox").check();
            await dialog().getByRole("button", { name: "Unselect all" }).click();
            await expect(row.getByRole("checkbox")).not.toBeChecked();
            await expect(dialog().locator(".primary")).toBeDisabled();
            await row.getByRole("checkbox").check();
            await dialog().getByRole("button", { name: "Add 1 item", exact: true }).click();
            await expect(dialog()).toHaveCount(0);
            await expect(page.locator(".toast")).toContainText("1 item updated");
            const saved = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
            assert.equal(listItems(saved).find(entry => entry.groceryId === grocery.id)?.packages, 2);
          }
        } finally {
          await api(path, "DELETE", { groceryIds: [grocery.id] });
          await api(`recipes/${dinner.id}`, "DELETE");
        }
      });
      await check("undo removal preserves a purchase another shopper added back", async () => {
        const path = `shopping-lists/${list.id}/items`;
        try {
          await api(path, "POST", { items: [{ groceryId: grocery.id, packages: 3 }] });
          await open(`#/shopping?list=${list.id}`);
          await page.getByRole("button", { name: `Remove ${grocery.name} from this list`, exact: true }).click();
          await expect(page.locator(".shopping-save-status")).toHaveCount(0);
          await api(path, "POST", { items: [{ groceryId: grocery.id, packages: 5 }] });
          await page.getByRole("button", { name: "Undo", exact: true }).click();
          await expect(page.locator(".shopping-save-status")).toHaveCount(0);
          const saved = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
          assert.equal(listItems(saved).find(entry => entry.groceryId === grocery.id)?.packages, 5);
          await expect(page.locator(".toast")).toContainText("1 conflict");
        } finally { await api(path, "DELETE", { groceryIds: [grocery.id] }); }
      });
      await check("review counts every occurrence at the package boundary", async () => {
        const spice = { ...grocery, id: id(), name: "Paprika", quantity: 15.54, aliases: [] };
        const line = { name: spice.name, groceryItemId: spice.id, quantity: 0.21, unit: "g" };
        const blend = { ...recipe, id: id(), title: "Spice blend", ingredients: Array.from({ length: 74 }, () => line) };
        const extra = { ...blend, id: id(), title: "Extra spice", ingredients: [{ ...line, quantity: 0.00001 }] };
        try {
          await api("groceries", "PUT", spice);
          for (const entry of [blend, extra]) await api("recipes", "PUT", entry);
          await open(`#/shopping?list=${list.id}&view=shopping-recipes`);
          const count = dialog().getByLabel("Packages to buy for Paprika");
          await dialog().getByRole("checkbox", { name: /Spice blend/ }).check();
          await dialog().getByRole("button", { name: "Review items" }).click();
          const exact = await count.inputValue();
          await dialog().getByRole("button", { name: "Back", exact: true }).click();
          await dialog().getByRole("checkbox", { name: /Extra spice/ }).check();
          await dialog().getByRole("button", { name: "Review items" }).click();
          const excess = await count.inputValue();
          console.log(`74 × 0.21 g: exact=${exact} excess=${excess}`);
          assert.deepEqual([exact, excess], ["1", "2"]);
        } finally {
          for (const entry of [blend, extra]) await api(`recipes/${entry.id}`, "DELETE");
          await api(`groceries/${spice.id}`, "DELETE");
        }
      });
      await check("review explains source capacity before adding 51 recipes", async () => {
        const rice = { ...grocery, id: id(), name: "Wild rice", aliases: [] }, flour = { ...rice, id: id(), name: "Rice flour" };
        const ingredients = [rice, flour].map(product => ({ name: product.name, groceryItemId: product.id, quantity: 500, unit: "g" }));
        const dishes = Array.from({ length: 51 }, (_, i) => ({ ...recipe, id: id(), title: `Rice bowl ${i + 1}`, ingredients }));
        const path = `shopping-lists/${list.id}/items`;
        const saved = async () => listItems(Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json()));
        try {
          for (const product of [rice, flour]) await api("groceries", "PUT", product);
          for (const entry of dishes) await api("recipes", "PUT", entry);
          await api(path, "POST", { items: [{ groceryId: flour.id, packages: 51, sources: [{ title: "Earlier dinner" }] }] });
          await open(`#/shopping?list=${list.id}&view=shopping-recipes`);
          const boxes = dialog().getByRole("checkbox", { name: /^Rice bowl / });
          for (let index = 0; index < 50; index++) await boxes.nth(index).check();
          const count = dialog().getByLabel("Packages to buy for Wild rice");
          const preview = dialog().locator(".shopping-recipe-preview");
          await dialog().getByRole("button", { name: "Review items" }).click();
          await expect(count).toHaveValue("50");
          await expect(preview).not.toContainText("50 sources");
          await dialog().getByRole("button", { name: "Back", exact: true }).click();
          await boxes.nth(50).check();
          await dialog().getByRole("button", { name: "Review items" }).click();
          await expect(count).toHaveValue("51");
          const warned = (await preview.innerText()).includes("50 sources");
          console.log(`50 → 51 recipes: packages=${await count.inputValue()} warned=${warned}`);
          assert(warned, "Explain the 50 sources limit before submitting");
          await preview.scrollIntoViewIfNeeded();
          await shot("source-limit");
          assert(!(await saved()).some(row => row.groceryId === rice.id));
          await dialog().getByRole("button", { name: "Add 1 item" }).click();
          await expect(dialog()).toHaveCount(0);
          const rows = await saved();
          for (const product of [rice, flour]) {
            const row = rows.find(item => item.groceryId === product.id);
            assert(row);
            console.log(`${product.name}: packages=${row.packages} sources=${row.sources.length} prior=${row.sources.some(source => source.title === "Earlier dinner")}`);
            assert.equal(row.packages, 51);
            assert.equal(row.sources.length, 50);
            assert.equal(new Set(row.sources.map(source => source.title)).size, 50);
            assert.equal(row.sources.some(source => source.title === "Earlier dinner"), product === flour);
          }
        } finally {
          await api(path, "DELETE", { groceryIds: [rice.id, flour.id] });
          for (const entry of dishes) await api(`recipes/${entry.id}`, "DELETE");
          for (const product of [rice, flour]) await api(`groceries/${product.id}`, "DELETE");
        }
      });
      await check("recipe review normalizes totals, retains pantry edits and preserves an intervening client's count", async () => {
        const prototypeId = ["__proto__", "constructor", "toString"].find(candidate => !original.groceries.some(item => item.id === candidate));
        assert(prototypeId, "An unused prototype-key ID is needed for the disposable grocery fixture");
        const products = [
          { ...grocery, id: id(), name: "Review rice", quantity: 500, unit: "g", aliases: [] },
          { ...grocery, id: id(), name: "Review oil", quantity: 250, unit: "ml", aliases: [] },
          { ...grocery, id: id(), name: "Review butter", quantity: 1, unit: "lb", aliases: [] },
          { ...grocery, id: id(), name: "Review salt", quantity: 100, unit: "g", aliases: [] },
          { ...grocery, id: id(), name: "Review exact boundary", quantity: 0.3, unit: "g", aliases: [] },
          { ...grocery, id: id(), name: "Review above boundary", quantity: 300, unit: "g", aliases: [] },
          { ...grocery, id: prototypeId, name: "Review pantry", quantity: 1, unit: "each", aliases: [] },
          { ...grocery, id: id(), name: "Review existing", quantity: 500, unit: "g", aliases: [] },
        ];
        const ingredient = (index: number, quantity: number, unit: string) => ({ name: products[index].name, groceryItemId: products[index].id, quantity, unit });
        const reviewRecipes = [
          { ...recipe, id: id(), title: "Package review dinner", ingredients: [ingredient(0, 400, "g"), ingredient(1, 1, "cup"), ingredient(2, 8, "oz"), ingredient(3, 10, "g"), ingredient(4, 0.1, "g"), ingredient(5, 300.00001, "g"), ingredient(6, 3, "each"), ingredient(7, 200, "g")] },
          { ...recipe, id: id(), title: "Package review lunch", ingredients: [ingredient(0, 0.8, "kg"), ingredient(1, 2, "tbsp"), ingredient(1, 3, "tsp"), ingredient(2, 0.75, "lb"), ingredient(3, 1, "tsp"), ingredient(4, 0.2, "g")] },
        ];
        try {
          for (const product of products) await api("groceries", "PUT", product);
          for (const entry of reviewRecipes) await api("recipes", "PUT", entry);
          await api(`shopping-lists/${list.id}/items`, "POST", { items: [{ groceryId: products[7].id, packages: 5 }] });
          await open(`#/shopping?list=${list.id}&view=shopping-recipes`);
          await page.reload();
          for (const entry of reviewRecipes) await dialog().getByRole("checkbox", { name: new RegExp(entry.title) }).check();
          await dialog().getByRole("button", { name: "Review items", exact: true }).click();
          const count = (index: number) => dialog().getByRole("spinbutton", { name: `Packages to buy for ${products[index].name}`, exact: true });
          const row = (index: number) => dialog().locator(".shopping-review-item").filter({ hasText: products[index].name });
          await expect(row(0)).toContainText("Recipes need 1.2 kg");
          await expect(row(1)).toContainText("Recipes need 280.95 ml");
          await expect(row(2)).toContainText("Recipes need 1.25 lb");
          await expect(row(3)).toContainText("Recipes need 10 g + 1 tsp");
          for (const [index, expected] of [[0, "3"], [1, "2"], [2, "2"], [3, ""], [4, "1"], [5, "2"], [6, "3"]] as const)
            await expect(count(index)).toHaveValue(expected);
          // A grocery already on the list with another count needs an explicit decision before it changes.
          await expect(dialog().getByRole("group", { name: "Already on this list", exact: true })).toContainText(products[7].name);
          await expect(count(7)).toBeDisabled();
          await expect(dialog().locator(".primary")).toBeDisabled();
          await count(3).fill("4");
          await count(0).fill("1.5");
          await expect(dialog().locator(".primary")).toBeDisabled();
          await count(0).fill("2");
          await count(6).fill("0");
          await expect(dialog().getByRole("button", { name: "Add 6 items", exact: true })).toBeEnabled();
          await dialog().getByRole("button", { name: "Back", exact: true }).click();
          await dialog().getByRole("button", { name: "Review items", exact: true }).click();
          await expect(count(0)).toHaveValue("2");
          await expect(count(6)).toHaveValue("0");
          await row(0).scrollIntoViewIfNeeded();
          await shot("recipe-package-review");
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
          // A second client adds products during review, including the last queued addition.
          await api(`shopping-lists/${list.id}/items`, "POST", { items: [1, 3].map(index => ({ groceryId: products[index].id, packages: 5 })) });
          await dialog().getByRole("button", { name: "Add 6 items", exact: true }).click();
          await expect(dialog()).toHaveCount(0);
          await expect(page.locator(".toast")).toHaveText(/4 items added to .*2 conflicts/);
          await shot("recipe-review-notice");
          await expect(page.locator(".purchase-row").filter({ hasText: products[1].name })).toContainText("5 × 250 ml");
          await expect(page.locator(".purchase-row").filter({ hasText: products[3].name })).toContainText("5 × 100 g");
          await page.reload();
          await expect(page.locator(".purchase-row").filter({ hasText: products[0].name })).toContainText("2 × 500 g");
          const state = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
          for (const [index, packages] of [[0, 2], [1, 5], [2, 2], [3, 5], [4, 1], [5, 2], [7, 5]] as const)
            assert.equal(listItems(state).find(entry => entry.groceryId === products[index].id)?.packages, packages);
          assert(!listItems(state).some(entry => entry.groceryId === products[6].id));
          for (const product of products) {
            const saved = state.groceries.find(entry => entry.id === product.id);
            assert(saved?.revision, "Saved grocery has a revision");
            assert.deepEqual(withoutRevision(saved), product);
          }
          await shot("recipe-package-list");
        } finally {
          for (const entry of reviewRecipes) await api(`recipes/${entry.id}`, "DELETE");
          for (const product of products) await api(`groceries/${product.id}`, "DELETE");
        }
      });
      await check("selected meal-plan week, Back/Forward, direct open and reload", async () => {
        await open("#/plan?week=2026-10-31");
        await expect(page.getByRole("heading", { name: "Oct 31 – Nov 6, 2026" })).toBeVisible();
        await expect(page.getByRole("button", { name: /^(Next|Previous) week$/ })).toHaveCount(0);
        const note = page.locator(".meal-note").filter({ hasText: meal.note });
        await expect(note).toBeVisible();
        assert(await note.evaluate(element => {
          const style = getComputedStyle(element);
          return parseFloat(style.fontSize) >= 16 && style.whiteSpace === "pre-wrap" &&
            style.webkitLineClamp === "none" && element.scrollHeight <= element.clientHeight + 1;
        }), "Meal notes must be readable, preserve line breaks and remain fully visible");
        assert(await page.locator(".meal-card h3").first().evaluate(element => parseFloat(getComputedStyle(element).fontSize) >= 18));
        if (profile !== "desktop") {
          assert(await page.evaluate(() => matchMedia("(pointer: coarse)").matches));
          const days = await page.locator(".day").evaluateAll(elements => elements.map(element => element.getBoundingClientRect().toJSON()));
          assert(days.every((day, index) => day.x === days[0].x && (index === 0 || day.y >= days[index - 1].bottom)), "Touch layouts must stack all seven days vertically");
        }
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Meal plan must not scroll horizontally");
        await shot("readable-plan");
        await note.scrollIntoViewIfNeeded();
        await shot("meal-notes");
        if (profile === "ipad" || profile === "desktop") {
          await page.setViewportSize({ width: 1366, height: 1024 });
          assert(await page.locator(".calendar").first().evaluate(element => getComputedStyle(element).gridTemplateColumns.split(" ").length === 1), "Landscape tablet widths must retain one vertical day column, with or without touch input");
          assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
          await shot("landscape-plan");
          await page.setViewportSize(options.viewport);
        }
        if (profile === "desktop") {
          await page.getByText("Jump to date", { exact: true }).click();
          await expect(page.locator(".date-picker-weekday")).toHaveText(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]);
          await page.getByRole("button", { name: "Next month", exact: true }).click();
          await expect(page.locator(".date-picker-heading strong")).toHaveText("November 2026");
          await expect(page.locator(".date-picker-grid button").first()).toHaveAttribute("aria-label", "Monday, October 26, 2026");
          await shot("date-picker");
          await page.getByRole("button", { name: "Tuesday, November 10, 2026", exact: true }).click();
          await expect(page).toHaveURL(/week=2026-11-07/);
          await expect(page.locator("#plan-2026-11-10")).toBeFocused();
          await expect(page.locator(".date-picker[open]")).toHaveCount(0);
          await page.getByText("Jump to date", { exact: true }).click();
          await expect(page.getByRole("button", { name: "Tuesday, November 10, 2026", exact: true })).toHaveAttribute("aria-pressed", "true");
          await page.getByRole("button", { name: "Wednesday, November 11, 2026", exact: true }).click();
          await expect(page.locator("#plan-2026-11-11")).toBeFocused();
          const selected = await page.locator("#plan-2026-11-11").boundingBox();
          const viewport = page.viewportSize();
          const header = await page.locator(".topbar").boundingBox();
          assert(selected && viewport && header && selected.y >= header.y + header.height && selected.y < viewport.height, "The exact selected day must be scrolled below the sticky header, even within the same week");
          await page.goBack();
          await expect(page.getByRole("heading", { name: "Oct 31 – Nov 6, 2026" })).toBeVisible();
          await page.goForward();
          await expect(page.getByRole("heading", { name: "Nov 7 – Nov 13, 2026" })).toBeVisible();
          await page.reload();
          await expect(page.getByRole("heading", { name: "Nov 7 – Nov 13, 2026" })).toBeVisible();
        } else {
          // iPhone and iPad replace the date picker with one Today button that pushes the current week.
          await page.getByRole("button", { name: "Go to today", exact: true }).click();
          await expect(page.locator(".day.is-today")).toBeVisible();
          await expect(page).not.toHaveURL(/week=2026-10-31/);
          const todayURL = page.url();
          await page.goBack();
          await expect(page.getByRole("heading", { name: "Oct 31 – Nov 6, 2026" })).toBeVisible();
          await page.goForward();
          await expect(page).toHaveURL(todayURL);
          await page.reload();
          await expect(page.locator(".day.is-today")).toBeVisible();
        }
        await shot("plan");
      });
      await check("meal plan scrolls through successive weeks without moving existing days", async () => {
        await open("#/plan?week=2026-10-31");
        for (const [last, next] of [["2026-11-06", "2026-11-07"], ["2026-11-13", "2026-11-14"], ["2026-11-20", "2026-11-21"]]) {
          const lastDay = page.locator(`#plan-${last}`);
          await lastDay.evaluate(element => element.scrollIntoView({ block: "center" }));
          const before = await lastDay.boundingBox();
          await expect(page.locator(`#plan-${next}`)).toHaveCount(1);
          const after = await lastDay.boundingBox();
          assert(before && after && Math.abs(before.y - after.y) < 2, "Appending a week must preserve the existing day position");
        }
        await expect(page.locator("#plan-2026-11-08")).toContainText("Navigation next-week meal");
        await expect(page).toHaveURL(/week=2026-10-31$/);
        const appended = page.locator("#plan-2026-11-22");
        await appended.getByRole("button", { name: /Add meal for/ }).click();
        await expect(dialog().getByLabel("Date", { exact: true })).toHaveValue("2026-11-22");
        await dialog().getByRole("button", { name: "Close dialog", exact: true }).click();
        await page.evaluate(() => scrollTo(0, 0));
        if (profile === "desktop") {
          await page.getByText("Jump to date", { exact: true }).click();
          await page.getByRole("button", { name: "Next month", exact: true }).click();
          await page.getByRole("button", { name: "Tuesday, November 10, 2026", exact: true }).click();
          await expect(page.locator("#plan-2026-11-10")).toBeFocused();
          await expect(page.locator("#plan-2026-11-22")).toHaveCount(0);
        } else {
          await page.getByRole("button", { name: "Go to today", exact: true }).click();
          await expect(page.locator(".day.is-today")).toBeVisible();
        }
        await open("#/plan?week=2026-12-26");
        await page.locator("#plan-2027-01-01").evaluate(element => element.scrollIntoView({ block: "center" }));
        await expect(page.getByRole("heading", { name: "Jan 2 – Jan 8, 2027" })).toBeVisible();
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      });
      await check("meal plan scrolls backwards with stable days and usable date navigation", async () => {
        await open("#/plan?week=2026-10-31");
        await expect(page.locator("#plan-2026-10-24")).toHaveCount(1);
        await shot("bidirectional-plan");
        for (const [first, previous] of [["2026-10-24", "2026-10-17"], ["2026-10-17", "2026-10-10"], ["2026-10-10", "2026-10-03"]]) {
          const firstDay = page.locator(`#plan-${first}`);
          await firstDay.evaluate(element => element.scrollIntoView({ block: "center" }));
          const before = await firstDay.boundingBox();
          await expect(page.locator(`#plan-${previous}`)).toHaveCount(1);
          const after = await firstDay.boundingBox();
          assert(before && after && Math.abs(before.y - after.y) < 2, "Prepending a week must preserve the existing day position");
        }
        await shot("earlier-weeks");
        await expect(page.locator("#plan-2026-10-23")).toContainText("Navigation earlier-week meal");
        await expect(page).toHaveURL(/week=2026-10-31$/);
        await page.locator("#plan-2026-10-11").getByRole("button", { name: /Add meal for/ }).click();
        await expect(dialog().getByLabel("Date", { exact: true })).toHaveValue("2026-10-11");
        await dialog().getByRole("button", { name: "Close dialog", exact: true }).click();
        await expect(page).toHaveURL(/week=2026-10-31$/);
        if (profile === "desktop") {
          const jump = page.getByText("Jump to date", { exact: true });
          const box = await jump.boundingBox();
          const toolbar = await page.locator(".topbar").boundingBox();
          assert(box && toolbar && box.y >= toolbar.y + toolbar.height && box.y < 160, "Date navigation must remain on screen while scrolling backwards");
          await jump.click();
          await page.getByRole("button", { name: "Saturday, October 31, 2026", exact: true }).click();
          await expect(page.locator("#plan-2026-10-31")).toBeFocused();
          const selected = await page.locator("#plan-2026-10-31").boundingBox();
          const controls = await page.locator(".plan-toolbar").boundingBox();
          assert(selected && controls && selected.y >= controls.y + controls.height, "A jumped day must not be hidden behind sticky date controls");
        } else {
          // The Today button lives in the sticky header, so it stays reachable after scrolling back.
          const today = page.getByRole("button", { name: "Go to today", exact: true });
          await expect(today).toBeInViewport();
          await today.click();
          await expect(page.locator(".day.is-today")).toBeInViewport();
        }
        await open("#/plan?week=2027-01-02");
        await expect(page.getByRole("heading", { name: "Dec 26, 2026 – Jan 1, 2027" })).toBeVisible();
        await page.locator("#plan-2026-12-26").evaluate(element => element.scrollIntoView({ block: "center" }));
        await expect(page.locator("#plan-2026-12-19")).toHaveCount(1);
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      });
      await check("shopping focus, arrange and navigation history", async () => {
        await open("#/shopping?mode=focus");
        await expect(page.getByRole("button", { name: "Exit shopping mode", exact: true })).toHaveAttribute("aria-pressed", "true");
        await expect(page.locator(".shopping-summary button, .shopping-summary a")).toHaveCount(1);
        await shot("shopping");
        await page.getByRole("button", { name: "Exit shopping mode", exact: true }).click();
        await expect(page.getByRole("button", { name: /(Hide|Show) checked/ })).toHaveCount(0);
        await expect(page.getByLabel("Page options", { exact: true })).toBeVisible();
        await page.getByLabel("Page options", { exact: true }).click();
        await page.getByRole("menuitemcheckbox", { name: "Arrange route", exact: true }).click();
        await expect(page).toHaveURL(/mode=arrange/);
        await page.goBack();
        await expect(page.getByRole("button", { name: "Shopping mode", exact: true })).toBeVisible();
        await page.goBack();
        await expect(page.getByRole("button", { name: "Exit shopping mode", exact: true })).toBeVisible();
        await page.goForward();
        await page.goForward();
        await expect(page).toHaveURL(/mode=arrange/);
        await page.reload();
        await expect(page.getByLabel("Page options", { exact: true })).toBeVisible();
        await page.getByLabel("Page options", { exact: true }).click();
        await expect(page.getByRole("menuitemcheckbox", { name: "Done arranging", exact: true })).toHaveAttribute("aria-checked", "true");
      });
      await check("meal details, saved meal context, scaling and editor Back", async () => {
        await open(`#/plan?week=2026-10-31&view=recipe&id=${recipe.id}&meal=${meal.id}&scale=2`);
        await expect(dialog()).toHaveAttribute("aria-label", "Meal details");
        await expect(dialog().locator("h1")).toHaveText(recipe.title);
        await expect(dialog().getByLabel("Preview recipe scale")).toHaveValue("2");
        await expect(dialog()).toContainText("6 servings");
        await dialog().getByRole("button", { name: "Edit meal", exact: true }).click();
        await expect(page).toHaveURL(/view=editor/);
        await page.goBack();
        await expect(dialog().locator("h1")).toHaveText(recipe.title);
        await expect(dialog().getByLabel("Preview recipe scale")).toHaveValue("2");
        await page.goForward();
        await expect(dialog()).toHaveAttribute("aria-label", "Edit meal");
        await page.goBack();
        await shot("recipe");
      });
      await check("fresh deep link Back stays in Hearth; reload does not grow history", async () => {
        const direct = await context.newPage();
        try {
          await direct.goto(`${root}/#/recipes?view=recipe&id=${recipe.id}`);
          await expect(direct.locator(".modal[data-open] h1")).toHaveText(recipe.title);
          const length = await direct.evaluate(() => history.length);
          await direct.reload();
          await expect(direct.locator(".modal[data-open] h1")).toHaveText(recipe.title);
          assert.equal(await direct.evaluate(() => history.length), length);
          await direct.goBack();
          await expect(direct).toHaveURL(`${root}/#/recipes`);
          await expect(direct.locator(".modal[data-open]")).toHaveCount(0);
          await direct.goForward();
          await expect(direct.locator(".modal[data-open] h1")).toHaveText(recipe.title);
        } finally { await direct.close(); }
      });
      await check("direct recipe close stays in Hearth; missing/deleted entities recover", async () => {
        await open(`#/recipes?view=recipe&id=${recipe.id}`);
        await dialog().getByRole("button", { name: "Close dialog" }).click();
        await expect(dialog()).toHaveCount(0);
        await expect(page).toHaveURL(`${root}/#/recipes`);
        await open(`#/recipes?view=recipe&id=${id()}`);
        await expect(page.getByRole("alert")).toContainText("no longer available");
        await expect(dialog()).toHaveCount(0);
        await shot("missing");
      });
      await check("all saved entity and flow links hydrate from household data", async () => {
        for (const [hash, title] of [
          [`#/plan?week=2026-10-31&view=meal&id=${meal.id}`, "Edit meal"],
          [`#/plan?week=2026-10-31&view=editor&id=${recipe.id}&meal=${meal.id}`, "Edit meal"],
          [`#/plan?week=2026-10-31&view=meal&id=${noteMeal.id}`, "Edit meal"],
          [`#/groceries?view=grocery&id=${grocery.id}`, "Grocery item"],
          [`#/recipes?view=collection&id=${collection.id}`, "Edit collection"],
          [`#/recipes?view=editor&id=${recipe.id}`, "Edit recipe"],
          ["#/recipes?view=collections", "Manage collections"],
          ["#/recipes?view=import", "Import a recipe"],
          ["#/shopping?view=shopping-recipes", "Add from meals"],
          ["#/shopping?view=shopping-lists", "Shopping lists"],
          ["#/plan?view=chatgpt", "Use Hearth in ChatGPT"],
          ["#/recipes?view=editor", "Add a recipe"],
          ["#/groceries?view=grocery", "Grocery item"],
          ["#/recipes?view=collection", "Add collection"],
          [`#/plan?week=2026-10-31&view=meal&date=2026-11-06&recipe=${recipe.id}`, "Add a meal"],
        ]) {
          await open(hash);
          await expect(dialog()).toHaveAttribute("aria-label", title);
          // A new recipe starts from a link to import, so its header keeps only Close.
          await expect(dialog().getByRole("button", { name: "Share link" })).toHaveCount(title === "Add a recipe" ? 0 : 1);
        }
      });
      await check("nested meal draft survives preview Back, never leaks into URL/history or reload", async () => {
        await open(`#/plan?week=2026-10-31&view=meal&date=2026-11-06&recipe=${recipe.id}`);
        await dialog().getByLabel(/A note for this meal/).fill("PRIVATE DRAFT DO NOT SHARE");
        await dialog().getByRole("button", { name: /View recipe/ }).click();
        await expect(dialog()).toHaveAttribute("aria-label", "Meal details");
        assert(!page.url().includes("PRIVATE"));
        assert(!JSON.stringify(await page.evaluate(() => history.state)).includes("PRIVATE"));
        await page.goBack();
        await expect(dialog().getByLabel(/A note for this meal/)).toHaveValue("PRIVATE DRAFT DO NOT SHARE");
        await page.reload();
        await expect(dialog().getByLabel(/A note for this meal/)).toHaveValue("");
      });
      await check("recipe collection/search and grocery search links restore filters", async () => {
        await open(`#/recipes?collection=${collection.id}&search=lentil`);
        await expect(page.locator(".recipe-row-main")).toHaveCount(1);
        await expect(page.locator(".recipe-row-main")).toContainText(recipe.title);
        await page.reload();
        await expect(page.locator(".recipe-row-main")).toHaveCount(1);
        await page.locator(".recipe-row-main").click();
        await expect(page).toHaveURL(new RegExp(`view=recipe&id=${recipe.id}`));
        await dialog().getByRole("button", { name: "Close dialog" }).click();
        await expect(dialog()).toHaveCount(0);
        await expect(page).toHaveURL(`${root}/#/recipes?collection=${collection.id}&search=lentil`);
        await expect(page.locator(".recipe-row-main")).toHaveCount(1);
        await open(`#/groceries?search=${encodeURIComponent(grocery.name)}`);
        await expect(page.getByRole("button", { name: `Edit grocery item ${grocery.name}` })).toBeVisible();
      });
      await check("recipe sort by title or addition order is shareable and follows Back", async () => {
        const titles = new Map([...original.recipes.map((entry) => [entry.id, entry.title] as const), [recipe.id, recipe.title]]);
        const oldest = [...original.recipesAdded, recipe.id].map((entry) => titles.get(entry) ?? entry);
        const az = [...titles.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true }));
        const rows = page.locator(".recipe-row h2");
        const sort = page.getByLabel("Sort recipes");
        await open("#/recipes");
        await expect(sort).toHaveValue("az");
        await expect(rows).toHaveText(az);
        await sort.selectOption("newest");
        await expect(page).toHaveURL(`${root}/#/recipes?sort=newest`);
        await expect(rows).toHaveText([...oldest].reverse());
        await sort.selectOption("za");
        await expect(rows).toHaveText([...az].reverse());
        await page.goBack();
        await expect(sort).toHaveValue("newest");
        await expect(rows.first()).toHaveText(recipe.title);
        await open(`#/recipes?collection=${collection.id}&sort=oldest`);
        await page.reload();
        await expect(sort).toHaveValue("oldest");
        await expect(rows).toHaveText([recipe.title]);
        await open("#/recipes?sort=oldest");
        await expect(rows).toHaveText(oldest);
      });
      await check("UI navigation creates shareable meal links; saved edits close to a reloadable page", async () => {
        try {
          await open("#/plan?week=2026-10-31");
          await page.locator(".meal-card").filter({ hasText: recipe.title }).click();
          await expect(page).toHaveURL(`${root}/#/plan?week=2026-10-31&view=recipe&id=${recipe.id}&meal=${meal.id}`);
          await expect(dialog()).toHaveAttribute("aria-label", "Meal details");
          await expect(dialog().getByRole("button", { name: "Edit meal", exact: true })).toBeVisible();
          await dialog().getByRole("button", { name: "Close dialog" }).click();
          await page.getByRole("button", { name: `Actions for meal ${recipe.title}`, exact: true }).click();
          await page.getByRole("button", { name: "Edit meal", exact: true }).focus();
          await page.keyboard.press("Escape");
          await expect(page.getByRole("button", { name: `Actions for meal ${recipe.title}`, exact: true })).toBeFocused();
          await expect(page.getByRole("button", { name: "Edit meal", exact: true })).toHaveCount(0);
          await page.getByRole("button", { name: `Actions for meal ${recipe.title}`, exact: true }).click();
          await page.getByRole("button", { name: "Edit meal", exact: true }).click();
          await expect(page).toHaveURL(new RegExp(`view=editor&id=${recipe.id}&meal=${meal.id}`));
          await expect(dialog()).toHaveAttribute("aria-label", "Edit meal");
          await dialog().getByLabel("Meal note", { exact: true }).fill("Saved by navigation E2E");
          const saved = page.waitForResponse(response => new URL(response.url()).pathname === "/api/meals" && response.request().method() === "PUT");
          await dialog().getByRole("button", { name: "Save meal", exact: true }).click();
          assert.equal((await saved).status(), 200, "Meal editor save must be accepted before closing");
          await expect(dialog()).toHaveCount(0);
          await expect(page).toHaveURL(`${root}/#/plan?week=2026-10-31`);
          await page.reload();
          await open(`#/plan?week=2026-10-31&view=editor&id=${recipe.id}&meal=${meal.id}`);
          await expect(dialog().getByLabel("Meal note", { exact: true })).toHaveValue("Saved by navigation E2E");
        } finally { await api("meals", "PUT", meal); }
      });
      await check("same-source meals keep independent snapshots, inline notes and navigation identity", async () => {
        const before = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
        const first = before.meals.find(entry => entry.id === meal.id);
        assert(first?.recipe, "The first fixture must have a persisted meal snapshot");
        const second = { ...meal, id: id(), note: "Independent second meal control" };
        const substitute = { ...grocery, id: id(), name: "Navigation smoke chickpeas", aliases: [] };
        const edited = {
          ...first,
          note: "Only the first meal gets this editor note.",
          recipe: {
            ...first.recipe,
            title: "Navigation independently edited lentil dinner",
            ingredients: first.recipe.ingredients.map(item => ({ ...item, name: substitute.name, quantity: 375, groceryItemId: substitute.id })),
            instructions: ["Simmer this dinner gently, then rest for five minutes."],
          },
        };
        try {
          await api("groceries", "PUT", substitute);
          await api("meals", "PUT", second);
          const seeded = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
          const secondSaved = seeded.meals.find(entry => entry.id === second.id);
          assert(secondSaved?.recipe);
          assert.deepEqual(secondSaved.recipe, first.recipe, "Both meals start with the same source content");
          await open("#/plan?week=2026-10-31");
          await page.locator(".meal-card").filter({ hasText: first.note }).click();
          await expect(dialog()).toHaveAttribute("aria-label", "Meal details");
          const detailUrl = page.url();
          assert.equal(new URLSearchParams(new URL(detailUrl).hash.split("?")[1]).get("meal"), first.id);
          await dialog().getByRole("button", { name: "Edit meal", exact: true }).click();
          await expect(dialog()).toHaveAttribute("aria-label", "Edit meal");
          await expect(dialog().getByLabel("Meal name", { exact: true })).toHaveValue(first.recipe.title);
          await expect(dialog().getByLabel("Date", { exact: true })).toHaveValue(first.date);
          await expect(dialog().getByLabel("Meal", { exact: true })).toHaveValue(first.slot);
          await expect(dialog().getByLabel("Scale", { exact: true })).toHaveValue(String(first.scale));
          await dialog().getByLabel("Meal name", { exact: true }).fill(edited.recipe.title);
          await dialog().getByLabel("Ingredient 1 name", { exact: true }).fill(edited.recipe.ingredients[0].name);
          await dialog().getByLabel("Ingredient 1 quantity", { exact: true }).fill("375");
          await dialog().getByLabel("Step 1", { exact: true }).fill(edited.recipe.instructions[0]);
          await dialog().getByLabel("Meal note", { exact: true }).fill(edited.note);
          const editorUrl = page.url();
          await dialog().getByRole("button", { name: "Save meal", exact: true }).click();
          await expect(dialog()).toHaveCount(0);
          await page.reload();
          await expect(page.locator(".meal-card").filter({ hasText: edited.recipe.title })).toContainText(edited.note);
          await expect(page.locator(".meal-card").filter({ hasText: second.note })).toContainText(recipe.title);
          const saved = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
          assert.deepEqual(householdContent(saved), householdContent({ ...seeded, meals: seeded.meals.map(entry => entry.id === first.id ? edited : entry) }), "Editing one meal must preserve the second snapshot, source recipes and the rest of the household");

          await page.locator(".meal-card").filter({ hasText: edited.recipe.title }).click();
          await expect(page).toHaveURL(detailUrl);
          await expect(dialog().locator(".ingredient-list")).toContainText(edited.recipe.ingredients[0].name);
          await expect(dialog().locator(".instructions")).toContainText(edited.recipe.instructions[0]);
          await dialog().getByRole("button", { name: "View recipe", exact: true }).click();
          await expect(dialog()).toHaveAttribute("aria-label", "Recipe details");
          await expect(dialog().locator("h1")).toHaveText(recipe.title);
          await expect(dialog().getByRole("button", { name: "Edit recipe", exact: true })).toHaveText("Edit recipe");
          await expect(dialog().locator(".ingredient-list li")).toHaveCount(1);
          await expect(dialog().locator(".ingredient-list")).toContainText(grocery.name);
          await expect(dialog().locator(".ingredient-list strong")).toHaveText("250 g");
          await expect(dialog().locator(".instructions li p")).toHaveText(recipe.instructions);
          const historyEntries = dialog().locator(".meal-history-entry");
          await expect(historyEntries).toHaveCount(2);
          await expect(historyEntries.filter({ hasText: edited.recipe.title })).toContainText(edited.note);
          await historyEntries.filter({ hasText: edited.recipe.title }).click();
          await expect(page).toHaveURL(detailUrl);
          await expect(dialog()).toHaveAttribute("aria-label", "Meal details");
          await expect(dialog().locator("h1")).toHaveText(edited.recipe.title);
          await page.goBack();
          await expect(dialog()).toHaveAttribute("aria-label", "Recipe details");
          await page.goBack();
          await expect(page).toHaveURL(detailUrl);
          await expect(dialog().locator("h1")).toHaveText(edited.recipe.title);

          const firstNote = "First meal inline note; keep its edited ingredients and steps.";
          await dialog().getByRole("button", { name: "Edit meal note", exact: true }).click();
          await dialog().getByLabel("Meal note", { exact: true }).fill(firstNote);
          await dialog().getByRole("button", { name: "Save note", exact: true }).click();
          await expect(dialog().locator(".meal-detail-note p")).toHaveText(firstNote);
          await expect(page).toHaveURL(detailUrl);
          const firstNoted = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
          assert.deepEqual(householdContent(firstNoted), householdContent({ ...saved, meals: saved.meals.map(entry => entry.id === first.id ? { ...edited, note: firstNote } : entry) }));
          await dialog().getByRole("button", { name: "Close dialog", exact: true }).click();
          await page.locator(".meal-card").filter({ hasText: second.note }).click();
          await expect(dialog().locator("h1")).toHaveText(recipe.title);
          const secondNote = "Second meal inline note; keep the original snapshot.";
          await dialog().getByRole("button", { name: "Edit meal note", exact: true }).click();
          await dialog().getByLabel("Meal note", { exact: true }).fill(secondNote);
          await dialog().getByRole("button", { name: "Save note", exact: true }).click();
          await expect(dialog().locator(".meal-detail-note p")).toHaveText(secondNote);
          await page.reload();
          await expect(dialog().locator("h1")).toHaveText(recipe.title);
          await expect(dialog().locator(".meal-detail-note p")).toHaveText(secondNote);
          await expect(dialog().locator(".ingredient-list strong")).toHaveText("375 g");
          await expect(dialog().locator(".instructions li p")).toHaveText(recipe.instructions);
          const bothNoted = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
          assert.deepEqual(householdContent(bothNoted), householdContent({ ...firstNoted, meals: firstNoted.meals.map(entry => entry.id === second.id ? { ...secondSaved, note: secondNote } : entry) }));

          const direct = await context.newPage();
          try {
            await direct.goto(detailUrl);
            await expect(direct.getByRole("dialog", { name: "Meal details", exact: true })).toBeVisible();
            await expect(direct.locator(".modal[data-open] h1")).toHaveText(edited.recipe.title);
            await expect(direct.locator(".meal-detail-note p")).toHaveText(firstNote);
            const length = await direct.evaluate(() => history.length);
            await direct.reload();
            await expect(direct.locator(".modal[data-open] h1")).toHaveText(edited.recipe.title);
            assert.equal(await direct.evaluate(() => history.length), length);
            await direct.goBack();
            await expect(direct).toHaveURL(`${root}/#/plan?week=2026-10-31`);
            await expect(direct.locator(".modal[data-open]")).toHaveCount(0);
            await direct.goForward();
            await expect(direct).toHaveURL(detailUrl);
            await expect(direct.locator(".modal[data-open] h1")).toHaveText(edited.recipe.title);
          } finally { await direct.close(); }
          await page.goto(editorUrl);
          await expect(dialog().getByLabel("Meal name", { exact: true })).toHaveValue(edited.recipe.title);
          await expect(dialog().getByLabel("Ingredient 1 name", { exact: true })).toHaveValue(edited.recipe.ingredients[0].name);
          await expect(dialog().getByLabel("Ingredient 1 quantity", { exact: true })).toHaveValue("375");
          await expect(dialog().getByLabel("Step 1", { exact: true })).toHaveValue(edited.recipe.instructions[0]);
          await expect(dialog().getByLabel("Meal note", { exact: true })).toHaveValue(firstNote);
          await shot("independent-meal-editor");

          await open(`#/shopping?list=${list.id}&view=shopping-recipes`);
          await dialog().getByRole("checkbox", { name: new RegExp(edited.recipe.title) }).check();
          await dialog().getByRole("button", { name: "Review items", exact: true }).click();
          await expect(dialog().locator(".shopping-review-item")).toHaveCount(1);
          await expect(dialog().locator(".shopping-review-item")).toContainText(substitute.name);
          await expect(dialog().locator(".shopping-review-item")).toContainText("Recipes need 562.5 g");
          await expect(dialog().getByLabel(`Packages to buy for ${substitute.name}`, { exact: true })).toHaveValue("2");
          await shot("substituted-meal-groceries");
          await dialog().getByRole("button", { name: "Back", exact: true }).click();
          await dialog().getByRole("checkbox", { name: new RegExp(recipe.title) }).check();
          await dialog().getByRole("button", { name: "Review items", exact: true }).click();
          await expect(dialog().locator(".shopping-review-item")).toHaveCount(2);
          await expect(dialog().getByLabel(`Packages to buy for ${grocery.name}`, { exact: true })).toHaveValue("1");
          await dialog().getByRole("button", { name: "Add 2 items", exact: true }).click();
          await expect(dialog()).toHaveCount(0);
          await page.reload();
          const shopped = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
          assert.equal(listItems(shopped).find(entry => entry.groceryId === substitute.id)?.packages, 2);
          assert.equal(listItems(shopped).find(entry => entry.groceryId === grocery.id)?.packages, 1);
          assert.deepEqual(shopped.recipes, bothNoted.recipes);
          assert.deepEqual(shopped.meals, bothNoted.meals);
        } finally {
          // Omission preserves a snapshot, so restoration must send the captured content explicitly.
          try { await api("meals", "PUT", first); }
          finally {
            await api(`meals/${second.id}`, "DELETE");
            await api(`shopping-lists/${list.id}/items`, "DELETE", { groceryIds: [grocery.id] });
            await api(`groceries/${substitute.id}`, "DELETE");
          }
          const restored = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
          assert.deepEqual(householdContent(restored), householdContent(before), "Independent-meal cleanup must preserve all pre-scenario data");
        }
      });
      await check("meal grocery link counts agree with review and recovery names the owning editor", async () => {
        const automatic = { ...grocery, id: id(), name: "Late matching chickpeas", aliases: [] };
        const deleted = { ...grocery, id: id(), name: "Deleted grocery", aliases: [] };
        const ambiguous = [
          { ...grocery, id: id(), name: "First ambiguous product", aliases: ["Ambiguous ingredient"] },
          { ...grocery, id: id(), name: "Second ambiguous product", aliases: ["Ambiguous ingredient"] },
        ];
        const chickpeas = { name: automatic.name, quantity: 150, unit: "g" };
        const source = { ...recipe, id: id(), title: "Grocery link meal", ingredients: [
          chickpeas, chickpeas,
          { name: deleted.name, quantity: 100, unit: "g", groceryItemId: deleted.id },
          { ...chickpeas, groceryItemId: null },
          { name: "Ambiguous ingredient", quantity: 100, unit: "g" },
        ] };
        const unplanned = { ...recipe, id: id(), title: "Unlinked source recipe", ingredients: [{ name: automatic.name, quantity: 100, unit: "g", groceryItemId: null }] };
        const planned = { ...meal, id: id(), recipeId: source.id, scale: 2 };
        try {
          await api("groceries", "PUT", deleted);
          await api("recipes", "PUT", source);
          await api("recipes", "PUT", unplanned);
          await api("meals", "PUT", planned);
          for (const product of [automatic, ...ambiguous]) await api("groceries", "PUT", product);
          await api(`groceries/${deleted.id}`, "DELETE");
          await open(`#/shopping?list=${list.id}&view=shopping-recipes`);
          const row = dialog().locator("label.shopping-recipe-option").filter({ hasText: source.title });
          const preview = dialog().locator(".shopping-recipe-preview");
          await expect(row).toContainText("2 of 5 ingredients linked");
          await row.getByRole("checkbox").check();
          await expect(preview).toContainText("3 unlinked ingredients will be skipped. Open Edit meal");
          await dialog().getByRole("button", { name: "Review items", exact: true }).click();
          await expect(dialog().locator(".shopping-review-item")).toHaveCount(1);
          await expect(dialog().locator(".shopping-review-item")).toContainText("Recipes need 600 g");
          await expect(dialog().getByLabel(`Packages to buy for ${automatic.name}`, { exact: true })).toHaveValue("2");
          await expect(preview).toContainText("3 unlinked ingredients will be skipped. Open Edit meal");
          await dialog().getByRole("button", { name: "Back", exact: true }).click();
          await expect(row.getByRole("checkbox")).toBeChecked();
          await shot("meal-grocery-links");
          await dialog().getByRole("button", { name: "Review items", exact: true }).click();
          await dialog().getByRole("button", { name: "Add 1 item", exact: true }).click();
          await expect(dialog()).toHaveCount(0);
          await page.reload();
          await expect(page.locator(".purchase-row").filter({ hasText: automatic.name }).locator(".purchase-sources")).toHaveText(source.title);
          const saved = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
          const purchase = listItems(saved).find(entry => entry.groceryId === automatic.id);
          assert.equal(purchase?.packages, 2);
          assert.deepEqual(purchase.sources, [{ title: source.title, mealId: planned.id, date: planned.date }]);

          // Losing the sole usable product must disable review, without reviving explicit null/deleted links.
          await api(`groceries/${automatic.id}`, "DELETE");
          await open("#/shopping?view=shopping-recipes");
          await expect(row).toContainText("0 of 5 ingredients linked");
          await row.getByRole("checkbox").check();
          await expect(dialog().getByRole("button", { name: "Review items", exact: true })).toBeDisabled();
          await expect(dialog().locator("#shopping-recipe-blocked")).toHaveText("No linked grocery items. Open Edit meal to link these ingredients.");
          await preview.scrollIntoViewIfNeeded();
          await shot("meal-grocery-recovery");
          const recipeRow = dialog().locator("label.shopping-recipe-option").filter({ hasText: unplanned.title });
          await recipeRow.getByRole("checkbox").check();
          await expect(preview).toContainText("Use Edit meal for planned meals and Edit recipe for unplanned recipes");
          await expect(dialog().locator("#shopping-recipe-blocked")).toContainText("Use Edit meal for planned meals and Edit recipe for unplanned recipes");
          await preview.scrollIntoViewIfNeeded();
          await shot("mixed-grocery-recovery");
          await row.getByRole("checkbox").uncheck();
          await expect(preview).toContainText("Open Edit recipe to link these ingredients.");
          await expect(dialog().locator("#shopping-recipe-blocked")).toHaveText("No linked grocery items. Open Edit recipe to link these ingredients.");
          await preview.scrollIntoViewIfNeeded();
          await shot("recipe-grocery-recovery");
        } finally {
          await api(`meals/${planned.id}`, "DELETE");
          for (const entry of [source, unplanned]) await api(`recipes/${entry.id}`, "DELETE");
          for (const product of [automatic, deleted, ...ambiguous]) await api(`groceries/${product.id}`, "DELETE");
        }
      });
      await check("moving a detached meal preserves its private recipe until saved as a note", async () => {
        const product = { ...grocery, id: id(), name: `Yellow split peas ${id()}`, aliases: [] };
        const source = { ...recipe, id: id(), title: "Split pea soup" };
        const planned = { ...meal, id: id(), recipeId: source.id, note: "", recipe: {
          ...source, instructions: ["Save half the peas for texture."], ingredients: [{ name: product.name, quantity: 175, unit: "g" }],
        } };
        const saved = async () => Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json()).meals.find(entry => entry.id === planned.id);
        const edit = () => open(`#/plan?week=2026-10-31&view=meal&id=${planned.id}`);
        const save = async () => {
          await dialog().getByRole("button", { name: "Save", exact: true }).click();
          await expect(dialog()).toHaveCount(0);
        };
        try {
          await api("recipes", "PUT", source);
          await api("meals", "PUT", planned);
          await api(`recipes/${source.id}`, "DELETE");
          // Matching a newly available product would silently change this meal's shopping ingredients.
          await api("groceries", "PUT", product);
          const detached = await saved();
          assert(detached?.recipe && detached.recipeId === null);
          assert.deepEqual(detached.recipe, planned.recipe);
          await edit();
          await dialog().getByLabel("Date", { exact: true }).fill("2026-11-04");
          await save();
          const moved = await saved();
          assert(moved);
          await open(`#/plan?week=2026-10-31&view=editor&id=${source.id}&meal=${planned.id}`);
          await dialog().getByLabel("Date", { exact: true }).fill("2026-11-05");
          await dialog().getByRole("button", { name: "Save meal", exact: true }).click();
          await expect(dialog()).toHaveCount(0);
          const edited = await saved();
          assert(edited);
          await edit();
          const planType = dialog().getByLabel("Plan type");
          await planType.selectOption("note");
          await planType.selectOption("recipe");
          const restoredTitle = await dialog().locator(".selected-recipe strong").innerText();
          await planType.selectOption("note");
          await dialog().getByLabel("What’s the plan?").fill("Dinner out");
          await save();
          const note = await saved();
          assert(note);
          const original = withoutRevision(detached);
          assert.deepEqual({ moved: withoutRevision(moved), edited: withoutRevision(edited), restoredTitle, note: withoutRevision(note) }, {
            moved: { ...original, date: "2026-11-04" },
            edited: { ...original, date: "2026-11-05" },
            restoredTitle: source.title,
            note: { ...original, date: "2026-11-05", recipe: null, note: "Dinner out" },
          });
        } finally {
          await api(`meals/${planned.id}`, "DELETE");
          await api(`recipes/${source.id}`, "DELETE");
          await api(`groceries/${product.id}`, "DELETE");
        }
      });
      await check("Change recipe opens choices and Save persists the replacement without losing meal fields", async () => {
        const replacement = { ...recipe, id: id(), title: "Navigation replacement dinner" };
        try {
          await api("recipes", "PUT", replacement);
          await open(`#/plan?week=2026-10-31&view=meal&id=${meal.id}`);
          await page.reload();
          await dialog().getByLabel(/A note for this meal/).fill("Keep this meal note");
          await dialog().getByRole("button", { name: "Change recipe", exact: true }).click();
          await expect(dialog().getByRole("list", { name: "Matching recipes", exact: true })).toBeVisible();
          await dialog().getByRole("searchbox", { name: "Recipe", exact: true }).fill(replacement.title);
          await dialog().getByRole("button", { name: new RegExp(replacement.title) }).click();
          await expect(dialog().locator(".selected-recipe")).toContainText(replacement.title);
          await expect(dialog().getByLabel("Date", { exact: true })).toHaveValue(meal.date);
          await expect(dialog().getByLabel("Recipe scale", { exact: true })).toHaveValue("1.5");
          await dialog().locator(".selected-recipe").click();
          await dialog().getByRole("button", { name: "Back to meal", exact: true }).click();
          await expect(dialog().locator(".selected-recipe")).toContainText(replacement.title);
          await expect(dialog().getByLabel(/A note for this meal/)).toHaveValue("Keep this meal note");
          await shot("meal-change-recipe");
          await dialog().getByRole("button", { name: "Save", exact: true }).click();
          await expect(dialog()).toHaveCount(0);
          const state = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
          const replacementSource = state.recipes.find(entry => entry.id === replacement.id);
          assert(replacementSource);
          const saved = state.meals.find(entry => entry.id === meal.id);
          assert(saved?.revision, "Saved meal has a revision");
          assert(saved.recipe, "Replacement meal has a recipe snapshot");
          assert.deepEqual({ ...withoutRevision(saved), recipe: withoutRevision(saved.recipe) }, { ...meal, recipeId: replacement.id, recipe: withoutRevision(replacementSource), note: "Keep this meal note" });
        } finally {
          await api("meals", "PUT", meal);
          await api(`recipes/${replacement.id}`, "DELETE");
          await page.reload();
        }
      });
      await check("Back during a pending meal save keeps the user's destination after the write completes", async () => {
        await open("#/plan?week=2026-10-31");
        await page.getByRole("button", { name: `Actions for meal ${recipe.title}`, exact: true }).click();
        await page.getByRole("button", { name: "Edit meal", exact: true }).click();
        await dialog().getByLabel("Meal note", { exact: true }).fill("Pending navigation save");
        let release: (() => void) | undefined;
        let requested: (() => void) | undefined;
        const held = new Promise<void>((done) => { release = done; });
        const started = new Promise<void>((done) => { requested = done; });
        const hold = async (route: Playwright.Route) => { requested?.(); await held; await route.continue(); };
        await page.route("**/api/meals", hold);
        try {
          await dialog().getByRole("button", { name: "Save meal", exact: true }).click();
          await started;
          await page.goBack();
          await expect(dialog()).toHaveCount(0);
          release?.();
          await expect(page.getByText("Meal saved", { exact: true })).toBeVisible();
          await expect(dialog()).toHaveCount(0);
          await expect(page).toHaveURL(`${root}/#/plan?week=2026-10-31`);
          const saved = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
          assert.equal(saved.meals.find((item) => item.id === meal.id)?.note, "Pending navigation save");
        } finally {
          release?.(); await page.unroute("**/api/meals", hold);
          await api("meals", "PUT", meal);
        }
      });
      await check("deleted recipe links show unavailable instead of a stale recipe or blank editor", async () => {
        await open(`#/recipes?view=recipe&id=${recipe.id}`);
        await expect(dialog().locator("h1")).toHaveText(recipe.title);
        await api(`meals/${meal.id}`, "DELETE");
        await api(`recipes/${recipe.id}`, "DELETE");
        await page.reload();
        await expect(page.getByRole("alert")).toContainText("no longer available");
        await expect(dialog()).toHaveCount(0);
        await open(`#/recipes?view=editor&id=${recipe.id}`);
        await expect(page.getByRole("alert")).toContainText("no longer available");
        await expect(dialog()).toHaveCount(0);
        await api("recipes", "PUT", { ...recipe, expectedIngredients: null });
        await api("meals", "PUT", meal);
        await page.reload();
        await expect(dialog()).toHaveAttribute("aria-label", "Edit recipe");
      });
      await check("share affordance delivers exact recipe, plan and shopping links without credentials", async () => {
        // Exercise the UI-to-platform boundary on both engines; real native sheet needs an Apple device.
        await page.evaluate(() => Object.defineProperty(navigator, "share", { configurable: true, value: async (payload: ShareData) => { window.shared = payload; } }));
        // iPhone and iPad drop the page-level Share on the meal plan to give the week more room.
        if (profile !== "desktop") {
          await open("#/plan?week=2026-10-31");
          await expect(page.getByRole("button", { name: "Share link", exact: true })).toHaveCount(0);
        }
        const shared = [`#/recipes?view=recipe&id=${recipe.id}`, ...(profile === "desktop" ? ["#/plan?week=2026-10-31"] : []), "#/shopping?mode=arrange"];
        for (const hash of shared) {
          await open(hash);
          await page.evaluate(() => Object.defineProperty(navigator, "share", { configurable: true, value: async (payload: ShareData) => { window.shared = payload; } }));
          await page.getByRole("button", { name: "Share link", exact: true }).last().click();
          await expect.poll(() => page.evaluate(() => window.shared?.url)).toBe(`${root}/${hash}`);
        }
        await page.evaluate(() => history.replaceState(history.state, "", `${location.pathname}?auth-secret=DO-NOT-SHARE${location.hash}&token=DO-NOT-SHARE`));
        await page.getByRole("button", { name: "Share link", exact: true }).click();
        await expect.poll(() => page.evaluate(() => window.shared?.url)).toBe(`${root}/#/shopping?mode=arrange`);
      });
      if (profile === "desktop") await check("clipboard fallback copies a reusable link", async () => {
        await context.grantPermissions(["clipboard-read", "clipboard-write"]);
        await open("#/plan?week=2026-10-31");
        await page.evaluate(() => Object.defineProperty(navigator, "share", { configurable: true, value: undefined }));
        await page.getByRole("button", { name: "Share link", exact: true }).click();
        await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(`${root}/#/plan?week=2026-10-31`);
      });
      if (profile !== "desktop") assert(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), "Touch profile required");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, "No page overflow");
    } finally {
      await context.close(); await browser.close();
    }
  }
  assert.deepEqual(errors, [], "No browser exceptions");
} finally {
  await api(`meals/${meal.id}`, "DELETE");
  await api(`meals/${noteMeal.id}`, "DELETE");
  for (const entry of edgeMeals) await api(`meals/${entry.id}`, "DELETE");
  await api(`recipes/${recipe.id}`, "DELETE");
  await api(`groceries/${grocery.id}`, "DELETE");
  await api(`collections/${collection.id}`, "DELETE");
  await api(`shopping-lists/${list.id}`, "DELETE");
}
const after = Schema.decodeUnknownSync(HouseholdSchema)(await (await fetch(`${root}/api/household`)).json());
assert.deepEqual(householdContent(after), householdContent(original), "Fixture cleanup must preserve original household");
verify(count);
console.log(`PASS ${count} navigation scenarios; household unchanged.`);
