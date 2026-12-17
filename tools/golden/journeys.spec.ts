import assert from "node:assert/strict";
import { test } from "./browser.ts";
import { today, write } from "./household.ts";

const { expect } = test;

test("empty", async ({ app, page }) => {
  const { open, shot, nav, save, state } = app;
  await open("plan");
  await expect(app.button("Retry")).toBeVisible();
  await shot("disconnected");
  await app.press("Retry");
  await expect(page.getByText("Welcome to your everyday table.")).toBeVisible();
  await shot("welcome");
  for (const tab of ["shopping", "groceries", "recipes"]) {
    await nav(tab);
    await shot(tab);
  }
  await save("Try a sample week");
  expect((await state()).meals).toHaveLength(5);
});

test("dinner", async ({ app, page }, info) => {
  const { open, shot, dialog, press, save, state } = app;
  const pasta = page.getByRole("button", {
    name: /Dinner.*Roasted tomato pasta|Roasted tomato pasta.*Dinner/,
  });
  await open("plan");
  await expect(pasta).toContainText("6 servings");
  await shot("plan");
  if (info.project.name === "desktop") {
    await press(page.getByText("Jump to date"));
    await shot("calendar");
    await page.keyboard.press("Escape");
  }
  await press(pasta);
  await expect(dialog).toContainText("600 g");
  await expect(dialog).toContainText("900 g");
  await expect(dialog).toContainText("Cook pasta in salted water");
  await shot("meal");
  await press("Edit meal note");
  const note = "Roast tomatoes early.\nSave two portions for lunch.";
  await dialog.getByLabel("Meal note", { exact: true }).fill(note);
  await save("Save note");
  await expect(dialog).toContainText(note);
  await page.reload();
  await expect(dialog).toContainText(note);
  await press(page.getByRole("button", { name: /Set a timer/ }));
  await page.getByLabel("Timer name").fill("Penne");
  await page.getByLabel("Minutes", { exact: true }).fill("12");
  await press("Start timer");
  await expect(page.getByLabel("Time remaining")).toContainText("12:00");
  await shot("timer");
  await press("Collapse timers");
  await press("Close dialog");
  await press(page.getByRole("button", { name: /Dinner.*white bean salad|white bean salad.*Dinner/ }));
  await expect(dialog).toContainText("500 g");
  await expect(dialog).toContainText("Dressing");
  await expect(dialog).toContainText("Penne");
  await shot("second-dish");
  await press("Edit meal");
  await dialog.getByLabel("Meal name", { exact: true }).fill("Herby salad for tonight");
  await shot("meal-editor");
  await save("Save meal");
  const saved = await state();
  expect(saved.meals.find((m) => m.id === "side-dish")?.recipe?.title).toBe("Herby salad for tonight");
  expect(saved.recipes.find((r) => r.id === "side")?.title).toMatch(/^Tomato/);
  expect(saved.meals.find((m) => m.id === "sample-2")?.note).toBe(note);
});

