import { Effect, Schema, Stream } from "effect";
import { Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import {
  ExpectedRevisionSchema,
  matchesRecipeSearch,
  MealSchema,
  quantity,
  RecipeSchema,
  snapshotRecipe,
} from "../../domain";
import { icon } from "../../icons";
import { Photo } from "../Photo";
import { Action, type Builder, mealDraft, type State } from "../State";

const Message = UiSchema.TaggedEnum({
  ChangedType: { noteOnly: Schema.Boolean },
  ChangedDate: { date: Schema.String },
  ChangedSlot: { slot: MealSchema.fields.slot },
  ChangedScale: { scale: Schema.Number },
  ChangedNote: { note: Schema.String },
  TypedSearch: { search: Schema.String },
  PausedSearch: { search: Schema.String },
  PressedEnter: {},
  RequestedChange: {},
  Selected: { id: Schema.String },
  Previewed: { recipe: RecipeSchema },
  Submitted: {},
  Removed: {},
});

const PreviewRecipe = Mount.makeStream("PreviewMealRecipe", {}, (button: HTMLButtonElement) =>
  Stream.fromEventListener(button, "click").pipe(Stream.filter(() => button.form?.reportValidity() === true)),
);

const searchInput = Html.ref("MealForm.search", "input");

const focusSearch = HtmlCommand.focus(searchInput, () => Component.noop);

const emptySearch = { search: "", debounced: "", choosing: false };

const scales = Array.from({ length: 400 }, (_, i) => (i + 1) / 4);

const isSlot = Schema.is(MealSchema.fields.slot);

const Editor = Html.component({
  name: "MealForm",
  props: Schema.Struct({
    meal: mealDraft,
    recipes: Schema.Array(RecipeSchema),
    busy: Schema.Boolean,
    error: Schema.String,
    removable: Schema.Boolean,
  }),
  model: Schema.Struct({
    // A cleared date and the recipe placeholder are valid while typing, not on submission.
    draft: Schema.toEncoded(
      Schema.Struct({
        ...MealSchema.fields,
        revision: ExpectedRevisionSchema,
        date: Schema.String,
        recipeId: Schema.NullOr(Schema.String),
      }),
    ),
    noteOnly: Schema.Boolean,
    search: Schema.String,
    debounced: Schema.String,
    choosing: Schema.Boolean,
  }),
  message: Message,
  events: Action,
  restore: false,
}).make({
  init: ({ props: { meal } }) => ({
    draft: meal,
    noteOnly: meal.recipeId === null && !meal.recipe,
    ...emptySearch,
  }),
  subscriptions: ({ model }) => [
    model.search.trim() !== model.debounced &&
      Subscription.make("mealRecipeSearch", model.search, (search) =>
        Stream.fromEffect(Effect.as(Effect.sleep(300), Message.PausedSearch({ search }))),
      ),
  ],
  update: ($, message) => {
    const { meal, recipes } = $.props;
    const { draft } = $.model;

    switch (message._tag) {
      case "ChangedType":
        return $.evolve({
          noteOnly: message.noteOnly,
          draft:
            !message.noteOnly && draft.recipeId === null && !draft.recipe
              ? { ...draft, recipeId: recipes[0]?.id ?? "", recipe: undefined }
              : draft,
        });
      case "ChangedDate":
        return $.evolve({ draft: { ...draft, date: message.date } });
      case "ChangedSlot":
        return $.evolve({ draft: { ...draft, slot: message.slot } });
      case "ChangedScale":
        return $.evolve({ draft: { ...draft, scale: message.scale } });
      case "ChangedNote":
        return $.evolve({ draft: { ...draft, note: message.note } });
      case "TypedSearch":
        return $.evolve({ search: message.search });
      case "PausedSearch":
        return message.search === $.model.search ? $.evolve({ debounced: message.search.trim() }) : $.model;
      case "PressedEnter":
        return $.model;
      case "RequestedChange":
        return $.evolve({ ...emptySearch, choosing: true }).run(focusSearch);
      case "Selected":
        return $.evolve({
          ...emptySearch,
          draft: {
            ...draft,
            recipeId: message.id,
            recipe: message.id === meal.recipeId ? meal.recipe : undefined,
          },
        }).run(focusSearch);
      case "Previewed":
        return $.emit(
          Action.Opened({
            modal: { kind: "recipe", recipe: message.recipe, meal: draft, returnToMeal: true },
          }),
        );
      case "Submitted":
        // The displayed snapshot is for preview. Only the recipe editor can replace it.
        return $.emit(
          Action.SubmittedMeal({
            meal: $.model.noteOnly
              ? { ...draft, recipeId: null, recipe: null }
              : { ...draft, recipe: undefined },
          }),
        );
      case "Removed":
        return meal.revision === null
          ? $.model
          : $.emit(Action.DeletedMeal({ id: meal.id, expectedRevision: meal.revision, close: true }));
    }
  },
  view: (h, { draft, noteOnly, search, debounced, choosing }) => {
    const { meal, recipes, busy, error, removable } = h.props;

    const recipe = snapshotRecipe(draft) ?? recipes.find((entry) => entry.id === draft.recipeId);

    const searching = search.trim() !== debounced;
    const showResults = choosing || !!search.trim();

    const results =
      showResults && !searching ? recipes.filter((entry) => matchesRecipeSearch(entry, debounced)) : [];

    const valid = noteOnly ? !!draft.note.trim() : !!recipe;

    return h.form
      .class("modal-form meal-form")
      .on("submit", () => (valid ? Message.Submitted() : undefined))
      .children(
        h.div.class("meal-form-fields").children(
          h.label(
            "Plan type",
            h.select
              .value(noteOnly ? "note" : "recipe")
              .disabled(busy)
              .on("change", ({ value }) => Message.ChangedType({ noteOnly: value === "note" }))
              .children(
                h.option.attr("value", "recipe").children("Recipe"),
                h.option.attr("value", "note").children("Note only"),
              ),
          ),
          !noteOnly && [
            h.label(
              "Recipe",
              h.input
                .ref(searchInput)
                .attrs({
                  type: "search",
                  placeholder: "Name or ingredient…",
                  autocomplete: "off",
                  "aria-describedby": showResults ? "meal-recipe-search-status" : undefined,
                })
                .value(search)
                .disabled(busy)
                .on("input", ({ value }) => Message.TypedSearch({ search: value }))
                .on("keydown", ({ key }) => (key === "Enter" ? Message.PressedEnter() : undefined), {
                  preventDefault: true,
                }),
            ),
            showResults &&
              h.div
                .key("results")
                .class("meal-recipe-results")
                .attr("aria-busy", `${searching}`)
                .children(
                  h.p
                    .attrs({ id: "meal-recipe-search-status", role: "status" })
                    .children(
                      searching
                        ? "Searching…"
                        : results.length
                          ? `${results.length} matching ${results.length === 1 ? "recipe" : "recipes"}`
                          : "No recipes found. Try another name or ingredient.",
                    ),
                  results.length > 0 &&
                    h.ul.attr("aria-label", "Matching recipes").children(
                      results.map((entry) =>
                        h.li.key(entry.id).children(
                          h.button
                            .attr("type", "button")
                            .disabled(busy)
                            .on("click", Message.Selected({ id: entry.id }))
                            .children(
                              h.span(entry.title),
                              h.small(`${entry.minutes} min · ${entry.servings} servings`),
                              entry.id === draft.recipeId &&
                                icon(h, "Check", 16).attrs({
                                  "aria-hidden": undefined,
                                  "aria-label": "Selected recipe",
                                }),
                            ),
                        ),
                      ),
                    ),
                ),
            recipe &&
              h.button
                .key("selected")
                .class("selected-recipe")
                .attr("type", "button")
                .disabled(busy)
                .onMount(PreviewRecipe().pipe(Mount.map(() => Message.Previewed({ recipe }))))
                .children(
                  Photo(h, { key: meal.id, recipe, sizes: "120px" }),
                  h.span(
                    h.strong(recipe.title),
                    h.small(`${recipe.minutes} minutes · View recipe `, icon(h, "ArrowRight", 12)),
                  ),
                ),
            recipe &&
              h.button
                .key("change")
                .class("secondary")
                .attr("type", "button")
                .disabled(busy)
                .on("click", Message.RequestedChange())
                .children("Change recipe"),
          ],
          h.div
            .key("date-slot")
            .class("form-grid")
            .children(
              h.label(
                "Date",
                h.input
                  .attrs({ type: "date", required: "" })
                  .value(draft.date)
                  .disabled(busy)
                  .on("input", ({ value }) => Message.ChangedDate({ date: value })),
              ),
              h.label(
                "Meal",
                h.select
                  .value(draft.slot)
                  .disabled(busy)
                  .on("change", ({ value }) =>
                    isSlot(value) ? Message.ChangedSlot({ slot: value }) : undefined,
                  )
                  .children(MealSchema.fields.slot.literals.map((slot) => h.option(slot))),
              ),
            ),
          !noteOnly &&
            h.div
              .key("scale")
              .class("scale-panel")
              .children(
                h.div(
                  h.label.attr("for", "meal-scale").children("Recipe scale"),
                  h.p(
                    recipe
                      ? `${quantity(recipe.servings * draft.scale)} servings · original recipe serves ${recipe.servings}`
                      : "Choose a recipe",
                  ),
                ),
                h.div.class("scale-input").children(
                  h.select
                    .attrs({ id: "meal-scale", "aria-label": "Recipe scale", required: "" })
                    .value(String(draft.scale))
                    .disabled(busy)
                    .on("change", ({ value }) => Message.ChangedScale({ scale: Number(value) }))
                    .children(
                      [...new Set([meal.scale, ...scales])]
                        .sort((a, b) => a - b)
                        .map((value) =>
                          h.option.key(String(value)).attr("value", String(value)).children(`${value}×`),
                        ),
                    ),
                ),
              ),
          h.label.key("note").children(
            noteOnly
              ? "What’s the plan?"
              : ["A note for this meal ", h.span.class("muted").children("(optional)")],
            h.textarea
              .attrs({
                placeholder: noteOnly
                  ? "Pizza, leftovers, dinner out…"
                  : "Add chicken, save some for lunch, dinner with friends…",
                required: noteOnly ? "" : undefined,
                maxlength: "2000",
              })
              .value(draft.note)
              .disabled(busy)
              .on("input", ({ value }) => Message.ChangedNote({ note: value })),
          ),
          error && h.p.class("error").attr("role", "alert").children(error),
        ),
        h.div.class("form-actions").children(
          removable &&
            h.button
              .class("danger text-button")
              .attr("type", "button")
              .disabled(busy)
              .on("click", Message.Removed())
              .children(icon(h, "Trash2", 16), " Remove meal"),
          h.button
            .class("primary")
            .disabled(busy || !valid)
            .children(busy ? "Saving…" : "Save", icon(h, "Check", 16)),
        ),
      );
  },
});

/** A household refresh leaves the draft's original revision intact until explicit recovery remounts it. */
export function MealForm(h: Builder, { modal, data, busy, error, editorGeneration }: State) {
  if (modal?.kind !== "meal") return null;
  const { meal } = modal;

  return Editor(h, {
    key: `${meal.id}:${editorGeneration}`,
    props: {
      meal,
      recipes: data.recipes,
      busy,
      error,
      removable: data.meals.some((entry) => entry.id === meal.id),
    },
    onEmit: (action) => action,
  });
}
