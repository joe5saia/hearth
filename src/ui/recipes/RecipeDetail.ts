import { Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import {
  displayAmount,
  HouseholdSchema,
  ingredientSections,
  ExpectedRevisionSchema,
  SavedRecipeSchema,
  quantity,
  RecipeSchema,
} from "../../domain";
import { readableDate } from "../../format";
import { icon } from "../../icons";
import { Photo } from "../Photo";
import { Action, type Builder, mealDraft, State } from "../State";
import { MealNote } from "./MealNote";

const Steps = Html.ref("RecipeDetail.steps", "section");

const History = Html.ref("RecipeDetail.history", "section");

const Jump = UiSchema.TaggedEnum({ ClickedSteps: {}, ClickedHistory: {} });

const Events = Schema.Union([
  Action.cases.Opened,
  Action.cases.StartedMeal,
  Action.cases.ChangedRoute,
  Action.cases.LinkedGrocery,
  Action.cases.SubmittedNote,
]);

const Message = Schema.Union([Events, Jump]);

const Props = Schema.Struct({
  recipe: RecipeSchema,
  meal: Schema.optional(mealDraft),
  expectedRevision: ExpectedRevisionSchema,
  scale: Schema.Number,
  sourceRecipe: Schema.optional(SavedRecipeSchema),
  history: HouseholdSchema.fields.meals,
  groceries: HouseholdSchema.fields.groceries,
  returnToMeal: Schema.Boolean,
  busy: Schema.Boolean,
  error: Schema.String,
  result: State.fields.result,
});

function Ingredients(
  h: Html.H<typeof Message.Type>,
  { recipe, meal, expectedRevision, scale, groceries, busy, returnToMeal, error }: typeof Props.Type,
) {
  return h.section(
    h.div.class("ingredients-heading").children(
      h.h2("Ingredients"),
      h.select
        .attr("aria-label", "Preview recipe scale")
        .value(String(scale))
        .on("change", ({ value }) => Action.ChangedRoute({ patch: { scale: Number(value) }, replace: true }))
        .children(
          [...new Set([0.5, 1, 1.5, 2, 3, scale])]
            .sort((a, b) => a - b)
            .map((value) => h.option.key(String(value)).attr("value", String(value)).children(`${value}×`)),
        ),
    ),
    ingredientSections(recipe.ingredients).flatMap(({ section, items }) => [
      section !== undefined && h.h3.class("ingredient-section").children(section),
      h.ul
        .class("ingredient-list")
        .key(section ?? "")
        .children(
          items.map(({ item, index }) => {
            const grocery = groceries.find((entry) => entry.id === item.groceryItemId);

            const suggestions = (item.grocerySuggestions ?? []).flatMap((id) => {
              const product = groceries.find((entry) => entry.id === id);

              return product ? [product] : [];
            });

            return h.li.key(String(index)).children(
              h.span(
                item.name,
                grocery
                  ? grocery.url
                    ? h.a
                        .class("ingredient-product-link")
                        .attrs({ href: grocery.url, target: "_blank", rel: "noreferrer" })
                        .children(grocery.name)
                    : h.span.class("ingredient-product-link").children(grocery.name)
                  : h.span.class("ingredient-product-link unlinked").children("No grocery item linked"),
              ),
              h.strong(displayAmount({ ...item, quantity: item.quantity * scale })),
              suggestions.length > 0 &&
                h.div
                  .class("ingredient-suggestions")
                  .attrs({
                    role: "group",
                    "aria-label": `Potential matches for ${item.name}`,
                  })
                  .children(
                    h.span("Potential matches ", h.small("Choose the product you use")),
                    suggestions.map((product) => {
                      const selected = item.groceryItemId === product.id;

                      return h.button
                        .key(product.id)
                        .attrs({ type: "button", "aria-pressed": `${selected}` })
                        .disabled(busy || returnToMeal)
                        .on("click", () =>
                          expectedRevision === null
                            ? undefined
                            : Action.LinkedGrocery({ recipe, meal, expectedRevision, index, id: product.id }),
                        )
                        .children(
                          h.span(product.name, h.small(`${displayAmount(product)} per package`)),
                          icon(h, selected ? "Check" : "Plus", 16),
                        );
                    }),
                  ),
            );
          }),
        ),
    ]),
    error && h.p.class("error").attr("role", "alert").children(error),
  );
}

function MealHistory(h: Html.H<typeof Message.Type>, history: typeof Props.Type.history) {
  return h.section
    .ref(History)
    .id("meal-history")
    .class("meal-history")
    .attr("tabindex", "-1")
    .children(
      h.h2("Meal history ", h.span(String(history.length))),
      history.length
        ? h.div.class("meal-history-list").children(
            [...history]
              .sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id))
              .map((meal) =>
                h.button
                  .key(meal.id)
                  .class("meal-history-entry")
                  .on("click", () =>
                    meal.recipe
                      ? Action.Opened({ modal: { kind: "recipe", recipe: meal.recipe, meal } })
                      : undefined,
                  )
                  .children(
                    h.time
                      .attr("datetime", meal.date)
                      .children(
                        h.span(readableDate(meal.date, { month: "short" })),
                        h.strong(readableDate(meal.date, { day: "numeric" })),
                      ),
                    h.span
                      .class("meal-history-content")
                      .children(
                        h.strong(meal.recipe?.title),
                        h.span(
                          `${meal.slot} · ${readableDate(meal.date, { weekday: "long", year: "numeric" })}`,
                        ),
                        meal.note && h.p(meal.note),
                      ),
                    icon(h, "ArrowRight", 18),
                  ),
              ),
          )
        : h.p.class("muted").children("No meals planned yet."),
    );
}

