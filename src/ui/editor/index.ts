import { Layer, Schema } from "effect";
import { Component } from "effect/ui";
import { HouseholdClient } from "../../api";
import { MealSchema, UnitSchema, units } from "../../domain";
import { icon } from "../../icons";
import { aisles, type Builder, type State } from "../State";
import {
  Editor,
  init,
  lastSection,
  Message,
  type PlannedMeal,
  sections,
  Sync,
  update,
  Validate,
} from "./Draft";
import { IngredientMatch } from "./IngredientMatch";
import { ProductDialog } from "./Product";
import { ImportRecipe } from "./RecipeImport";

export { RecipeImport } from "./RecipeImport";

export { RecipeEditor } from "./Product";

const title = Editor.view((h, { recipe, meal }) => {
  const { collections } = h.props;
  const name = meal ? "Meal name" : "Recipe name";

  return h.div
    .key("title")
    .class("detail-title recipe-edit-title")
    .children(
      h.label.class("recipe-title-field").children(
        h.span.class("sr-only").children(name),
        h.textarea
          .attrs({
            "aria-label": name,
            "data-select-on-focus": "true",
            rows: "1",
            required: "",
            maxlength: "150",
            placeholder: "Grandma’s Sunday pasta",
          })
          .value(recipe.title)
          .on("input", ({ value }) => Message.EditedField({ field: "title", value })),
      ),
      h.div.class("detail-meta recipe-edit-meta").children(
        h.label(
          icon(h, "Users", 16),
          h.span.class("sr-only").children("Servings"),
          h.input
            .attrs({
              "aria-label": "Servings",
              type: "number",
              min: "0.5",
              max: "100",
              step: "0.5",
              required: "",
            })
            .value(recipe.servings)
            .on("input", ({ value }) => Message.EditedField({ field: "servings", value })),
          h.span("servings"),
        ),
        h.label(
          icon(h, "Clock3", 16),
          h.span.class("sr-only").children("Time (minutes)"),
          h.input
            .attrs({ "aria-label": "Time (minutes)", type: "number", min: "1", max: "10000", required: "" })
            .value(recipe.minutes)
            .on("input", ({ value }) => Message.EditedField({ field: "minutes", value })),
          h.span("min"),
        ),
        h.label(
          h.span.class("sr-only").children("Collection"),
          h.select
            .value(recipe.category)
            .on("change", ({ value }) => Message.EditedField({ field: "category", value }))
            .children(
              h.option.attr("value", "").children("Uncollected"),
              meal &&
                recipe.category &&
                !collections.some((entry) => entry.name === recipe.category) &&
                h.option.attr("value", recipe.category).children(recipe.category),
              collections.map((entry) =>
                h.option.key(entry.id).attr("value", entry.name).children(entry.name),
              ),
            ),
        ),
      ),
      !meal &&
        h.p
          .class("field-hint recipe-edit-hint")
          .children("Select any field to edit. Save recipe to keep your changes. Amounts are for one batch."),
    );
});

const plan = Editor.fragment((h, meal: PlannedMeal) =>
  h.div.class("meal-edit-plan").children(
    h.div.class("form-grid").children(
      h.label(
        "Date",
        h.input
          .attrs({ type: "date", required: "" })
          .value(meal.date)
          .on("input", ({ value }) => Message.EditedMeal({ field: "date", value })),
      ),
      h.label(
        "Meal",
        h.select
          .attr("aria-label", "Meal")
          .value(meal.slot)
          .on("change", ({ value }) =>
            Schema.is(MealSchema.fields.slot)(value) ? Message.ChangedSlot({ slot: value }) : undefined,
          )
          .children(h.option("Breakfast"), h.option("Lunch"), h.option("Dinner")),
      ),
      h.label(
        "Scale",
        h.input
          .attrs({ type: "number", required: "", min: "0.01", max: "100", step: "any" })
          .value(meal.scale)
          .on("input", ({ value }) => Message.EditedMeal({ field: "scale", value })),
      ),
    ),
    h.label(
      "Meal note",
      h.textarea
        .attrs({ "aria-label": "Meal note", maxlength: "2000" })
        .value(meal.note)
        .on("input", ({ value }) => Message.EditedMeal({ field: "note", value })),
    ),
  ),
);

