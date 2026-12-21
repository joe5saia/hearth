import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Schema } from "effect";
import { HouseholdSchema } from "../src/domain.ts";
import { restoreShoppingLists, shoppingContent } from "./shopping-fixtures.ts";
import { smokeArgs } from "./smoke-args.ts";
// @ts-ignore Browser declarations exist only after task ui:setup, outside the checkout.
import type { Browser, BrowserContext, ConsoleMessage, Locator, Page } from "/tmp/hearth-ui/node_modules/playwright/index.d.ts";

declare global {
  interface Window {
    /** Smoke-owned writes drained before restoring household state. */
    uiWrites: Set<Promise<Response>>;
    /** Prevents new writes while smoke contexts shut down. */
    uiStopping?: boolean;
    /** Captured menu events used to diagnose pointer activation failures. */
    optionsEvents: { type: string; target: string | null; related: string | null }[];
    /** Original fetch restored after the deliberate aisle-save rejection. */
    aisleFetch: typeof fetch;
    /** Pointer modality observed by the native-touch scenario. */
    aislePointer: string;
  }
}

// Playwright is deliberately supplied by the UI-smoke runner, not by this project.
// @ts-expect-error The parent task installs this exact external runtime.
const { chromium, webkit, devices }: typeof import("/tmp/hearth-ui/node_modules/playwright/index.d.ts") = await import("/tmp/hearth-ui/node_modules/playwright/index.mjs");

const { url: baseURL, only, selected } = smokeArgs();
const parsed = new URL(baseURL);
assert(["localhost", "127.0.0.1"].includes(parsed.hostname), "UI smoke refuses non-local URLs");
assert(["http:", "https:"].includes(parsed.protocol), "UI smoke requires HTTP(S)");
const root = parsed.origin;
const artifacts = resolve(".amp/in/artifacts");
await mkdir(artifacts, { recursive: true });

type Result = { case: string; engine: string; viewport: string; check: string; status: "pass" | "fail"; detail?: string | undefined };
const results: Result[] = [];
const failures: string[] = [];
const contexts: BrowserContext[] = [];
const tempExtraIds = new Set<string>();
const tempExtraNames = new Set<string>();
const renamedAisles = new Map<string, string>();
let changedOrder = false;
let shot = 0;

async function household() {
  const response = await fetch(`${root}/api/household`);
  assert(response.ok, `GET household returned ${response.status}`);
  const data: unknown = await response.json();
  assert(Schema.is(HouseholdSchema)(data), "Expected a valid household snapshot");
  return data;
}
const withoutRevision = <T extends { readonly revision?: string | undefined }>({ revision: _revision, ...value }: T) => value;
const householdContent = (state: typeof HouseholdSchema.Encoded) => ({ ...state,
  recipes: state.recipes.map(withoutRevision), meals: state.meals.map(withoutRevision),
  groceries: state.groceries.map(withoutRevision), collections: state.collections.map(withoutRevision),
  ...shoppingContent(state), shoppingOrder: withoutRevision(state.shoppingOrder),
});
const original = await household();
const originalText = JSON.stringify(householdContent(original));
// Membership writes go to a disposable list so the household's own lists are never changed.
const listId = `ui-smoke-${process.pid}`;
const shoppingHash = `#/shopping?list=${listId}`;
const listEntries = async () => (await household()).shoppingItems.filter((entry) => entry.listId === listId);
// Puts every grocery on the disposable list so catalog-wide row checks see the whole store; returns the undo.
async function listEveryGrocery() {
  const onList = new Set((await listEntries()).map((entry) => entry.groceryId));
  const added = (await household()).groceries.map((item) => item.id).filter((id) => !onList.has(id));
  for (let index = 0; index < added.length; index += 500)
    await api(`shopping-lists/${listId}/items`, "POST", { items: added.slice(index, index + 500).map((groceryId) => ({ groceryId })) });
  return async () => {
    for (let index = 0; index < added.length; index += 500)
      await api(`shopping-lists/${listId}/items`, "DELETE", { groceryIds: added.slice(index, index + 500) });
  };
}