test("planning", async ({ app, page }) => {
  const { open, nav, shot, dialog, press, save, state } = app;
  await open("recipes");
  const search = page.getByLabel("Search recipes");
  await expect(search).toBeVisible();
  await shot("recipes");
  await search.fill("marzipan");
  await expect(page.getByText("No recipes found")).toBeVisible();
  await shot("no-results");
  await search.fill("garlic");
  await page.getByLabel("Filter by collection").selectOption("weeknight");
  await page.getByLabel("Sort recipes").selectOption("za");
  await expect(page.getByRole("article")).toHaveCount(2);
  await shot("filtered");
  await press(page.getByRole("heading", { name: "Honey garlic salmon" }));
  await dialog.getByLabel("Preview recipe scale").selectOption("0.5");
  await expect(dialog).toContainText("300 g");
  await shot("recipe");
  await press(dialog.getByRole("link", { name: "Steps" }));
  await shot("steps");
  await press("Add to meal plan");
  await dialog.getByLabel("Date", { exact: true }).fill("2026-09-30");
  await dialog.getByRole("combobox", { name: "Meal", exact: true }).selectOption("Lunch");
  await dialog.getByLabel("Recipe scale").selectOption("1.5");
  const note = dialog.getByLabel(/note for this meal/i);
  await note.fill("Pack the glaze separately");
  await shot("schedule");
  await press(dialog.getByRole("button", { name: /View recipe/ }));
  await expect(dialog).toContainText("900 g");
  await press("Back to meal");
  await expect(note).toHaveValue("Pack the glaze separately");
  await save("Save");
  await expect(dialog).toHaveCount(0);
  await nav("plan");
  await press(page.getByText("Pack the glaze separately"));
  await expect(dialog).toContainText("900 g");
  expect((await state()).meals.find((m) => m.note === "Pack the glaze separately")).toMatchObject({
    date: "2026-09-30",
    slot: "Lunch",
    scale: 1.5,
    recipeId: "salmon",
  });
  await press("Close dialog");
  await page.reload();
  await press(page.getByText("Leftovers with Sam", { exact: true }));
  await expect(dialog.getByLabel("What’s the plan?")).toHaveValue("Leftovers with Sam");
  await shot("note-only");
  await save("Remove meal");
  expect((await state()).meals.some((m) => m.id === "lunch")).toBe(false);
});

test("import", async ({ app, page }) => {
  const { open, shot, dialog, press, save, state, nav } = app;
  await open("recipes?view=import");
  const url = dialog.getByLabel("Recipe URL");
  await url.fill("https://example.com/unavailable");
  await shot("import");
  await press("Import and review");
  await expect(dialog.getByRole("alert")).toBeVisible();
  await shot("unavailable");
  await press("Close dialog");
  await press("Add a recipe");
  await shot("new-recipe");
  const source = dialog.getByLabel(/^Paste a recipe link/);
  await source.fill("https://www.ambitiouskitchen.com/sheet-pan-sesame-chicken/");
  await source.press("Enter");
  const title = "Sheet Pan Sesame Chicken and Vegetables";
  await expect(dialog.getByLabel("Recipe name", { exact: true })).toHaveValue(title);
  await expect(dialog.getByLabel("Step 1", { exact: true })).toHaveValue(/Preheat/);
  await shot("review");
  await save("Save recipe");
  await expect(dialog).toHaveCount(0);
  await page.getByLabel("Search recipes").fill("sesame");
  await press("Add to plan");
  await dialog.getByLabel("Date", { exact: true }).fill("2026-09-30");
  await save("Save");
  await expect(dialog).toHaveCount(0);
  await nav("plan");
  await press(page.getByRole("heading", { name: title }));
  await expect(dialog).toBeVisible();
  await page.reload();
  await expect(dialog).toContainText("Preheat the oven");
  await shot("imported-dinner");
  const data = await state();
  const recipe = data.recipes.find((r) => r.title === title);
  assert(recipe && recipe.ingredients.length > 10);
  expect(data.meals.find((m) => m.recipeId === recipe.id)?.recipe?.ingredients).toEqual(recipe.ingredients);
});