const ingredients = Editor.view((h, { recipe, syncFailed, syncMessage }) => {
  const { busy, groceries } = h.props;
  const syncing = h.isRunning(Sync);
  const runs = sections(recipe.ingredients);

  return h.section.class("editor-section").children(
    h.div.class("ingredients-heading").children(
      h.h2("Ingredients"),
      h.button
        .attr("type", "button")
        .class("primary")
        .disabled(busy || syncing)
        .onMount(Validate({ action: "sync" }))
        .children(syncing ? "Syncing ingredients…" : "Start Grocery Linking"),
    ),
    syncMessage &&
      h.p
        .class(syncFailed ? "error" : "field-hint")
        .attr("role", syncFailed ? "alert" : "status")
        .children(syncMessage),
    runs.flatMap(({ id, section, indices, empty }, position) => {
      const last = position === runs.length - 1;

      return [
        section !== undefined &&
          h.div
            .key(`heading-${id}`)
            .class("ingredient-section-editor")
            .children(
              (last ? h.input.ref(lastSection) : h.input)
                .attrs({
                  name: `section-${position}`,
                  "aria-label": `Section ${position + 1} name`,
                  placeholder: "Section name, such as Sauce",
                  maxlength: "100",
                  required: "",
                  pattern: ".*\\S.*",
                  title: "Enter a section name, such as Sauce.",
                })
                .value(section)
                .on("input", ({ value }) => Message.EditedSection({ run: id, value })),
              h.button
                .class("icon-button")
                .attrs({
                  type: "button",
                  "aria-label": empty
                    ? `Remove empty section ${position + 1}`
                    : `Remove section ${position + 1} heading and keep its ingredients`,
                  title: empty ? "Remove empty section" : "Remove heading (keeps ingredients)",
                })
                .on("click", Message.RemovedSection({ run: id }))
                .children(icon(h, "X", 16)),
            ),
        ...indices.map((index) => {
          const item = recipe.ingredients[index];
          const key = `${id}:${index}`;

          return h.div
            .key(key)
            .class("ingredient-editor")
            .children(
              h.textarea
                .attrs({
                  rows: "1",
                  "data-select-on-focus": "true",
                  "aria-label": `Ingredient ${index + 1} name`,
                  placeholder: "Ingredient",
                  maxlength: "150",
                  required: "",
                })
                .value(item.name)
                .on("input", ({ value }) => Message.EditedName({ index, value })),
              h.input
                .attrs({
                  "aria-label": `Ingredient ${index + 1} quantity`,
                  type: "number",
                  min: "0.01",
                  max: "1000000",
                  step: "any",
                  required: "",
                })
                .value(item.quantity)
                .on("input", ({ value }) => Message.EditedQuantity({ index, value })),
              h.select
                .attr("aria-label", `Ingredient ${index + 1} unit`)
                .value(item.unit)
                .on("change", ({ value }) =>
                  Schema.is(UnitSchema)(value) ? Message.EditedUnit({ index, unit: value }) : undefined,
                )
                .children(units.map((unit) => h.option.key(unit).children(unit))),
              h.button
                .class("icon-button")
                .attrs({ type: "button", "aria-label": `Remove ingredient ${index + 1}` })
                .disabled(recipe.ingredients.length === 1)
                .on("click", Message.RemovedIngredient({ index }))
                .children(icon(h, "X", 16)),
              IngredientMatch(h, {
                key,
                props: { item, groceries, index, busy },
                onEmit: {
                  Selected: ({ id }) => Message.SelectedGrocery({ index, id }),
                  Edited: ({ item }) => Message.OpenedProduct({ index, item }),
                },
              }),
            );
        }),
        h.div
          .key(`actions-${id}`)
          .class("ingredient-editor-actions")
          .children(
            h.button
              .class("text-button")
              .attrs({
                type: "button",
                "aria-label":
                  section === undefined
                    ? undefined
                    : `Add ingredient to ${section.trim() || `section ${position + 1}`}`,
              })
              .on("click", Message.AddedIngredient({ index: indices[indices.length - 1] }))
              .children(icon(h, "Plus", 15), " Add ingredient"),
            last &&
              h.button
                .class("text-button")
                .attr("type", "button")
                .onMount(Validate({ action: "section" }))
                .children(icon(h, "Plus", 15), " Add section"),
          ),
      ];
    }),
  );
});