const Detail = Html.component({
  name: "RecipeDetail",
  props: Props,
  model: Schema.Null,
  message: Message,
  events: Events,
}).make({
  init: () => null,
  update: ($, message) => {
    if (message._tag !== "ClickedSteps" && message._tag !== "ClickedHistory") return $.emit(message);
    const ref = message._tag === "ClickedSteps" ? Steps : History;

    return $.run(
      HtmlCommand.ScrollIntoView.make({ ref, options: { block: "start" } }).pipe(Command.asNoop),
    ).run(HtmlCommand.Focus.make({ ref, options: { preventScroll: true } }).pipe(Command.asNoop));
  },
  view: (h) => {
    const { recipe, meal, scale, history, sourceRecipe, returnToMeal, busy, result } = h.props;
    const editLabel = meal ? "Edit meal" : "Edit recipe";

    return h.div
      .class(`recipe-detail${meal ? " meal-detail" : ""}`)
      .attrs({
        tabindex: "0",
        role: "region",
        "aria-label": `${recipe.title} ${meal ? "meal" : "recipe"}`,
      })
      .children(
        h.div.class("detail-title").children(
          h.div
            .class("meal-heading")
            .children(
              h.h1(recipe.title),
              meal && Photo(h, { key: "heading", recipe, className: "meal-heading-photo", sizes: "240px" }),
            ),
          h.div.class("detail-meta").children(
            meal &&
              h.span(
                icon(h, "CalendarDays", 16),
                readableDate(meal.date, {
                  weekday: "short",
                  month: "short",
                  day: "numeric",
                  year: "numeric",
                }),
              ),
            meal && h.span(meal.slot),
            h.span(icon(h, "Clock3", 16), `${recipe.minutes} min`),
            h.span(icon(h, "Users", 16), `${quantity(recipe.servings * scale)} servings`),
            !returnToMeal &&
              h.button
                .class("text-button")
                .attr("aria-label", editLabel)
                .on(
                  "click",
                  Action.Opened({
                    modal: { kind: "editor", recipe, meal, expectedRevision: h.props.expectedRevision },
                  }),
                )
                .children(icon(h, "Pencil", 14), ` ${editLabel}`),
          ),
          h.div.class("recipe-section-nav").children(
            h.a
              .attr("href", "#recipe-steps")
              .on("click", Jump.ClickedSteps(), { preventDefault: true })
              .children("Steps"),
            !meal &&
              history.length > 0 &&
              h.a
                .attr("href", "#meal-history")
                .on("click", Jump.ClickedHistory(), { preventDefault: true })
                .children(`Meal history (${history.length})`),
            sourceRecipe &&
              !returnToMeal &&
              h.button
                .class("text-button meal-source-link")
                .on("click", Action.Opened({ modal: { kind: "recipe", recipe: sourceRecipe } }))
                .children(icon(h, "BookOpen", 16), " View recipe ", icon(h, "ArrowRight", 14)),
            (returnToMeal || !meal) &&
              h.button
                .class("primary")
                .on(
                  "click",
                  meal
                    ? Action.Opened({ modal: { kind: "meal", meal } })
                    : Action.StartedMeal({ recipeId: recipe.id }),
                )
                .children(
                  icon(h, returnToMeal ? "ChevronLeft" : "Plus", 16),
                  returnToMeal ? " Back to meal" : " Add to meal plan",
                ),
          ),
        ),
        meal &&
          MealNote(h, {
            key: meal.id,
            props: { meal, editable: !returnToMeal, busy, result },
            onEmit: (action) => action,
          }),
        h.div.class("detail-columns").children(
          Ingredients(h, h.props),
          h.section
            .ref(Steps)
            .id("recipe-steps")
            .attr("tabindex", "-1")
            .children(
              h.h2("Let’s make it"),
              h.ol
                .class("instructions")
                .children(
                  recipe.instructions.map((step, index) =>
                    h.li.key(String(index)).children(h.span(String(index + 1)), h.p(step)),
                  ),
                ),
              h.p
                .class("field-hint")
                .children("Instruction text is kept as written; use the scaled ingredient amounts."),
            ),
        ),
        !meal && MealHistory(h, history),
        h.details.class("recipe-about").children(
          h.summary(meal ? "About this meal" : "About this recipe"),
          Photo(h, {
            key: "hero",
            recipe,
            className: "detail-hero",
            sizes: "(min-width: 960px) 960px, 100vw",
          }),
          h.p(recipe.description),
        ),
        h.div.class("detail-footer").children(
          recipe.source
            ? h.a
                .class("text-button")
                .attrs({ href: recipe.source, target: "_blank", rel: "noreferrer" })
                .children("Recipe source ", icon(h, "ExternalLink", 16))
            : h.span("From our kitchen"),
        ),
      );
  },
});