async function api(path: string, method: string, body?: unknown) {
  // Intentional fixture writes only; never replace guards on intercepted browser requests.
  const resource = path.split("/")[0];
  if ((method === "PUT" || method === "DELETE") && (resource === "groceries" || resource === "shopping-order")) {
    const current = await household();
    const id = method === "DELETE" ? decodeURIComponent(path.slice(resource.length + 1)) : resource === "groceries" ? Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(body).id : undefined;
    const saved = resource === "shopping-order" ? current.shoppingOrder : current.groceries.find(item => item.id === id);
    if (method === "DELETE" && !saved) return;
    body = { ...(typeof body === "object" && body !== null ? body : {}), expectedRevision: saved?.revision ?? null };
  }
  const response = await fetch(`${root}/api/${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? null : JSON.stringify(body),
  });
  assert(response.ok, `${method} ${path} returned ${response.status}`);
}

function record(caseName: string, engine: string, viewport: string, check: string, error?: unknown) {
  const detail = error instanceof Error ? error.message : error ? String(error) : undefined;
  results.push({ case: caseName, engine, viewport, check, status: detail ? "fail" : "pass", detail });
  if (detail) failures.push(`${caseName} / ${check}: ${detail}`);
}

async function check(caseName: string, engine: string, viewport: string, name: string, action: () => unknown | Promise<unknown>) {
  if (!selected(`${caseName}: ${name}`)) return;
  try {
    await action();
    record(caseName, engine, viewport, name);
    console.log(`PASS ${caseName}: ${name}`);
  } catch (error) {
    record(caseName, engine, viewport, name, error);
    throw error;
  }
}

async function settle(page: Page) {
  await page.waitForLoadState("domcontentloaded");
  await page.locator("h1:visible, .shopping-summary strong:visible").first().waitFor({ state: "visible" });
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  });
}

async function auditLayout(page: Page, touch: boolean) {
  const problems = await page.evaluate((expectTouch: boolean) => {
    // checkVisibility also excludes content of closed <details>, which WebKit still gives a layout box.
    const visible = (element: Element) => {
      const box = element.getBoundingClientRect();
      return element.checkVisibility({ visibilityProperty: true }) && box.width > 0 && box.height > 0;
    };
    const offenders = [...document.querySelectorAll("body *, .modal[data-open] *")].filter((element) => {
      if (!visible(element)) return false;
      const box = element.getBoundingClientRect();
      return box.right > innerWidth + 2 || box.left < -2;
    }).slice(0, 8).map((element) => `${element.tagName.toLowerCase()}.${element.className}`);
    const dialogs = [...document.querySelectorAll(".modal[data-open]")].filter((element) => element.scrollWidth > element.clientWidth + 2);
    const unreachable = [...document.querySelectorAll("button,summary,a[href],input,select,textarea")]
      .filter(visible)
      .filter((element) => {
        const box = element.getBoundingClientRect();
        return box.right <= 0 || box.left >= innerWidth;
      }).length;
    return {
      bodyOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      offenders,
      dialogOverflow: dialogs.length,
      unreachable,
      coarse: matchMedia("(pointer: coarse)").matches,
      expectTouch,
      removedControls: [...document.querySelectorAll("button,a,h2")].filter((element) =>
        ["Export list", "A few familiar favorites"].includes(element.textContent?.trim() ?? "") && visible(element),
      ).length,
      phoneChat: (innerWidth <= 600 || expectTouch && innerHeight <= 500) && [...document.querySelectorAll('[aria-label="Use Hearth in ChatGPT"]')].some(element => visible(element) && !element.closest(".page-options")),
      phoneHeadingMisaligned: innerWidth <= 600 && [...document.querySelectorAll(".topbar")].some((heading) => {
        if (!visible(heading)) return false;
        // A title kept only for assistive technology has no visible position to align.
        const title = heading.querySelector("h1:not(.sr-only)")?.getBoundingClientRect();
        const action = heading.querySelector(".page-add")?.getBoundingClientRect();
        return !!title && !!action && Math.abs(title.top - action.top) > 16;
      }),
    };
  }, touch);
  assert(problems.bodyOverflow <= 2, `page horizontal overflow ${problems.bodyOverflow}px: ${problems.offenders.join(", ")}`);
  assert.equal(problems.dialogOverflow, 0, "open dialog has horizontal overflow");
  assert.equal(problems.unreachable, 0, "interactive controls are outside the horizontal viewport");
  assert.equal(problems.removedControls, 0, "removed favorites/export controls must not return");
  assert.equal(problems.phoneChat, false, "phone header must not show the ChatGPT icon");
  assert.equal(problems.phoneHeadingMisaligned, false, "phone heading and primary action are misaligned");
  if (touch) assert.equal(problems.coarse, true, "touch profile must match pointer: coarse");
}

async function screenshot(page: Page, name: string) {
  await page.screenshot({ path: resolve(artifacts, `${String(++shot).padStart(2, "0")}-${name}.png`), fullPage: false });
}

async function activate(locator: Locator, touch: boolean) {
  await locator.scrollIntoViewIfNeeded();
  touch ? await locator.tap() : await locator.click();
}

async function cancelDialog(page: Page) {
  const dialog = page.locator(".modal[data-open]").last();
  const title = await dialog.getAttribute("aria-label");
  assert(title, "Open dialogs must expose an accessible title");
  await dialog.getByRole("button", { name: "Close dialog" }).click();
  await page.getByRole("dialog", { name: title, exact: true }).waitFor({ state: "detached" });
  // Closing the last dialog goes Back asynchronously; let that land before the next navigation.
  await page.waitForFunction(() => document.querySelector(".modal[data-open]") || !location.hash.includes("view="));
}

async function commonNavigation(page: Page, touch: boolean, label: string, capture: boolean) {
  const viewport = page.viewportSize();
  assert(viewport, "Navigation scenario requires a viewport");
  await check(label, page.context().browser()?.browserType().name() ?? "webkit", `${viewport.width}×${viewport.height}`, "meal plan navigation, date disclosure, and unsaved meal cancellation", async () => {
    await page.goto(`${root}/#/plan`); await settle(page);
    // The plan is one scrolling timeline; a date jump scrolls the week containing that day into view.
    const weekInView = (day: string) => page.locator(".plan-week", { has: page.locator(day) }).evaluate((week: HTMLElement) => {
      const box = week.getBoundingClientRect();
      return box.top < innerHeight && box.bottom > 0;
    });
    if (touch) {
      // iPhone and iPad trade the title, Share, Add meal, and date picker for one Today button and each day's +.
      assert.equal(await page.locator(".topbar h1").evaluate((title: HTMLElement) => title.getBoundingClientRect().width), 1, "the plan title is for assistive technology only");
      await page.getByRole("heading", { name: "Meal plan", exact: true }).waitFor({ state: "attached" });
      for (const removed of [page.getByText("Jump to date", { exact: true }), page.getByRole("button", { name: "Share link" }), page.getByRole("button", { name: "Add a meal" }), page.locator("main").getByText("Shopping list")])
        assert.equal(await removed.count(), 0, "the plan header keeps only the timer, Today and page options");
      assert.equal(await page.locator("nav").getByRole("link", { name: "Shopping list" }).count(), 1, "Shopping list stays in the navigation");
      if (capture) await screenshot(page, `${label}-plan-header`);
      await page.goto(`${root}/#/plan?week=2029-12-29`); await settle(page);
      assert.equal(await page.locator(".day.is-today").count(), 0, "the starting week must not include today");
      await activate(page.getByRole("button", { name: "Go to today", exact: true }), touch);
      await page.locator(".day.is-today").waitFor();
      assert(await weekInView(".day.is-today"), "Today must scroll the current week into view");
      assert(await page.locator(".day.is-today").evaluate((day: HTMLElement) => {
        const header = document.querySelector(".topbar")?.getBoundingClientRect();
        const gap = header ? day.getBoundingClientRect().top - header.bottom : -1;
        return day === document.activeElement && gap >= 0 && gap <= 24;
      }), "Today must focus the current day directly below the sticky header");
      await auditLayout(page, touch);
      if (capture) await screenshot(page, `${label}-today`);
      await activate(page.locator(".day.is-today").getByRole("button", { name: /^Add meal for / }), touch);
    } else {
    const trigger = page.getByText("Jump to date", { exact: true });
    const openPicker = async () => {
      await activate(trigger, touch);
      // The native details toggle registers dismissal after the panel becomes visible.
      await settle(page);
    };
    await openPicker();
    await auditLayout(page, touch);
    assert(await page.locator(".date-picker-panel").evaluate((form: HTMLElement) => {
      const panel = form.getBoundingClientRect();
      return panel.top >= 0 && panel.bottom <= innerHeight && form.scrollWidth <= form.clientWidth && [...form.children].every(child => {
        const box = child.getBoundingClientRect();
        return box.left > panel.left && box.right < panel.right;
      });
    }), "date-picker controls must stay inside their panel, not merely inside the viewport");
    if (capture) await screenshot(page, `${label}-week-picker`);
    await page.getByRole("button", { name: "Next month", exact: true }).focus();
    await page.keyboard.press("Escape");
    await page.locator(".date-picker[open]").waitFor({ state: "detached" });
    assert(await trigger.evaluate((element: HTMLElement) => element === document.activeElement));
    await page.goto(`${root}/#/plan?week=2029-12-29`); await settle(page);
    await openPicker();
    await activate(page.getByRole("button", { name: "Next month", exact: true }), touch);
    assert.equal(await page.locator(".date-picker-heading strong").textContent(), "January 2030");
    await activate(page.getByRole("button", { name: "Friday, January 4, 2030", exact: true }), touch);
    await page.locator(".date-picker[open]").waitFor({ state: "detached" });
    assert.equal(await page.locator(".plan-week", { has: page.locator("#plan-2030-01-04") }).locator(".plan-week-heading").textContent(), "Dec 29, 2029 – Jan 4, 2030");
    assert(await weekInView("#plan-2030-01-04"), "the chosen date's week must be scrolled into view");
    assert(await page.locator("#plan-2030-01-04").evaluate(element => element === document.activeElement));
    await openPicker();
    await activate(page.getByRole("button", { name: "Today", exact: true }), touch);
    assert(await weekInView(".day.is-today"), "Today must scroll the current week into view");
    await openPicker();
    await activate(page.getByRole("button", { name: "Add a meal" }).first(), touch);
    // An outside tap must dismiss the picker; the kit closes it just after the tap.
    await page.locator(".date-picker[open]").waitFor({ state: "detached" });
    }
    const dialog = page.getByRole("dialog", { name: "Add a meal" });
    await dialog.waitFor();
    assert(await dialog.locator(".selected-recipe").evaluate((card: HTMLElement) => {
      const bounds = card.getBoundingClientRect();
      return [...card.children].every(child => {
        const box = child.getBoundingClientRect();
        return box.top >= bounds.top && box.bottom <= bounds.bottom && box.left >= bounds.left && box.right <= bounds.right;
      });
    }), "recipe preview must grow to contain its photo and wrapped title in the scrollable form");
    for (const control of [dialog.getByLabel("Date", { exact: true }), dialog.getByRole("combobox", { name: /^Meal/ })]) {
      assert(await control.evaluate((element: HTMLElement) => {
        const box = element.getBoundingClientRect();
        const parent = element.closest("label");
        if (!parent) throw new Error("Date and meal controls must have a containing label");
        const label = parent.getBoundingClientRect();
        return box.left >= label.left && box.right <= label.right + 1;
      }), "date and meal controls must stay inside their own columns");
    }
    if (capture) await screenshot(page, `${label}-meal-preview`);
    await dialog.getByLabel(/note for this meal/i).fill("UNSAVED UI smoke draft");
    await auditLayout(page, touch);
    if (capture) await screenshot(page, `${label}-meal-dialog`);
    await cancelDialog(page);
  });

  await check(label, page.context().browser()?.browserType().name() ?? "webkit", `${viewport.width}×${viewport.height}`, "planned meal opens fullscreen details and cancels independent edits", async () => {
    await page.goto(`${root}/#/plan`); await settle(page);
    // Pin the card by day and title: the timeline may load earlier weeks above it, changing `.first()`.
    const first = page.locator(".meal-card:not(.note-only-card)").first();
    const title = await first.locator("h3").textContent();
    const day = await first.evaluate((element: HTMLElement) => element.closest(".day")?.id);
    assert(title && day, "The first planned recipe needs a title and a day");
    const card = page.locator(`#${day} .meal-card:not(.note-only-card)`).filter({ has: page.getByRole("heading", { name: title, exact: true }) }).first();
    await activate(card, touch);
    const detail = page.getByRole("dialog", { name: "Meal details" });
    await detail.waitFor();
    assert.equal(await detail.locator("h1").textContent(), title);
    const bounds = await detail.boundingBox();
    const detailViewport = page.viewportSize();
    assert(bounds && detailViewport, "Meal details require a visible box and configured viewport");
    assert.equal(bounds.width, detailViewport.width);
    assert.equal(bounds.height, detailViewport.height);
    assert(await detail.getByRole("button", { name: "Edit meal", exact: true }).isVisible());
    assert(await detail.getByRole("button", { name: "View recipe", exact: true }).isVisible());
    await auditLayout(page, touch);
    if (capture) await screenshot(page, `${label}-planned-recipe-detail`);
    await page.keyboard.press("Escape");
    await detail.waitFor({ state: "detached" });
    assert.equal(await page.getByRole("dialog").and(page.locator(":not(.toast)")).count(), 0, "direct recipe close returns to the plan, not the editor");
    await activate(card.locator("..").getByRole("button", { name: /^Actions for meal / }), touch);
    await activate(page.getByRole("button", { name: "Edit meal", exact: true }), touch);
    const meal = page.getByRole("dialog", { name: "Edit meal" });
    await meal.waitFor();
    const viewport = page.viewportSize();
    assert(viewport, "Meal editor requires a configured viewport");
    const mobileEditor = viewport.width <= 850 || touch && viewport.height <= 500;
    const editorBounds = await meal.boundingBox();
    assert(editorBounds, "Meal editor must have a visible box");
    if (mobileEditor) {
      assert.deepEqual(editorBounds, { x: 0, y: 0, ...viewport }, "mobile meal editor fills the viewport");
      const heading = await meal.locator(".modal-heading").boundingBox();
      const footer = await meal.locator(".form-actions").boundingBox();
      const fields = meal.locator(".recipe-fields");
      const fieldBounds = await fields.boundingBox();
      assert(heading && footer && fieldBounds, "Meal editor header, footer and fields must have visible boxes");
      assert(fieldBounds.y >= heading.y + heading.height, "fields start below the fixed header");
      assert(fieldBounds.y + fieldBounds.height <= footer.y, "footer must not overlay scrolling fields");
      const lastStep = meal.getByLabel(/^Step \d+$/).last();
      await lastStep.scrollIntoViewIfNeeded();
      assert.deepEqual(await meal.locator(".modal-heading").boundingBox(), heading);
      assert.deepEqual(await meal.locator(".form-actions").boundingBox(), footer);
      const step = await lastStep.boundingBox();
      assert(step, "Meal instructions must have a visible box");
      assert(step.y < footer.y && step.y + step.height > heading.y + heading.height, "instructions stay reachable between header and footer");
      if (capture) await screenshot(page, `${label}-fullscreen-meal-scrolled`);
      await fields.evaluate((element: HTMLElement) => { element.scrollTop = 0; });
    } else {
      assert(editorBounds.width < viewport.width && editorBounds.height < viewport.height, "desktop retains a contained dialog");
    }
    if (capture) await screenshot(page, `${label}-edit-meal`);
    await meal.getByLabel("Date", { exact: true }).fill("2030-01-06");
    await meal.getByRole("combobox", { name: /^Meal/ }).selectOption("Lunch");
    await meal.getByLabel("Scale", { exact: true }).fill("1.5");
    await meal.getByLabel("Meal note", { exact: true }).fill("UNSAVED planner recipe draft");
    await meal.getByLabel("Meal name", { exact: true }).fill("UNSAVED meal title");
    await cancelDialog(page);
    assert.equal(await page.getByRole("dialog").and(page.locator(":not(.toast)")).count(), 0, "closing the card's editor returns to the plan");
    await activate(card, touch);
    await detail.waitFor();
    assert.equal(await detail.locator("h1").textContent(), title, "canceling leaves the saved meal unchanged");
    assert(!await detail.getByText("UNSAVED planner recipe draft", { exact: true }).count());
    await cancelDialog(page);
  });

  await check(label, page.context().browser()?.browserType().name() ?? "webkit", `${viewport.width}×${viewport.height}`, "recipes search, detail, scale, nested meal preview, and editor cancellation", async () => {
    await page.goto(`${root}/#/recipes`); await settle(page);
    const search = page.getByLabel("Search recipes");
    await search.fill("__no_recipe_should_match__");
    await page.getByText("No recipes found").waitFor();
    await search.fill("");
    const row = page.locator(".recipe-row-main").first();
    if (await row.count()) {
      await activate(row, touch);
      const detail = page.locator(".recipe-detail"); await detail.waitFor();
      await page.getByLabel("Preview recipe scale").selectOption("2");
      if (capture) await screenshot(page, `${label}-recipe-detail`);
      await auditLayout(page, touch);
      const recipeURL = page.url();
      await page.getByRole("link", { name: "Steps", exact: true }).focus();
      await page.keyboard.press("Enter");
      assert.equal(page.url(), recipeURL, "Cooking shortcuts must preserve the recipe deep link and scale");
      assert.equal(await page.evaluate(() => document.activeElement?.id), "recipe-steps", "Keyboard focus must follow the cooking shortcut");
      await page.keyboard.press("Tab");
      await detail.evaluate((element: HTMLElement) => { element.scrollTop = element.scrollHeight; });
      assert(await detail.evaluate((element: HTMLElement) => element.scrollHeight <= element.clientHeight || element.scrollTop > 0), "long recipe details must scroll vertically");
      await cancelDialog(page);
      await activate(page.getByRole("button", { name: "Add to plan" }).first(), touch);
      const meal = page.getByRole("dialog", { name: "Add a meal" }); await meal.waitFor();
      const chosen = meal.locator(".selected-recipe");
      if (await chosen.count()) {
        await activate(chosen, touch);
        await page.locator(".recipe-detail").waitFor();
        await activate(page.getByRole("button", { name: "Back to meal" }), touch);
        assert(await meal.isVisible(), "Back to meal must recover the meal draft");
      }
      await cancelDialog(page);
    }
    await activate(page.getByRole("button", { name: "Add a recipe" }), touch);
    const editor = page.getByRole("dialog", { name: "Add a recipe" }); await editor.waitFor();
    await editor.getByLabel("Recipe name").fill("UNSAVED UI smoke recipe");
    await editor.getByLabel("Ingredient 1 name").fill("temporary ingredient");
    await editor.locator(".ingredient-link-editor > summary").click();
    await editor.getByLabel("Grocery item for ingredient 1", { exact: true }).focus();
    await editor.getByRole("button", { name: "New Product", exact: true }).click();
    await editor.locator(".grocery-form, form").last().waitFor();
    await auditLayout(page, touch);
    await editor.getByRole("button", { name: /cancel/i }).last().click().catch(async () => {
      await editor.getByRole("button", { name: "Close" }).last().click();
    });
    await cancelDialog(page);
    // Recipes import from the link at the top of Add recipe, not from Page options.
    for (const name of ["Manage collections"]) {
      for (const escape of [true, false]) {
        const options = page.getByLabel("Page options", { exact: true });
        await options.focus(); await page.keyboard.press("Enter");
        await menuItem(page, name).focus();
        await page.keyboard.press("Enter");
        await page.locator(".modal[data-open]").waitFor();
        if (escape) {
          await page.keyboard.press("Escape");
          await page.locator(".modal[data-open]").waitFor({ state: "detached" });
        } else await cancelDialog(page);
        await settle(page);
        assert(await options.evaluate((element: HTMLElement) => element === document.activeElement), `${name} dismissal must return focus to visible Page options`);
      }
    }
  });

  await check(label, page.context().browser()?.browserType().name() ?? "webkit", `${viewport.width}×${viewport.height}`, "groceries catalog and unsaved grocery cancellation", async () => {
    await page.goto(`${root}/#/groceries`); await settle(page);
    const add = page.getByRole("button", { name: /add grocery item/i }).first();
    if (await add.count()) {
      await activate(add, touch);
      const dialog = page.getByRole("dialog", { name: "Grocery item" }); await dialog.waitFor();
      const text = dialog.locator('input[type="text"]').first(); if (await text.count()) await text.fill("UNSAVED UI smoke product");
      await auditLayout(page, touch); await cancelDialog(page);
    }
  });
}