const instructions = Editor.view((h, { recipe }) =>
  h.section.class("editor-section").children(
    h.h2("Let’s make it"),
    recipe.instructions.map((step, index) =>
      h.div
        .key(String(index))
        .class("instruction-editor")
        .children(
          h.span(String(index + 1)),
          h.textarea
            .attrs({
              rows: "1",
              required: "",
              "aria-label": `Step ${index + 1}`,
              maxlength: "10000",
              placeholder: "What happens next?",
            })
            .value(step)
            .on("input", ({ value }) => Message.EditedStep({ index, value })),
          h.button
            .class("icon-button")
            .attrs({ type: "button", "aria-label": `Remove step ${index + 1}` })
            .disabled(recipe.instructions.length === 1)
            .on("click", Message.RemovedStep({ index }))
            .children(icon(h, "X", 16)),
        ),
    ),
    h.button
      .class("text-button")
      .attr("type", "button")
      .on("click", Message.AddedStep())
      .children(icon(h, "Plus", 15), " Add step"),
  ),
);

const about = Editor.view((h, { recipe, photoError, meal }) => {
  const uploaded = /^(data:|\/photos\/upload-)/.test(recipe.photo);
  const imported = h.props.expectedRevision === null && !meal;

  return h.details
    .key("about")
    .class("form-details recipe-edit-about")
    .children(
      h.summary("About this recipe"),
      h.label(
        "A few words about it",
        h.textarea
          .attrs({ maxlength: "2000", placeholder: "What makes this one a keeper?" })
          .value(recipe.description)
          .on("input", ({ value }) => Message.EditedField({ field: "description", value })),
      ),
      h.details.class("form-details").children(
        h.summary(imported ? "Photo (optional)" : "Source & photo (optional)"),
        !imported &&
          h.label(
            "Source URL ",
            h.span.class("muted").children("(optional)"),
            h.input
              .attrs({ type: "url", placeholder: "https://…" })
              .value(recipe.source)
              .on("input", ({ value }) => Message.EditedField({ field: "source", value })),
          ),
        h.div.class("photo-fields").children(
          h.label(
            "Photo URL ",
            h.span.class("muted").children("(or upload below)"),
            h.input
              .attrs({ placeholder: "https://…", readonly: uploaded ? "" : undefined })
              .value(uploaded ? "Uploaded photo" : recipe.photo)
              .on("input", ({ value }) => Message.EditedField({ field: "photo", value })),
          ),
          h.label.class("file-label").children(
            "Upload a photo",
            h.input
              .attrs({ type: "file", accept: "image/jpeg,image/png,image/webp" })
              .on("change", ({ files }) =>
                files[0] ? Message.SelectedPhoto({ file: files[0] }) : undefined,
              ),
          ),
          recipe.photo &&
            h.button
              .attr("type", "button")
              .class("text-button")
              .on("click", Message.EditedField({ field: "photo", value: "" }))
              .children("Remove photo"),
          photoError && h.p.class("error").children(photoError),
        ),
      ),
    );
});