/** A meal follows its own saved snapshot unless the planner is previewing an unsaved draft. */
export function RecipeDetail(
  h: Builder,
  { modal, data, route, editorGeneration, busy, error, result }: State,
) {
  if (modal?.kind !== "recipe") return;
  const { returnToMeal = false } = modal;

  // A note no longer owns this recipe. Don't pair the old copy on screen with the note's revision.
  const savedMeal =
    modal.meal && !returnToMeal
      ? data.meals.find((entry) => entry.id === modal.meal?.id && entry.recipe)
      : undefined;

  const meal = savedMeal ?? modal.meal;

  const book = !modal.meal
    ? (data.recipes.find((entry) => entry.id === modal.recipe.id) ?? modal.recipe)
    : undefined;

  const recipe = book ?? savedMeal?.recipe ?? modal.recipe;
  const expectedRevision = modal.meal ? (savedMeal ?? modal.meal).revision : (book ?? modal.recipe).revision;

  return Detail(h, {
    key: `${meal?.id ?? recipe.id}:${editorGeneration}`,
    props: {
      recipe,
      meal,
      expectedRevision,
      scale: route.scale ?? meal?.scale ?? 1,
      groceries: data.groceries,
      sourceRecipe: meal ? data.recipes.find((entry) => entry.id === meal.recipeId) : undefined,
      history: meal ? [] : data.meals.filter((entry) => entry.recipeId === recipe.id),
      returnToMeal,
      busy,
      error,
      result,
    },
    onEmit: (action) => action,
  });
}