async function shoppingAndTimers(page: Page, touch: boolean, label: string, capture: boolean) {
  const viewport = page.viewportSize();
  assert(viewport, "Shopping and timers scenario requires a viewport");
  await check(label, page.context().browser()?.browserType().name() ?? "webkit", `${viewport.width}×${viewport.height}`, "focused page-options menu activates Arrange route with pointer input", async () => {
    await page.goto(`${root}/${shoppingHash}`); await settle(page);
    const options = page.getByLabel("Page options", { exact: true });
    await options.focus();
    await page.keyboard.press("Enter");
    await page.evaluate(() => {
      const menu = document.querySelector(".page-options");
      if (!menu) throw new Error("Page options menu is missing");
      window.optionsEvents = [];
      for (const type of ["pointerdown", "focusout", "click"]) menu.addEventListener(type, (event: Event) => {
        window.optionsEvents.push({ type, target: event.target instanceof Element ? event.target.tagName : null, related: event instanceof FocusEvent && event.relatedTarget instanceof Element ? event.relatedTarget.tagName : null });
      }, { capture: true });
    });
    await activate(menuItem(page, "Arrange route"), touch);
    assert(await page.locator(".route-editor").isVisible(), `Arrange route did not activate: ${JSON.stringify(await page.evaluate(() => window.optionsEvents))}`);
    await activate(options, touch);
    await activate(menuItem(page, "Done arranging"), touch);
    assert.equal(await page.locator(".route-editor").count(), 0);
    await options.focus();
    await page.keyboard.press("Enter");
    // Exercise browsers that clear focus rather than focusing a pointer-activated menu button.
    await page.evaluate(() => {
      const button = document.querySelector('.page-options-menu [role^="menuitem"]');
      if (!button) throw new Error("Page options button is missing");
      button.addEventListener("pointerdown", event => {
        event.preventDefault();
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      }, { once: true });
    });
    await activate(menuItem(page, "Arrange route"), touch);
    assert(await page.locator(".route-editor").isVisible(), `Focus loss swallowed Arrange route: ${JSON.stringify(await page.evaluate(() => window.optionsEvents))}`);
    await activate(options, touch);
    await activate(menuItem(page, "Done arranging"), touch);
    await activate(options, touch);
    // Tap outside the open menu; on touch it covers the count at the right, so use the heading's left edge.
    const outside = page.locator(".extras-panel h2");
    touch ? await outside.tap({ position: { x: 4, y: 4 } }) : await outside.click({ position: { x: 4, y: 4 } });
    // Outside pointer input must dismiss the menu; the kit closes it just after the event.
    await options.and(page.locator('[aria-expanded="false"]')).waitFor();
    await options.focus(); await page.keyboard.press("Enter");
    await menuItem(page, "Arrange route").focus();
    await page.getByLabel("New household item").focus();
    // Moving keyboard focus outside must dismiss the menu; the kit closes it just after the event.
    await options.and(page.locator('[aria-expanded="false"]')).waitFor();
  });
  await check(label, page.context().browser()?.browserType().name() ?? "webkit", `${viewport.width}×${viewport.height}`, "Add an item, details/grips, membership persistence and route recovery", async () => {
    await page.goto(`${root}/${shoppingHash}`); await settle(page);
    assert.equal(await page.locator(".shopping-range").count(), 0);
    const existing = original.groceries[0];
    if (existing) {
      await page.getByLabel("New household item").fill(existing.name.toUpperCase());
      // The field searches saved groceries as you type; clearing it hides the results.
      await page.getByRole("button", { name: `Use existing ${existing.name}` }).waitFor();
      await page.getByLabel("New household item").fill("");
      await page.locator(".extra-matches").waitFor({ state: "detached" });
    }
    const extraName = `Quick add smoke ${Date.now()}`;
    tempExtraNames.add(extraName);
    await page.getByLabel("New household item").fill(extraName);
    // A new item is created in the grocery editor, which holds the aisle, and saved straight onto the list.
    await activate(page.getByRole("button", { name: "Add household item" }), touch);
    assert.equal(await page.getByLabel("Store product name", { exact: true }).inputValue(), extraName, "editor starts with the typed name");
    await page.getByLabel("Aisle (optional)").fill("Smoke aisle");
    await activate(page.getByRole("button", { name: "Save grocery item" }), touch);
    await page.getByRole("button", { name: `Remove ${extraName} from this list`, exact: true }).waitFor();
    const added = (await household()).groceries.find((entry) => entry.name === extraName);
    assert(added, "quick-added grocery was not persisted");
    tempExtraIds.add(added.id);
    assert.equal(added.aisle, "Smoke aisle");
    assert((await listEntries()).some((entry) => entry.groceryId === added.id && entry.checked === 0), "quick-added grocery is not on the selected list");
    await api(`groceries/${encodeURIComponent(added.id)}`, "DELETE");
    tempExtraIds.delete(added.id);

    // A digits-only alias has no lexical search terms, so only the exact-match lookup can offer it.
    const digits = String(Date.now());
    const exact = { id: `quick-add-exact-${digits}`, name: `Quick add exact ${digits}`, url: "", aisle: "", quantity: 1, unit: "each", aliases: [digits] };
    tempExtraIds.add(exact.id);
    tempExtraNames.add(digits);
    await api("groceries", "PUT", exact);
    // A same-hash goto keeps the loaded household; reload to read the API-created grocery.
    await page.reload(); await settle(page);
    const before = (await household()).groceries.length;
    const useExact = page.getByRole("button", { name: `Use existing ${exact.name}` });
    await page.getByLabel("New household item").fill(digits);
    await useExact.waitFor();
    assert.equal(await useExact.getAttribute("aria-describedby").then((id) => page.locator(`[id="${id}"]`).textContent()), "No aisle", "suggestion describes its aisle and list status");
    // Hold the membership write open: quick-add must wait so its save cannot hide this write's outcome.
    let releaseCheck = () => {};
    const held = new Promise<void>((resolve) => { releaseCheck = resolve; });
    await page.route("**/api/shopping-lists/*/items", async (route) => { await held; await route.continue(); });
    await activate(useExact, touch);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "New household item", "Use returns focus to the name field");
    await page.getByLabel("New household item").fill(`Quick add pending ${digits}`);
    assert(await page.getByRole("button", { name: "Add household item" }).isDisabled(), "quick-add waits for pending list writes");
    releaseCheck();
    await page.locator(".shopping-save-status").waitFor({ state: "detached" });
    await page.unroute("**/api/shopping-lists/*/items");
    assert(await page.getByRole("button", { name: "Add household item" }).isEnabled(), "quick-add resumes after list writes settle");
    assert((await listEntries()).some((entry) => entry.groceryId === exact.id && entry.checked === 0), "Use existing puts the grocery on the selected list");
    await page.getByLabel("New household item").fill(digits);
    await useExact.waitFor();
    assert.equal(await useExact.getAttribute("aria-describedby").then((id) => page.locator(`[id="${id}"]`).textContent()), "No aisle · On this list");
    await activate(useExact, touch);
    await page.locator(".toast", { hasText: `${exact.name} is already on this list` }).waitFor();
    assert.equal((await household()).groceries.length, before, "Use existing never creates a grocery");
    await activate(page.getByRole("button", { name: `Remove ${exact.name} from this list`, exact: true }), touch);
    await page.locator(".shopping-save-status").waitFor({ state: "detached" });
    assert.equal((await listEntries()).some((entry) => entry.groceryId === exact.id), false, "Removal persists on the selected list");
    await api(`groceries/${encodeURIComponent(exact.id)}`, "DELETE");
    tempExtraIds.delete(exact.id);
    // List Builder shows every grocery, on the list or not, and toggles membership in place.
    await page.reload(); await settle(page);
    await activate(page.getByRole("button", { name: "List Builder", exact: true }), touch);
    assert.equal(await page.locator(".purchase-row").count(), original.groceries.length, "Builder must always show every grocery");
    const membership = page.locator(".purchase-row .membership-button").first();
    if (await membership.count()) {
      const was = await membership.getAttribute("aria-pressed");
      const name = await page.locator(".purchase-row .item-info strong").first().textContent();
      await activate(membership, touch);
      await page.locator(".shopping-save-status").waitFor({ state: "detached" });
      assert.equal(await page.locator(".purchase-row").count(), original.groceries.length, "Builder must always show every grocery");
      assert.equal(await membership.getAttribute("aria-pressed"), was === "true" ? "false" : "true", "Membership toggles in place");
      assert.equal((await listEntries()).some((entry) => original.groceries.find((grocery) => grocery.id === entry.groceryId)?.name === name), was !== "true", "Membership change persists on the selected list");
      await activate(membership, touch);
      await page.locator(".shopping-save-status").waitFor({ state: "detached" });
      assert.equal(await membership.getAttribute("aria-pressed"), was);
    }
    await activate(page.getByRole("button", { name: "Exit List Builder" }), touch);
    const unlist = await listEveryGrocery();
    await page.reload(); await settle(page);
    await page.locator(".purchase-row").first().waitFor();
    const grips = page.locator('[aria-label^="Drag "]');
    const details = page.locator('[aria-label^="Details for "]');
    if (await grips.count() && await details.count()) {
      assert.notEqual(await grips.first().getAttribute("aria-label"), await details.first().getAttribute("aria-label"));
      await activate(details.first(), touch);
      if (capture) await screenshot(page, `${label}-shopping-details`);
      const edit = page.getByRole("button", { name: "Edit product" }).first();
      if (await edit.count()) { await activate(edit, touch); await page.getByRole("dialog", { name: "Grocery item" }).waitFor(); await auditLayout(page, touch); await cancelDialog(page); }
    }
    await unlist();
    await page.reload(); await settle(page);
    await activate(page.getByLabel("Page options", { exact: true }), touch);
    await activate(menuItem(page, "Arrange route"), touch);
    assert(await page.locator(".route-editor").isVisible());
    // Arrange route shows only aisles; the list actions hide and Done in the sticky header returns.
    assert.equal(await page.locator(".shopping-controls, .route-aisle .purchase-row, .shopping-side").count(), 0, "route editor shows only aisles");
    await activate(page.getByRole("button", { name: "Done", exact: true }), touch);
    assert.equal(await page.locator(".route-editor").count(), 0, "Done must leave the route editor");
    await activate(page.getByRole("button", { name: "Shopping mode", exact: true }), touch);
    assert(await page.locator(".app-shell.shopping-mode").isVisible());
    assert.equal(await page.locator(".route-editor").count(), 0, "shopping mode must replace the editor with a checklist");
    if (capture) await screenshot(page, `${label}-shopping-mode`);
    await activate(page.getByRole("button", { name: "Exit shopping mode" }), touch);
    assert.equal(await page.locator(".route-editor").count(), 0, "exit must retain the usable checklist");
    await auditLayout(page, touch);
  });

  await check(label, page.context().browser()?.browserType().name() ?? "webkit", `${viewport.width}×${viewport.height}`, "catalog package size, product disclosure, and no single-item grips", async () => {
    const unlist = await listEveryGrocery();
    await page.goto(`${root}/${shoppingHash}`); await settle(page);
    await page.reload(); await settle(page);
    await page.locator(".purchase-row").first().waitFor();
    const counts = await page.locator(".purchase-group").evaluateAll((groups: Element[]) => groups.map(group => ({
      linked: group.getAttribute("aria-label") !== "Needs linking",
      rows: group.querySelectorAll(".purchase-row").length,
      grips: group.querySelectorAll(".route-drag").length,
    })));
    for (const group of counts) assert.equal(group.grips, group.linked && group.rows > 1 ? group.rows : 0);
    assert.equal(await page.locator(".purchase-review,.purchase-need").count(), 0);
    const product = page.locator(".purchase-row").first();
    const compactBox = await product.boundingBox();
    const compactViewport = page.viewportSize();
    assert(compactBox && compactViewport, "Compact product requires a visible box and configured viewport");
    const compactHeight = compactBox.height;
    if (compactViewport.width >= 393) assert(compactHeight <= 82, `collapsed warning row is too tall: ${compactHeight}px`);
    await activate(product.locator("summary"), touch);
    assert(await product.getByRole("button", { name: "Edit product" }).isVisible());
    await auditLayout(page, touch);
    if (capture) await screenshot(page, `${label}-product-expanded`);
    await activate(product.locator("summary"), touch);
    assert.equal((await product.boundingBox())?.height, compactHeight);
    if (capture) await screenshot(page, `${label}-list-compact`);
    await unlist();
  });

  await check(label, page.context().browser()?.browserType().name() ?? "webkit", `${viewport.width}×${viewport.height}`, "timer create, select-on-focus name replacement, persistence, edit draft cancellation, focus, and cleanup", async () => {
    await page.goto(`${root}/#/plan`); await settle(page);
    await activate(page.locator(".timer-toggle"), touch);
    const panel = page.getByLabel("Kitchen timers"); await panel.waitFor();
    const name = `UI smoke timer ${Date.now()}`;
    const nameInput = panel.locator('input[name="timerName"]');
    assert.notEqual(await nameInput.inputValue(), "", "timer name should be prefilled");
    // A first press selects the prefilled name so typing replaces it; a second press places the caret to extend it.
    await activate(nameInput, touch);
    await page.keyboard.type(name.slice(0, -4));
    await nameInput.evaluate((input: HTMLInputElement) => input.blur());
    await activate(nameInput, touch);
    const box = await nameInput.boundingBox();
    assert(box, "Timer name input must have a visible box");
    const end = { x: box.x + box.width - 8, y: box.y + box.height / 2 };
    touch ? await page.touchscreen.tap(end.x, end.y) : await page.mouse.click(end.x, end.y);
    await page.keyboard.type(name.slice(-4));
    assert.equal(await nameInput.inputValue(), name);
    await panel.locator('input[name="timerMinutes"]').fill("2");
    await activate(panel.getByRole("button", { name: /start timer/i }), touch);
    await page.reload(); await settle(page); await activate(page.locator(".timer-toggle"), touch);
    await page.getByLabel(name, { exact: true }).waitFor();
    await activate(panel.getByText("Add a timer", { exact: true }), touch);
    await panel.locator('input[name="timerName"]').fill("UNSAVED second timer");
    await activate(panel.getByRole("button", { name: "Collapse timers" }), touch);
    assert(await page.locator(".timer-toggle").evaluate((element: Element) => element === document.activeElement), "collapsing timer drawer should restore toggle focus");
    await activate(page.locator(".timer-toggle"), touch);
    await activate(panel.getByRole("button", { name: `Cancel ${name}` }), touch);
    assert.equal(await page.getByLabel(name, { exact: true }).count(), 0);
    await activate(panel.getByRole("button", { name: "Collapse timers" }), touch);
    await auditLayout(page, touch);
  });
  await check(label, page.context().browser()?.browserType().name() ?? "webkit", `${viewport.width}×${viewport.height}`, `pointer drag, persisted insertion, ${touch ? "rotation cancellation, " : ""}keyboard arrows, quantities and checks preserved`, async () => {
    const unlist = await listEveryGrocery();
    await page.goto(`${root}/${shoppingHash}`); await settle(page);
    await page.reload(); await settle(page);
    await page.locator(".purchase-group").first().waitFor();
    const before = await household();
    const groupIndex = await page.locator(".purchase-group").evaluateAll((groups: Element[]) => groups.findIndex(group => group.querySelectorAll(".route-drag:not(:disabled)").length >= 3));
    assert(groupIndex >= 0, "sample meals must contain three linked products in one aisle");
    const group = page.locator(".purchase-group").nth(groupIndex);
    const groupLabel = await group.getAttribute("aria-label");
    const names = () => group.locator(".item-info strong").allTextContents();
    const originalNames = await names();
    const quantities = await group.locator(".item-info").allTextContents();
    const grip = group.locator(".route-drag").first();
    await grip.evaluate((element: HTMLElement) => element.scrollIntoView({ block: "center" }));
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    const gripBox = await grip.boundingBox();
    assert(gripBox, "Product drag grip must have a visible box");
    assert(gripBox.width >= 44 && gripBox.height >= 44, "drag target must remain at least 44px");
    const start = { x: gripBox.x + gripBox.width / 2, y: gripBox.y + gripBox.height / 2 };
    const destination = await group.locator(".purchase-row").last().boundingBox();
    assert(destination, "Product drag destination must have a visible box");
    const hit = await page.evaluate(({ x, y }: { x: number; y: number }) => {
      const element = document.elementFromPoint(x, y);
      return { grip: !!element?.closest(".route-drag"), element: `${element?.tagName}.${element?.getAttribute("class")}`, scroll: scrollY };
    }, start);
    if (!hit.grip) await screenshot(page, `${label}-blocked-grip`);
    assert(hit.grip, `grip must not be covered: ${JSON.stringify({ hit, start })}`);
    changedOrder = true;
    // Playwright mouse input exercises pointer capture in WebKit mobile layouts; native touch dragging is covered separately in Chromium.
    await page.mouse.move(start.x, start.y); await page.mouse.down();
    await page.mouse.move(start.x, destination.y + destination.height / 2 + 5, { steps: 20 });
    await page.waitForTimeout(200);
    assert(await group.locator(".drop-target").count(), "drag must select an insertion target");
    await page.mouse.up();
    await page.locator(".shopping-save-status").waitFor({ state: "detached" });
    await page.waitForTimeout(300);
    assert.deepEqual(await names(), [...originalNames.slice(1), originalNames[0]]);
    assert.deepEqual((await group.locator(".item-info").allTextContents()).sort(), quantities.sort(), "reordering must not change ingredient/package quantities");
    const committed = await household();
    assert.deepEqual(committed.shoppingItems, before.shoppingItems);
    assert.deepEqual(committed.shoppingOrder.aisles, before.shoppingOrder.aisles);
    const ids = committed.shoppingOrder.items.map((key) => {
      const parsed: unknown = JSON.parse(key);
      assert(Array.isArray(parsed) && typeof parsed[1] === "string", "Saved item key must contain a grocery ID");
      return parsed[1];
    });
    const persistedNames = ids.flatMap((id) => {
      const product = committed.groceries.find((item) => item.id === id);
      return product && originalNames.includes(product.name) ? [product.name] : [];
    });
    assert.deepEqual(persistedNames, [...originalNames.slice(1), originalNames[0]], "Worker must persist insertion, not a swap");
    await page.reload(); await settle(page);
    await group.locator(".purchase-row").first().waitFor();
    assert.deepEqual(await names(), persistedNames, "reload must retain the route");
    if (touch) {
      const viewport = page.viewportSize();
      assert(viewport, "Rotation scenario requires a configured viewport");
      await grip.evaluate((element: HTMLElement) => element.scrollIntoView({ block: "center" }));
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      const box = await grip.boundingBox();
      assert(box, "Rotation drag grip must have a visible box");
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 12);
      await page.waitForTimeout(50);
      assert.equal(await page.locator(".is-dragging").count(), 1);
      await page.setViewportSize({ width: viewport.height, height: viewport.width });
      await page.waitForFunction(() => !document.querySelector(".is-dragging"));
      await page.mouse.up();
      assert.deepEqual((await household()).shoppingOrder, committed.shoppingOrder, "rotation must cancel without saving");
      await auditLayout(page, touch);
      await page.setViewportSize(viewport);
    }
    await api("shopping-order", "PUT", before.shoppingOrder);
    await page.reload(); await settle(page);
    await group.locator(".purchase-row").first().waitFor();
    assert.deepEqual(await names(), originalNames);
    assert.deepEqual((await household()).shoppingItems, before.shoppingItems);
    await unlist();
  });
  await check(label, page.context().browser()?.browserType().name() ?? "webkit", `${viewport.width}×${viewport.height}`, "whole-aisle dragging, rename, cancellation and reload persistence", async () => {
    await page.goto(`${root}/${shoppingHash}`);
    await page.reload(); await settle(page);
    await activate(page.getByLabel("Page options", { exact: true }), touch);
    await activate(menuItem(page, "Arrange route"), touch);
    const before = await household();
    const sections = page.locator(".route-aisle");
    await sections.first().waitFor();
    const names = () => sections.locator("h3").allTextContents();
    const initial = await names();
    assert(initial.length >= 3, "aisle smoke needs three aisles");
    const startAisleDrag = async (index: number) => {
      const grip = sections.nth(index).locator(".aisle-heading .route-drag:enabled");
      // The save can finish before the previous drop stops moving the grip under the pointer.
      await page.waitForFunction(() => document.querySelector(".route-editor")?.getAnimations({ subtree: true }).every(animation => animation.playState !== "running"));
      // A fully intersecting grip can still be covered by the phone's fixed navigation.
      await grip.evaluate((element: HTMLElement) => element.scrollIntoView({ block: "center", behavior: "instant" }));
      await grip.hover(); // Playwright verifies the grip receives pointer events at the action point.
      await page.mouse.down();
      await sections.nth(index).locator(":scope.is-dragging").waitFor();
      const box = await grip.boundingBox();
      assert(box, "Dragged aisle grip must have a visible box");
      const x = box.x + box.width / 2;
      await page.mouse.move(x, box.y + box.height / 2 - 12);
      return x;
    };
    const dragX = await startAisleDrag(2);
    await sections.first().evaluate((element: HTMLElement) => element.scrollIntoView({ block: "center" }));
    const target = await sections.first().boundingBox();
    assert(target, "Aisle drag destination must have a visible box");
    await page.mouse.move(dragX, target.y + target.height / 2 - 10, { steps: 15 });
    await sections.first().locator(":scope.drop-target").waitFor();
    if (capture) await screenshot(page, `${label}-aisle-dragging`);
    changedOrder = true;
    await page.mouse.up();
    await page.locator(".shopping-save-status").waitFor({ state: "detached" });
    assert.deepEqual(await names(), [initial[2], initial[0], initial[1], ...initial.slice(3)]);
    const moved = await household();
    assert.deepEqual(moved.shoppingOrder.items, before.shoppingOrder.items);
    assert.deepEqual(moved.groceries, before.groceries);
    assert.deepEqual(moved.shoppingItems, before.shoppingItems);
    const viewport = page.viewportSize();
    assert(viewport, "Resize scenario requires a configured viewport");
    await startAisleDrag(0);
    const panelWidth = () => page.locator(".shopping-panel").evaluate((panel: HTMLElement) => panel.offsetWidth);
    const widthBefore = await panelWidth();
    await page.setViewportSize({ ...viewport, width: viewport.width + 20 });
    // A drag cancels when the list's own box resizes; a capped column needs a narrower panel instead.
    if (await panelWidth() === widthBefore)
      await page.locator(".shopping-panel").evaluate((panel: HTMLElement) => { panel.style.maxWidth = `${panel.offsetWidth - 20}px`; });
    await page.waitForFunction(() => !document.querySelector(".route-aisle.is-dragging"));
    await page.mouse.up();
    await page.locator(".shopping-panel").evaluate((panel: HTMLElement) => { panel.style.maxWidth = ""; });
    await page.setViewportSize(viewport);
    await page.waitForFunction((width: number) => innerWidth === width, viewport.width);
    assert.deepEqual((await household()).shoppingOrder, moved.shoppingOrder, "resizing must cancel an aisle drag without saving");
    await page.waitForFunction(() => !document.getAnimations().some(animation => animation.playState === "running"));
    await page.evaluate(() => {
      const fetch = window.fetch;
      window.aisleFetch = fetch;
      window.fetch = (...args) => String(args[0]).endsWith("/api/shopping-order") && args[1]?.method === "PUT"
        ? new Promise((_, reject) => setTimeout(() => reject(new Error("Aisle smoke rejected save")), 80)) : fetch(...args);
    });
    try {
      await activate(sections.first().locator('.aisle-heading button[aria-label$="down"]'), touch);
      await page.locator(".shopping-save-status").waitFor({ state: "detached" });
      assert.deepEqual(await names(), [initial[2], initial[0], initial[1], ...initial.slice(3)]);
      assert.deepEqual((await household()).shoppingOrder, moved.shoppingOrder);
    } finally {
      await page.evaluate(() => { window.fetch = window.aisleFetch; });
    }
    await page.reload(); await settle(page);
    await page.locator(".route-aisle").first().waitFor();
    assert.deepEqual(await names(), [initial[2], initial[0], initial[1], ...initial.slice(3)]);
    if (page.context().browser()?.browserType().name() === "chromium") {
      const cdp = await page.context().newCDPSession(page);
      try {
        await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
        const touchGrip = sections.nth(1).locator(".aisle-heading .route-drag");
        await touchGrip.scrollIntoViewIfNeeded();
        const touchBox = await touchGrip.boundingBox();
        const touchTarget = await sections.nth(2).boundingBox();
        assert(touchBox && touchTarget, "Touch aisle drag requires visible grip and destination boxes");
        await page.evaluate(() => { window.aislePointer = ""; document.addEventListener("pointerdown", event => { window.aislePointer = event.pointerType; }, { once: true }); });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: touchBox.x + 22, y: touchBox.y + 22 }] });
        await page.waitForFunction(() => !!document.querySelector(".route-aisle.is-dragging"));
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: touchBox.x + 22, y: touchTarget.y + touchTarget.height / 2 + 10 }] });
        await page.waitForFunction(() => !!document.querySelector(".route-aisle.drop-target"));
        assert.equal(await page.evaluate(() => window.aislePointer), "touch");
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await page.locator(".shopping-save-status").waitFor({ state: "detached" });
        assert.deepEqual(withoutRevision((await household()).shoppingOrder), { ...withoutRevision(moved.shoppingOrder), aisles: [moved.shoppingOrder.aisles[0], moved.shoppingOrder.aisles[2], moved.shoppingOrder.aisles[1], ...moved.shoppingOrder.aisles.slice(3)] });
      } finally {
        await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
        await cdp.detach();
      }
      await api("shopping-order", "PUT", moved.shoppingOrder);
      await page.reload(); await settle(page);
      await page.locator(".route-aisle").first().waitFor();
    }
    const oldName = moved.shoppingOrder.aisles[0];
    const newName = `Smoke aisle ${Date.now()}`;
    await activate(sections.first().getByRole("button", { name: /^Rename / }), touch);
    await page.getByLabel("Aisle name", { exact: true }).fill("Canceled aisle");
    await page.keyboard.press("Escape");
    assert.equal(await page.getByLabel("Aisle name", { exact: true }).count(), 0);
    assert.deepEqual((await household()).groceries, before.groceries);
    await activate(sections.first().getByRole("button", { name: /^Rename / }), touch);
    await page.getByLabel("Aisle name", { exact: true }).fill(newName);
    await auditLayout(page, touch);
    if (capture) await screenshot(page, `${label}-aisle-renaming`);
    renamedAisles.set(newName, oldName);
    await activate(page.getByRole("button", { name: "Save", exact: true }), touch);
    await page.getByLabel("Aisle name", { exact: true }).waitFor({ state: "detached" });
    const renamed = await household();
    assert.deepEqual(renamed.groceries.map(withoutRevision), before.groceries.map(withoutRevision).map((item) => item.aisle === oldName ? { ...item, aisle: newName } : item));
    assert.deepEqual(withoutRevision(renamed.shoppingOrder), { ...withoutRevision(moved.shoppingOrder), aisles: [newName, ...moved.shoppingOrder.aisles.slice(1)] });
    assert.deepEqual(renamed.shoppingItems, before.shoppingItems);
    const unlist = await listEveryGrocery();
    await page.reload(); await settle(page);
    // Chromium's touch emulation above leaves this context reporting a touch pointer, so the reload can
    // load the touch layout, whose aisle-only route editor shows no list until Done.
    // The page title renders before the household loads, so wait for the editor or list before choosing.
    await page.locator(".route-editor, .purchase-group").first().waitFor();
    if (await page.evaluate(() => document.documentElement.dataset.device === "touch"))
      await activate(page.getByRole("button", { name: "Done", exact: true }), touch);
    else if (await page.locator(".route-editor").count()) {
      await activate(page.getByLabel("Page options", { exact: true }), touch);
      await activate(menuItem(page, "Done arranging"), touch);
    }
    assert.equal(await page.locator(".purchase-group h3").first().textContent(), `Aisle ${newName}`);
    await unlist();
    await api("shopping-aisles", "PUT", { from: newName, to: oldName });
    renamedAisles.delete(newName);
    await api("shopping-order", "PUT", before.shoppingOrder);
    await page.reload(); await settle(page);
    await activate(page.getByLabel("Page options", { exact: true }), touch);
    await activate(menuItem(page, "Arrange route"), touch);
    await auditLayout(page, touch);
    if (capture) await screenshot(page, `${label}-aisle-controls`);
    await activate(page.getByLabel("Page options", { exact: true }), touch);
    await activate(menuItem(page, "Done arranging"), touch);
  });
}