const Form = Editor.make({
  init,
  update,
  onPropsChange: ({ result }, previous) =>
    result && result.operationId !== previous.result?.operationId ? Message.ReceivedResult() : undefined,
  view: (h, model) => {
    const { busy, error, expectedRevision, removable, warnings } = h.props;
    const { recipe, meal, importError, confirmDelete } = model;
    const importing = h.isRunning(ImportRecipe);
    const syncing = h.isRunning(Sync);

    return h.form
      .class("modal-form recipe-form")
      .attr("aria-busy", `${syncing}`)
      .on("submit", () => (syncing ? undefined : Message.Submitted()))
      .children(
        h.div.class("recipe-fields").children(
          h.fieldset
            .class("recipe-fields-content")
            .disabled(busy || syncing || importing)
            .children(
              expectedRevision === null &&
                !meal &&
                h.label.class("recipe-link-field").children(
                  "Paste a recipe link and press Enter to import it",
                  h.input
                    .attrs({
                      type: "url",
                      inputmode: "url",
                      enterkeyhint: "go",
                      maxlength: "4000",
                      placeholder: "https://",
                    })
                    .value(recipe.source)
                    .on("input", ({ value }) => Message.EditedField({ field: "source", value }))
                    .on("keydown", ({ key }) => (key === "Enter" ? Message.RequestedImport() : undefined), {
                      preventDefault: true,
                    }),
                ),
              importing &&
                h.p.attr("role", "status").children("Importing the recipe. This can take up to 20 seconds."),
              importError && h.p.class("error").attr("role", "alert").children(importError),
              warnings &&
                h.div
                  .class("field-hint")
                  .attr("role", "status")
                  .children(
                    "Review the imported recipe, quantities, and collection before saving. Timing follows the source; marinating or resting may be additional.",
                    warnings.map((warning) => h.p(warning)),
                  ),
              title(h, model),
              meal && plan(h, meal),
              h.div
                .key("columns")
                .class("detail-columns recipe-edit-columns")
                .children(ingredients(h, model), instructions(h, model)),
              about(h, model),
              error && h.p.class("error").attr("role", "alert").children(error),
              confirmDelete &&
                h.div
                  .class("delete-confirm")
                  .children(
                    h.p("Delete this recipe permanently? Your meals will be kept."),
                    h.button
                      .attr("type", "button")
                      .class("danger text-button")
                      .disabled(busy)
                      .on("click", Message.ConfirmedDelete())
                      .children("Yes, delete recipe"),
                    h.button
                      .attr("type", "button")
                      .class("text-button")
                      .on("click", Message.KeptRecipe())
                      .children("Keep recipe"),
                  ),
            ),
        ),
        h.div.class("form-actions").children(
          removable &&
            h.button
              .attr("type", "button")
              .class("danger text-button")
              .disabled(busy || syncing)
              .on("click", Message.RequestedDelete())
              .children(icon(h, "Trash2", 15), meal ? " Remove meal" : " Delete recipe"),
          h.button
            .class("primary")
            .disabled(busy || syncing)
            .children(busy ? "Saving…" : meal ? "Save meal" : "Save recipe", icon(h, "Check", 16)),
        ),
      );
  },
}).pipe(
  Component.provide(
    Layer.mergeAll(ImportRecipe.layer, Sync.layer).pipe(Layer.provide(HouseholdClient.layer)),
  ),
);

/** Place both children directly in the dialog scoped by RecipeEditor, never nest native forms. */
export function RecipeForm(h: Builder, state: State) {
  const { modal, data, busy, error, result, editorGeneration } = state;

  if (modal?.kind !== "editor") return [];
  const { recipe, meal, expectedRevision, warnings } = modal;

  return [
    Form(h, {
      key: `${meal?.id ?? recipe.id}:${editorGeneration}`,
      props: {
        recipe,
        meal,
        expectedRevision,
        warnings,
        collections: data.collections,
        groceries: data.groceries,
        busy,
        error,
        result,
        removable: !!meal || data.recipes.some((entry) => entry.id === recipe.id),
      },
      onEmit: (action) => action,
    }),
    ProductDialog(h, {
      props: {
        fullScreen: state.mobileLayout,
        aisles: aisles(state),
        busy,
        error,
        recover: state.conflictPath === "groceries",
      },
      onEmit: (action) => action,
    }),
  ];
}