test("shopping", async ({ app, page }) => {
  const { dialog, open, shot, press, save, state, menu } = app;
  await open("shopping");
  const switcher = page.getByLabel(/^Shopping list: /);
  await expect(switcher).toBeVisible();
  await shot("past-list");
  await press(switcher);
  await shot("switcher");
  await press("All lists…");
  await dialog.getByLabel("Label (optional)").fill("Market");
  await shot("dated-lists");
  await save("Create list");
  await expect(switcher).toContainText("Market");
  await page.reload();
  await press("Add from meals");
  await press(dialog.getByRole("checkbox", { name: /white bean salad/ }));
  await press(dialog.getByRole("checkbox", { name: /Roasted tomato pasta/ }));
  await expect(dialog).toContainText("unlinked ingredients will be skipped");
  await shot("selection");
  await press("Review items");
  const packages = (product: string) => dialog.getByLabel(`Packages to buy for ${product}`);
  // 1.5 × 600 g plus 2 × 250 g needs three 500 g packages; one is already in the pantry.
  await expect(packages("Cherry tomatoes")).toHaveValue("3");
  await expect(packages("Penne pasta")).toHaveValue("2");
  await shot("review");
  await packages("Cherry tomatoes").fill("2");
  await packages("Extra virgin olive oil").fill("0");
  await save("Add 2 items");
  await expect(dialog).toHaveCount(0);
  await page.getByLabel("New household item").fill("Dish soap");
  await press("Add household item");
  await expect(dialog.getByLabel("Store product name")).toHaveValue("Dish soap");
  await save("Save grocery item");
  await expect(dialog).toHaveCount(0);
  await page.reload();
  await expect(switcher).toContainText("Market");
  await shot("prepared");
  await press(page.getByLabel("Details for Cherry tomatoes"));
  await shot("sources");
  await press("List Builder");
  await expect(app.button("Exit List Builder")).toBeVisible();
  await shot("builder");
  await save("Add Baby spinach to this list");
  await save("Remove Baby spinach from this list");
  await press("Exit List Builder");
  await page.reload();
  await menu("Arrange route");
  await shot("arrange");
  await save(page.getByRole("button", { name: /^Move Aisle .* down/ }).first());
  await menu("Done arranging");
  await page.reload();
  await press("Shopping mode");
  const picked = (product: string) => page.getByRole("checkbox", { name: `Picked up ${product}` });
  await save(picked("Cherry tomatoes"));
  await expect(picked("Cherry tomatoes")).toBeChecked();
  await shot("checked");
  await save("Undo");
  await expect(picked("Cherry tomatoes")).not.toBeChecked();
  await save(picked("Cherry tomatoes"));
  await save(picked("Dish soap"));
  await page.reload();
  await expect(picked("Dish soap")).toBeChecked();
  await expect(picked("Cherry tomatoes")).toBeChecked();
  await expect(picked("Penne pasta")).not.toBeChecked();
  await shot("resumed");
  await press("Exit shopping mode");
  await app.nav("plan");
  await press("Actions for meal Roasted tomato pasta");
  await shot("meal-actions");
  await press("Edit meal");
  await dialog.getByLabel("Ingredient 2 quantity").fill("200");
  await save("Save meal");
  await expect(dialog).toHaveCount(0);
  await app.nav("shopping");
  await expect(switcher).toContainText("Market");
  const data = await state();
  expect(data.meals.find((m) => m.id === "sample-2")?.recipe?.ingredients[1].quantity).toBe(200);
  expect(data.shoppingOrder.aisles.slice(0, 2)).toEqual(["5", "4"]);
  const list = data.shoppingLists.find((l) => l.label === "Market");
  assert(list && list.date === today);
  const items = data.shoppingItems.filter((i) => i.listId === list.id);
  expect(items).toHaveLength(3);
  const tomatoes = items.find((i) => i.groceryId === "sample-tomatoes");
  expect(tomatoes).toMatchObject({ checked: 1, packages: 2 });
  expect(tomatoes?.sources.map((s) => s.mealId).sort()).toEqual(["sample-2", "side-dish"]);
  expect(
    data.shoppingItems
      .filter((i) => i.listId === "sample-list")
      .map((i) => i.checked)
      .sort(),
  ).toEqual([0, 1]);
});