/** A Page options entry; Arrange route is a checkbox item. */
const menuItem = (page: Page, name: string) =>
  page.getByRole("menuitem", { name, exact: true }).or(page.getByRole("menuitemcheckbox", { name, exact: true }));

const consoleErrors: string[] = [];
async function makeContext(browser: Browser, viewport: { width: number; height: number }, touch: boolean, mobile: boolean) {
  const profile = mobile ? devices[viewport.width >= 768 && viewport.height >= 600 ? "iPad (gen 7)" : "iPhone 14"] : {};
  const context = await browser.newContext({ ...profile, viewport, deviceScaleFactor: 2, hasTouch: touch, isMobile: mobile });
  context.setDefaultTimeout(10_000);
  contexts.push(context);
  await context.addInitScript(() => {
    const w = window;
    const fetch = window.fetch;
    w.uiWrites = new Set();
    window.fetch = (...args) => {
      const write = args[1]?.method && args[1].method !== "GET";
      if (write && w.uiStopping) return Promise.reject(new Error("UI smoke cleanup canceled a new write"));
      const result = fetch(...args);
      if (write) {
        w.uiWrites.add(result);
        result.then(() => w.uiWrites.delete(result), () => w.uiWrites.delete(result));
      }
      return result;
    };
  });
  const page = await context.newPage();
  page.on("console", (message: ConsoleMessage) => { if (message.type() === "error") consoleErrors.push(message.text()); });
  page.on("pageerror", (error: Error) => consoleErrors.push(error.message));
  return { context, page };
}

