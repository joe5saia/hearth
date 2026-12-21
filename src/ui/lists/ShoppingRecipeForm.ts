import { Schema } from "effect";
import { Component, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import {
  addDays,
  decideShoppingAddition,
  displayAmount,
  GroceryId,
  PackageCountSchema,
  projectShoppingSources,
  samePurchase,
  type ShoppingAddition,
  ShoppingAdditionsSchema,
  ShoppingListSchema,
  ShoppingPurchaseSchema,
  shoppingSourceLimit,
  weekStart,
} from "../../domain";
import { ingredientResolver, ingredientTotals } from "../../ingredient-totals";
import { Action, type Builder, State } from "../State";
import { listName, textRuns } from "./format";

const Choice = Schema.Struct({ value: Schema.String, purchase: Schema.NullOr(ShoppingPurchaseSchema) });

const Message = UiSchema.TaggedEnum({
  ChangedRecipe: { key: Schema.String, checked: Schema.Boolean },
  ChangedItem: { id: GroceryId, checked: Schema.Boolean },
  RefreshedPurchases: {},
  ChangedPackages: { id: GroceryId, choice: Choice },
  UnselectedRecipes: {},
  UnselectedItems: { ids: Schema.Array(GroceryId) },
  ChangedStep: { reviewing: Schema.Boolean },
  Submitted: { action: Action },
  Canceled: {},
});

const StepHeading = Html.ref("ShoppingRecipeStep", "h3");

const focusHeading = HtmlCommand.focus(StepHeading, () => Component.noop);

const weekDate = new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric" });

const weekEndDate = new Intl.DateTimeFormat("en-US", {
  weekday: "long",
  month: "long",
  day: "numeric",
  year: "numeric",
});

function membership<A>(values: ReadonlySet<A>, value: A, included: boolean) {
  const next = new Set(values);

  if (included) next.add(value);
  else next.delete(value);

  return next;
}

function purchases({ data, list }: { data: State["data"]; list: typeof ShoppingListSchema.Type }) {
  return new Map(
    data.shoppingItems.filter((item) => item.listId === list.id).map((item) => [item.groceryId, item]),
  );
}

// Lapsing an approval leaves the count editable, but seeing the old purchase again cannot revive it.
function reconcile(
  choices: ReadonlyMap<GroceryId, typeof Choice.Type>,
  entries?: ReturnType<typeof purchases>,
) {
  const next = new Map(choices);

  for (const [id, { purchase, value }] of choices) {
    const entry = entries?.get(id);

    if (purchase && (!entry || !samePurchase(purchase, entry))) next.set(id, { value, purchase: null });
  }

  return next;
}

// Build the exact batch the button will send. Matching purchases can gain sources, never a new count.
function projectPurchases(
  linked: ReturnType<typeof ingredientTotals>,
  entries: ReturnType<typeof purchases>,
  choices: ReadonlyMap<GroceryId, typeof Choice.Type>,
  excluded: ReadonlySet<GroceryId>,
) {
  const current = reconcile(choices, entries);
  const approval = (id: GroceryId) => current.get(id)?.purchase ?? undefined;

  const countFor = (row: (typeof linked)[number]) =>
    current.get(row.item.id)?.value ??
    (row.packages === null ? (entries.get(row.item.id)?.packages.toString() ?? "") : String(row.packages));

  const missing: typeof linked = [];
  const conflicts: typeof linked = [];
  const same: typeof linked = [];

  for (const row of linked) {
    const decision = decideShoppingAddition(
      { groceryId: row.item.id, packages: row.packages ?? undefined },
      entries.get(row.item.id),
    );

    if (decision.kind === "insert") missing.push(row);
    else if (decision.kind === "conflict" || approval(row.item.id)) conflicts.push(row);
    else same.push(row);
  }

  const toAdd = [
    ...missing.filter(
      (row) => !excluded.has(row.item.id) && !(countFor(row).trim() && Number(countFor(row)) === 0),
    ),
    ...conflicts.filter((row) => approval(row.item.id)),
  ];

  const invalidCounts = new Set<GroceryId>();
  const limited: string[] = [];

  const sourcesFor = ({ item, sources }: (typeof linked)[number]) => {
    const projection = projectShoppingSources(entries.get(item.id)?.sources ?? [], sources);

    if (projection.limited) limited.push(item.name);

    return projection.incoming;
  };

  const batch: ShoppingAddition[] = [
    ...toAdd.map((row) => {
      const groceryId = row.item.id;
      const packages = Number(countFor(row));
      const expectedPurchase = approval(groceryId);

      if (!Schema.is(PackageCountSchema)(packages)) invalidCounts.add(groceryId);

      return {
        groceryId,
        packages,
        sources: sourcesFor(row),
        checked: 0 as const,
        replace: !!expectedPurchase,
        expectedPurchase,
      };
    }),
    ...same.map((row) => ({ groceryId: row.item.id, sources: sourcesFor(row), attachOnly: true as const })),
  ];

  const additions = Schema.is(ShoppingAdditionsSchema)(batch) ? batch : undefined;

  return { missing, conflicts, same, toAdd, countFor, approval, invalidCounts, limited, additions };
}

const Form = Html.component({
  name: "ShoppingRecipeForm",
  props: Schema.Struct({
    list: ShoppingListSchema,
    data: State.fields.data,
    busy: Schema.Boolean,
    error: Schema.String,
  }),
  message: Message,
  events: Action,
  restore: false,
  model: Schema.Struct({
    selected: Schema.ReadonlySet(Schema.String),
    reviewing: Schema.Boolean,
    excluded: Schema.ReadonlySet(GroceryId),
    choices: Schema.ReadonlyMap(GroceryId, Choice),
  }),
}).make({
  init: ($) =>
    $.set({
      selected: new Set<string>(),
      reviewing: false,
      excluded: new Set(purchases($.props).keys()),
      choices: new Map<GroceryId, typeof Choice.Type>(),
    }).run(focusHeading),
  onPropsChange: (next, previous) =>
    !next.busy && (previous.busy || next.data.shoppingItems !== previous.data.shoppingItems)
      ? Message.RefreshedPurchases()
      : undefined,
  update: {
    ChangedRecipe: ($, { key, checked }) =>
      $.evolve({ selected: (current) => membership(current, key, checked) }),
    ChangedItem: ($, { id, checked }) =>
      $.evolve({ excluded: (current) => membership(current, id, !checked) }),
    RefreshedPurchases: ($) => {
      const entries = purchases($.props);

      // Existing purchases never confer permission to buy a missing item. Ignore our own optimistic rows.
      return $.evolve({
        choices: reconcile($.model.choices, entries),
        excluded: (current) => new Set([...current, ...entries.keys()]),
      });
    },
    ChangedPackages: ($, { id, choice }) =>
      $.evolve({ choices: (current) => new Map(current).set(id, choice) }),
    UnselectedRecipes: ($) => $.evolve({ selected: new Set<string>(), choices: reconcile($.model.choices) }),
    UnselectedItems: ($, { ids }) =>
      $.evolve({ excluded: (current) => new Set([...current, ...ids]), choices: reconcile($.model.choices) }),
    ChangedStep: ($, { reviewing }) => $.evolve({ reviewing }).run(focusHeading),
    Submitted: ($, { action }) => $.emit(action),
    Canceled: ($) => $.emit(Action.Closed()),
  },
  view: (h, { selected, reviewing, excluded, choices }) => {
    const {
      data: { recipes, meals, groceries },
      list,
      busy,
      error,
    } = h.props;

    const plannedIds = new Set(meals.filter((meal) => meal.recipe).map((meal) => meal.recipeId));
    const resolve = ingredientResolver(groceries);

    const options = [
      ...meals.flatMap((meal) =>
        meal.recipe
          ? [{ key: JSON.stringify(["meal", meal.id]), meal, recipe: meal.recipe, date: meal.date }]
          : [],
      ),
      ...recipes
        .filter((recipe) => !plannedIds.has(recipe.id))
        .map((recipe) => ({
          key: JSON.stringify(["recipe", recipe.id]),
          meal: undefined,
          recipe,
          date: "",
        })),
    ]
      .filter(({ key }) => !reviewing || selected.has(key))
      .sort((a, b) => b.date.localeCompare(a.date))
      .map((option) => ({ ...option, ...resolve(option.recipe, option.meal) }));

    const weeks = new Map<string, typeof options>();

    for (const option of options) {
      const start = option.date ? weekStart(option.date) : "";
      const group = weeks.get(start);

      if (group) group.push(option);
      else weeks.set(start, [option]);
    }

    const chosen = options.filter((option) => selected.has(option.key));
    const linked = ingredientTotals(chosen);

    const entries = purchases(h.props);

    const { missing, conflicts, same, toAdd, countFor, approval, invalidCounts, limited, additions } =
      projectPurchases(linked, entries, choices, excluded);

    const needsLinking = chosen.filter((option) => option.unlinked > 0);
    const unlinked = needsLinking.reduce((sum, option) => sum + option.unlinked, 0);

    const linkingHelp = needsLinking.some(({ meal }) => meal)
      ? needsLinking.some(({ meal }) => !meal)
        ? "Use Edit meal for planned meals and Edit recipe for unplanned recipes to link these ingredients."
        : "Open Edit meal to link these ingredients."
      : "Open Edit recipe to link these ingredients.";

    const blockedReason = busy
      ? "Adding items. Please wait."
      : !h.props.data.shoppingLists.some((item) => item.id === list.id)
        ? "This shopping list no longer exists. Cancel and choose another list."
        : reviewing
          ? !toAdd.length
            ? "Select at least one item with a quantity greater than zero to add."
            : invalidCounts.size
              ? "Enter a whole-number quantity from 1 to 1,000,000 for each highlighted item, or unselect it. Use 0 to skip an item."
              : !additions
                ? "Review up to 500 groceries at a time. Go back and select fewer recipes."
                : ""
          : !selected.size
            ? "Select at least one recipe to review its items."
            : !linked.length
              ? `No linked grocery items. ${linkingHelp}`
              : "";

    const submit = () => {
      if (blockedReason) return;

      if (!reviewing) return Message.ChangedStep({ reviewing: true });

      if (additions) return Message.Submitted({ action: Action.AddedFromMeals({ list, additions }) });
    };

    const reviewItem = (row: (typeof linked)[number]) => {
      const { item } = row;
      const entry = entries.get(item.id);
      const checked = entry ? !!approval(item.id) : !excluded.has(item.id);

      return h.div
        .key(item.id)
        .class("shopping-review-item", !!entry && "conflict", invalidCounts.has(item.id) && "needs-quantity")
        .children(
          h.label.class("shopping-recipe-option").children(
            h.input
              .attr("type", "checkbox")
              .checked(checked)
              .disabled(busy)
              .on("input", ({ checked }) =>
                entry
                  ? Message.ChangedPackages({
                      id: item.id,
                      choice: {
                        value: countFor(row),
                        purchase: checked
                          ? {
                              listId: entry.listId,
                              groceryId: entry.groceryId,
                              packages: entry.packages,
                              checked: entry.checked,
                            }
                          : null,
                      },
                    })
                  : Message.ChangedItem({ id: item.id, checked }),
              ),
            h.span(
              h.strong(item.name),
              entry &&
                h.span
                  .class("shopping-review-conflict small")
                  .children(
                    entry.checked
                      ? "Already picked up on this list. Tick to put it back on as still needed."
                      : `On this list as ${entry.packages}. Tick to change the count.`,
                  ),
              textRuns(h.span.class("small"), "Recipes need ", row.amounts.map(displayAmount).join(" + ")),
              textRuns(h.span.class("muted small"), displayAmount(item), " per package"),
            ),
          ),
          h.label.class("shopping-package-count").children(
            "Packages to buy",
            h.input
              .attrs({
                type: "number",
                inputmode: "numeric",
                min: "0",
                max: "1000000",
                step: "1",
                required: "",
                "aria-label": `Packages to buy for ${item.name}`,
              })
              .value(countFor(row))
              .disabled(busy || !checked)
              .on("input", ({ value }) =>
                Message.ChangedPackages({
                  id: item.id,
                  choice: { value, purchase: approval(item.id) ?? null },
                }),
              ),
          ),
        );
    };

    const itemCount = `${toAdd.length} ${toAdd.length === 1 ? "item" : "items"}`;

    return h.form
      .class("modal-form shopping-recipe-form")
      .on("submit", submit)
      .children(
        h.div.class("shopping-recipe-fields").children(
          h.h3
            .ref(StepHeading)
            .attr("tabindex", "-1")
            .children(reviewing ? "Review items" : "Choose recipes"),
          h.div.class("shopping-recipe-selection").children(
            h.button
              .attr("type", "button")
              .class("secondary")
              .disabled(busy)
              .on(
                "click",
                reviewing
                  ? Message.UnselectedItems({ ids: missing.map((row) => row.item.id) })
                  : Message.UnselectedRecipes(),
              )
              .children("Unselect all"),
          ),
          reviewing
            ? [
                textRuns(h.p.class("muted small shopping-target"), "Adding to ", listName(list)),
                conflicts.length > 0 &&
                  h.div
                    .class("shopping-recipe-options")
                    .attrs({ role: "group", "aria-label": "Already on this list" })
                    .children(
                      textRuns(
                        h.h4.class("shopping-review-heading"),
                        "Needs your decision · ",
                        conflicts.length,
                      ),
                      conflicts.map(reviewItem),
                    ),
                h.div
                  .class("shopping-recipe-options")
                  .attrs({ role: "group", "aria-label": "Items to add" })
                  .children(
                    missing.length > 0 &&
                      conflicts.length > 0 &&
                      textRuns(h.h4.class("shopping-review-heading"), "New for this list · ", missing.length),
                    missing.map(reviewItem),
                    !missing.length &&
                      h.p.class("muted").children("Everything from these meals is already on this list."),
                  ),
              ]
            : h.div
                .class("shopping-recipe-options")
                .attrs({ role: "group", "aria-label": "Recipes to shop for" })
                .children(
                  [...weeks].map(([start, weekRecipes]) =>
                    h.section
                      .key(start)
                      .class("shopping-recipe-week")
                      .attr("aria-labelledby", `recipe-week-${start}`)
                      .children(
                        h.h4
                          .class("shopping-recipe-week-heading")
                          .attr("id", `recipe-week-${start}`)
                          .children(
                            h.span(
                              start
                                ? [
                                    h.span(weekDate.format(new Date(`${start}T12:00:00`))),
                                    textRuns(
                                      h.span,
                                      "– ",
                                      weekEndDate.format(new Date(`${addDays(start, 6)}T12:00:00`)),
                                    ),
                                  ]
                                : "Not yet planned",
                            ),
                          ),
                        weekRecipes.map(({ key, recipe, meal, linked }) =>
                          h.label
                            .key(key)
                            .class("shopping-recipe-option")
                            .children(
                              h.input
                                .attr("type", "checkbox")
                                .checked(selected.has(key))
                                .disabled(busy)
                                .on("input", ({ checked }) => Message.ChangedRecipe({ key, checked })),
                              h.span(
                                h.strong(recipe.title),
                                meal &&
                                  textRuns(
                                    h.span.class("muted small"),
                                    meal.date,
                                    " · ",
                                    meal.slot,
                                    " · ",
                                    meal.scale,
                                    "×",
                                  ),
                                textRuns(
                                  h.span.class("muted small"),
                                  linked.length,
                                  " of ",
                                  recipe.ingredients.length,
                                  " ",
                                  "ingredients linked",
                                ),
                              ),
                            ),
                        ),
                      ),
                  ),
                  !options.length && h.p.class("muted").children("No recipes yet."),
                ),
          h.div
            .class("shopping-recipe-preview")
            .attr("aria-live", "polite")
            .children(
              textRuns(
                h.strong,
                reviewing ? toAdd.length : selected.size,
                " ",
                reviewing
                  ? `${toAdd.length === 1 ? "item" : "items"} to add`
                  : `selected · ${linked.length} linked ${linked.length === 1 ? "grocery" : "groceries"}`,
              ),
              reviewing &&
                same.length > 0 &&
                textRuns(
                  h.p.class("muted"),
                  same.length,
                  " already on this list with the same count. Untick anything you already have at home.",
                ),
              reviewing &&
                limited.length > 0 &&
                h.p
                  .class("muted")
                  .children(
                    `${limited.join(", ")}: Totals include every recipe. The list can show only ${shoppingSourceLimit} sources per item and keeps existing sources first.`,
                  ),
              unlinked > 0 &&
                textRuns(
                  h.p.class("muted"),
                  unlinked,
                  " unlinked ",
                  unlinked === 1 ? "ingredient will" : "ingredients will",
                  " be skipped.",
                  " ",
                  linkingHelp,
                ),
              selected.size > 0 && !linked.length && h.p.class("muted").children("No linked grocery items."),
            ),
          error && h.p.attr("role", "alert").class("form-error").children(error),
        ),
        h.div.class("form-actions").children(
          blockedReason &&
            h.p
              .attrs({ id: "shopping-recipe-blocked", role: "status" })
              .class("shopping-recipe-blocked muted small")
              .children(blockedReason),
          h.button
            .attr("type", "button")
            .class("secondary")
            .disabled(busy)
            .on("click", Message.Canceled())
            .children("Cancel"),
          reviewing &&
            h.button
              .key("back")
              .attr("type", "button")
              .class("secondary")
              .disabled(busy)
              .on("click", Message.ChangedStep({ reviewing: false }))
              .children("Back"),
          h.button
            .key("submit")
            .class("primary")
            .disabled(!!blockedReason)
            .attrs({
              "aria-describedby": blockedReason ? "shopping-recipe-blocked" : undefined,
              title: blockedReason || undefined,
            })
            .children(busy ? "Adding…" : reviewing ? `Add ${itemCount}` : "Review items"),
        ),
      );
  },
});

/** Reviews scaled meal snapshots and unplanned recipes for the list selected on the shopping tab. */
export function ShoppingRecipeForm(h: Builder, state: State, list: typeof ShoppingListSchema.Type) {
  const { data, busy, error } = state;

  return Form(h, { key: list.id, props: { list, data, busy, error }, onEmit: (action) => action });
}