test("catalog", async ({ app, page }) => {
  const { open, dialog, press, menu, shot, save, nav, state, origin } = app;
  await open("groceries");
  const search = page.getByLabel("Search grocery items");
  await expect(search).toBeVisible();
  await shot("groceries");
  await press(page.getByText("Recipe coverage"));
  await app.button("Match ingredients").scrollIntoViewIfNeeded();
  await shot("coverage");
  await search.fill("saffron");
  await expect(page.getByText("No grocery items match your search.")).toBeVisible();
  await shot("no-results");
  await search.fill("");
  await press("Add grocery item");
  const name = dialog.getByLabel("Store product name");
  // Filling fields alone leaves both pickers open. Their collapse can move the next tap target.
  await press(name);
  await expect(dialog.getByRole("combobox", { name: "Aisle (optional)" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await name.fill("Brown basmati");
  const quantity = dialog.getByLabel("Package quantity", { exact: true });
  await quantity.fill("750");
  await quantity.press("Enter");
  await dialog.getByLabel("Package unit").selectOption("g");
  await press("Add Alternative");
  await dialog.getByLabel("Alternative 1", { exact: true }).fill("wholegrain rice");
  await shot("package");
  await save("Save grocery item");
  await expect(dialog).toHaveCount(0);
  await page.reload();
  await search.fill("wholegrain rice");
  await press("Edit grocery item Brown basmati");
  await name.fill("My local draft");
  const product = (await state()).groceries.find((g) => g.name === "Brown basmati");
  assert(product && product.quantity === 750);
  await write(origin, "groceries", "PUT", {
    ...product,
    expectedRevision: product.revision,
    name: "Saved elsewhere",
  });
  await press("Save grocery item");
  await expect(app.button("Load latest")).toBeVisible();
  await expect(name).toHaveValue("My local draft");
  await shot("conflict");
  await press("Load latest");
  await press("Replace draft");
  await expect(name).toHaveValue("Saved elsewhere");
  await press("Close dialog");
  await nav("recipes");
  await menu("Manage collections");
  await shot("collections");
  await press("Add collection");
  await dialog.getByLabel("Collection name").fill("Batch cooking");
  await shot("collection");
  await save("Save collection");
  await expect(dialog).toContainText("Batch cooking");
  await press("Close dialog");
  await expect(dialog).toHaveCount(0);
  await page.reload();
  await press(page.getByRole("heading", { name: "Honey garlic salmon" }));
  await press("Edit recipe");
  await dialog.getByRole("combobox", { name: "Collection" }).selectOption("Batch cooking");
  await shot("recipe-editor");
  await save("Save recipe");
  const data = await state();
  expect(data.recipes.find((r) => r.id === "salmon")?.category).toBe("Batch cooking");
  expect(data.meals.find((m) => m.recipeId === "salmon")?.recipe?.category).toBe("Weeknight favorites");
});

test("messages", async ({ app, page }) => {
  const { open, press, shot } = app;
  await open("messages");
  const conversation = page.getByRole("button", { name: /Can we make the pasta ahead/ });
  await expect(conversation).toBeVisible();
  await shot("conversations");
  await press("New message");
  const composer = page.getByLabel("Message to Marcus");
  await composer.fill("Plan a vegetarian lunch");
  await shot("compose");
  if (await app.button("Conversations").isVisible()) await press("Conversations");
  await press(conversation);
  await expect(page.getByText(/Should I add a prep note/)).toBeVisible();
  await expect(composer).toHaveValue("");
  await composer.fill("Yes, please.");
  await shot("thread");
  const refreshed = page.waitForResponse(/\/tickets\/[a-f0-9-]+$/);
  await press("Send");
  await refreshed;
  await expect(page.getByText("Yes, please.", { exact: true })).toBeVisible();
  await expect(composer).toHaveValue("");
});

test("support", async ({ app, page }) => {
  const { open, press, shot, menu, dialog } = app;
  await open("recipes");
  await expect(page.getByLabel("Search recipes")).toBeVisible();
  await press(page.getByLabel("Page options"));
  await shot("menu");
  await press(app.item("Use Hearth in ChatGPT"));
  await expect(dialog.getByRole("link", { name: "Download ChatGPT ZIP" })).toBeVisible();
  await shot("chatgpt");
  await press("Close dialog");
  await menu("File a ticket");
  const draft = dialog.getByLabel("Your request");
  await draft.fill("Show the prep time on recipe cards.");
  await shot("feedback");
  await press("Send ticket");
  await expect(app.button("Retry ticket")).toBeVisible();
  await expect(draft).toHaveValue("Show the prep time on recipe cards.");
  await shot("delivery-error");
});