async function closeContext(context: BrowserContext) {
  for (const page of context.pages()) {
    await page.evaluate(async () => {
      const w = window;
      w.uiStopping = true;
      await Promise.allSettled([...(w.uiWrites ?? [])]);
    }).catch((error: unknown) => failures.push(`Write-drain cleanup: ${error instanceof Error ? error.message : String(error)}`));
  }
  await context.close();
}

try {
  await api("shopping-lists", "PUT", { id: listId, date: "2026-11-01", label: "UI smoke", expectedRevision: null });
  const chrome = await chromium.launch({ headless: true });
  const wk = await webkit.launch({ headless: true });
  try {
    const desktopChrome = await makeContext(chrome, { width: 1440, height: 900 }, false, false);
    await commonNavigation(desktopChrome.page, false, "desktop-chromium", true);
    await shoppingAndTimers(desktopChrome.page, false, "desktop-chromium", true);
    await closeContext(desktopChrome.context);

    const desktopWk = await makeContext(wk, { width: 1440, height: 900 }, false, false);
    await commonNavigation(desktopWk.page, false, "desktop-webkit", false);
    await shoppingAndTimers(desktopWk.page, false, "desktop-webkit", false);
    await closeContext(desktopWk.context);

    const phone = await makeContext(wk, { width: 393, height: 852 }, true, true);
    await commonNavigation(phone.page, true, "webkit-phone-portrait", true);
    await shoppingAndTimers(phone.page, true, "webkit-phone-portrait", true);
    await phone.page.setViewportSize({ width: 852, height: 393 });
    await check("webkit-phone-landscape", "webkit", "852×393 DPR2", "same-context rotation with open page state and layout audit", async () => {
      await auditLayout(phone.page, true); await screenshot(phone.page, "webkit-phone-landscape");
    });
    await commonNavigation(phone.page, true, "webkit-phone-landscape", true);
    await shoppingAndTimers(phone.page, true, "webkit-phone-landscape", true);
    await closeContext(phone.context);

    const small = await makeContext(wk, { width: 320, height: 568 }, true, true);
    await commonNavigation(small.page, true, "webkit-phone-320", false);
    await shoppingAndTimers(small.page, true, "webkit-phone-320", false);
    await small.page.setViewportSize({ width: 568, height: 320 });
    await commonNavigation(small.page, true, "webkit-phone-320-landscape", false);
    await shoppingAndTimers(small.page, true, "webkit-phone-320-landscape", false);
    await closeContext(small.context);

    const tablet = await makeContext(wk, { width: 820, height: 1180 }, true, true);
    await commonNavigation(tablet.page, true, "webkit-ipad-portrait", true);
    await shoppingAndTimers(tablet.page, true, "webkit-ipad-portrait", true);
    await check("webkit-ipad-rotation", "webkit", "820×1180 → 1180×820 DPR2", "same-context rotation while details remain open", async () => {
      await tablet.page.goto(`${root}/#/recipes`); await settle(tablet.page);
      const first = tablet.page.locator(".recipe-row-main").first(); if (await first.count()) await first.tap();
      await auditLayout(tablet.page, true); await screenshot(tablet.page, "webkit-ipad-portrait-detail");
      await tablet.page.setViewportSize({ width: 1180, height: 820 });
      await auditLayout(tablet.page, true); await screenshot(tablet.page, "webkit-ipad-landscape-detail");
      if (await tablet.page.locator(".modal[data-open]").count()) await cancelDialog(tablet.page);
    });
    await tablet.page.setViewportSize({ width: 1180, height: 820 });
    await commonNavigation(tablet.page, true, "webkit-ipad-landscape", true);
    await shoppingAndTimers(tablet.page, true, "webkit-ipad-landscape", true);
    await closeContext(tablet.context);

    const modalCheck = "active countdown, quick controls, title and Close do not overlap";
    const textCheck = "no horizontal overflow; labeled tabs and active countdown remain contained";
    const textRoutes = ["plan", "recipes", "shopping", "groceries"];
    // The large-text checks share one context with a running timer, so set it up only when one is selected.
    if (selected(`webkit-active-modal-320: ${modalCheck}`) || textRoutes.some((route) => selected(`webkit-text200-${route}: ${textCheck}`))) {
      const enlarged = await makeContext(wk, { width: 320, height: 568 }, true, true);
      const zoom = enlarged.page;
      await zoom.goto(`${root}/#/recipes`); await settle(zoom);
      await activate(zoom.locator(".timer-toggle"), true);
      await zoom.locator('[name="timerName"]').fill("Large text timer");
      await zoom.locator('[name="timerMinutes"]').fill("2");
      await activate(zoom.getByRole("button", { name: "Start timer", exact: true }), true);
      await activate(zoom.getByRole("button", { name: "Collapse timers" }), true);
      await zoom.locator(".recipe-row-main").first().tap();
      await check("webkit-active-modal-320", "webkit", "320×568 DPR2", modalCheck, async () => {
        await zoom.locator(".recipe-detail").waitFor();
        await auditLayout(zoom, true);
        const heading = await zoom.locator(".modal-heading").boundingBox();
        const timer = await zoom.locator(".timer-header").boundingBox();
        const close = await zoom.getByRole("button", { name: "Close dialog" }).boundingBox();
        assert(heading && timer && close, "Timer and dialog header controls must have visible boxes");
        assert(timer.y >= close.y + close.height, "active timer must use its own header row");
        assert(timer.y + timer.height <= heading.y + heading.height, "timer must stay inside the dialog header");
        for (const button of await zoom.locator(".timer-header-actions button").all()) {
          const bounds = await button.boundingBox();
          assert(bounds, "Timer button must have a visible box");
          assert(bounds.width >= 44 && bounds.height >= 44);
        }
        await screenshot(zoom, "active-modal-320");
      });
      await cancelDialog(zoom);
      await zoom.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
      for (const route of textRoutes) {
        await check(`webkit-text200-${route}`, "webkit", "320×568 DPR2 200% text", textCheck, async () => {
          await zoom.locator(`nav a[href="#/${route}"]`).tap();
          await settle(zoom);
          assert.equal(await zoom.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
          for (const label of await zoom.locator(".nav-label").all()) {
            const bounds = await label.boundingBox();
            const parent = await label.locator("..").boundingBox();
            assert(bounds && parent, "Navigation label and target must have visible boxes");
            assert(bounds.x >= parent.x && bounds.x + bounds.width <= parent.x + parent.width + 1, "tab text must wrap within its target");
          }
          assert(await zoom.locator(".timer-toggle strong").evaluate((element: HTMLElement) => element.scrollWidth <= element.clientWidth), "countdown must not clip");
          await screenshot(zoom, `text200-${route}`);
        });
      }
      await closeContext(enlarged.context);
    }
  } finally {
    await Promise.allSettled(contexts.map(closeContext));
    await Promise.allSettled([chrome.close(), wk.close()]);
  }
} catch (error) {
  failures.push(error instanceof Error ? error.stack ?? error.message : String(error));
} finally {
  // Browser writes are drained and contexts closed before restoring the exact snapshot.
  try {
    for (const [from, to] of renamedAisles) {
      if ((await household()).groceries.some((item) => item.aisle === from))
        await api("shopping-aisles", "PUT", { from, to });
    }
    const current = await household();
    for (const grocery of current.groceries) if (tempExtraIds.has(grocery.id) || tempExtraNames.has(grocery.name)) await api(`groceries/${encodeURIComponent(grocery.id)}`, "DELETE");
    if (changedOrder && JSON.stringify(current.shoppingOrder) !== JSON.stringify(original.shoppingOrder)) await api("shopping-order", "PUT", original.shoppingOrder);
    // Removes the disposable list and restores rows of any pre-existing list a scenario touched.
    await restoreShoppingLists(root, original);
    const restored = await household();
    assert.equal(JSON.stringify(householdContent(restored)), originalText, "household domain content differs from exact starting snapshot after cleanup");
    record("cleanup", "worker", "n/a", "household exactly restored");
  } catch (error) {
    record("cleanup", "worker", "n/a", "household exactly restored", error);
  }
}

if (only && !results.some((entry) => entry.case !== "cleanup")) failures.push(`--only ${only} matched no checks`);
if (consoleErrors.length) failures.push(`Browser console/page errors:\n${[...new Set(consoleErrors)].join("\n")}`);
else record("all", "all", "all", "no page console errors");
const report = { generatedAt: new Date().toISOString(), baseURL, note: "WebKit browser profiles on Linux; not physical iOS/iPadOS or Safari.", results, consoleErrors, failures };
await writeFile(resolve(artifacts, "ui-usability-report.json"), `${JSON.stringify(report, null, 2)}\n`);
const matrix = results.map((entry) => `| ${entry.case} | ${entry.engine} | ${entry.viewport} | ${entry.check.replaceAll("|", "\\|")} | ${entry.status.toUpperCase()} |`).join("\n");
await writeFile(resolve(artifacts, "ui-usability-report.md"), `# Hearth UI usability smoke\n\nWebKit runs use Linux WebKit profiles and are **not** actual iOS/iPadOS or Safari device results. All touch profiles use real Playwright touch/mobile contexts at DPR2 and are checked for \`pointer: coarse\`.\n\n| Case | Engine | Viewport | Check | Result |\n|---|---|---|---|---|\n${matrix}\n\n## Failures\n${failures.length ? failures.map((failure) => `- ${failure.replaceAll("\n", " ")}`).join("\n") : "None."}\n`);
if (failures.length) throw new AggregateError(failures.map((failure) => new Error(failure)), `${failures.length} UI smoke failure(s); see ${artifacts}/ui-usability-report.md`);
console.log(`PASS ${results.length} UI usability checks; reports and ${shot} review screenshots in ${artifacts}`);
