import { Effect, Schema, Stream } from "effect";
import { Command, Component, Mount, UiSchema } from "effect/ui";
import { Html, HtmlCommand, HtmlFiles } from "effect/ui/html";
import { draft as recipeFrom, explained, failureText, HouseholdClient } from "../../api";
import {
  CollectionSchema,
  ExpectedRevisionSchema,
  SavedGrocerySchema,
  ingredientSections,
  MatchReportSchema,
  MealSchema,
  RecipeSchema,
  UnitSchema,
  type RecipeDraft,
} from "../../domain";
import { Action, groceryDraft, mealDraft, State } from "../State";
import { Product, RecipeEditor } from "./Product";
import { importMessages, importRecipe } from "./RecipeImport";

const text = Schema.String;

const index = Schema.Number;

const file = Schema.instanceOf(File);

const row = Schema.Struct({
  run: index,
  section: Schema.optional(text),
  name: text,
  quantity: text,
  unit: UnitSchema,
  originalText: Schema.optional(text),
  groceryItemId: Schema.optional(Schema.NullOr(text)),
  grocerySuggestions: Schema.optional(Schema.Array(text)),
});

const meal = Schema.Struct({
  ...MealSchema.fields,
  revision: ExpectedRevisionSchema,
  date: text,
  scale: text,
  recipeId: Schema.NullOr(text),
  recipe: Schema.optional(Schema.NullOr(Schema.toEncoded(RecipeSchema))),
});

/** The meal keeps its own recipe snapshot and the scale exactly as entered. */
export type PlannedMeal = typeof meal.Type;

const draft = Schema.Struct({
  id: text,
  revision: Schema.optional(text),
  title: text,
  description: text,
  servings: text,
  minutes: text,
  category: text,
  photo: text,
  source: text,
  ingredients: Schema.Array(row),
  instructions: Schema.Array(text),
});

const Model = Schema.Struct({
  recipe: draft,
  meal: Schema.optional(meal),
  nextRun: index,
  confirmDelete: Schema.Boolean,
  photoError: text,
  syncMessage: text,
  syncFailed: Schema.Boolean,
  importError: text,
});

/** Numeric fields keep their text until native form validation has succeeded. */
export const Message = UiSchema.TaggedEnum({
  ...importMessages,
  EditedField: {
    field: Schema.Literals(["title", "description", "source", "photo", "category", "servings", "minutes"]),
    value: text,
  },
  EditedMeal: { field: Schema.Literals(["date", "scale", "note"]), value: text },
  ChangedSlot: { slot: MealSchema.fields.slot },
  EditedStep: { index, value: text },
  AddedStep: {},
  RemovedStep: { index },
  EditedName: { index, value: text },
  EditedQuantity: { index, value: text },
  EditedUnit: { index, unit: UnitSchema },
  SelectedGrocery: { index, id: Schema.NullishOr(text) },
  OpenedProduct: { index, item: groceryDraft },
  ReceivedResult: {},
  AddedIngredient: { index },
  RemovedIngredient: { index },
  EditedSection: { run: index, value: text },
  AddedSection: {},
  RemovedSection: { run: index },
  StartedSync: {},
  Synced: { recipe: RecipeSchema, report: MatchReportSchema },
  FailedSync: { error: text },
  SelectedPhoto: { file },
  ReadPhoto: { photo: text },
  FailedPhoto: {},
  Submitted: {},
  RequestedDelete: {},
  KeptRecipe: {},
  ConfirmedDelete: {},
});

/** Fills in grocery links and suggestions for the draft without saving it; the editor stays locked until it answers. */
export class Sync extends Command.Service<Sync>()("editor/Sync", {
  args: { recipe: Schema.toEncoded(RecipeSchema) },
  success: Schema.Union([Message.cases.Synced, Message.cases.FailedSync]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { recipes } = yield* HouseholdClient;

      return ({ recipe }) =>
        explained(
          Effect.flatMap(recipeFrom(RecipeSchema)(recipe), (payload) => recipes.matchRecipe({ payload })),
        ).pipe(
          Effect.match({
            onSuccess: (matched) => Message.Synced(matched),
            onFailure: (failure) =>
              Message.FailedSync({
                error: failureText(
                  failure,
                  "Ingredient suggestions couldn’t be loaded. Try syncing again or choose groceries manually; save the recipe to keep your choices.",
                ),
              }),
          }),
        );
    }),
  );
}

const ReadPhoto = Command.make("editor/ReadPhoto", { args: { file }, mode: "switch" }, ({ file }) =>
  HtmlFiles.readAsDataUrl(file).pipe(
    Effect.match({
      onSuccess: (photo) => Message.ReadPhoto({ photo }),
      onFailure: () => Message.FailedPhoto(),
    }),
  ),
);

/** Linking requires a valid recipe. Adding a section only requires the previous heading. */
export const Validate = Mount.makeStream(
  "editor/Validate",
  { args: { action: Schema.Literals(["sync", "section"]) } },
  (button: HTMLButtonElement, { action }) =>
    Stream.fromEventListener(button, "click").pipe(
      Stream.filter(() => {
        if (action === "sync") return !!button.form?.reportValidity();
        const headings = button.form?.querySelectorAll<HTMLInputElement>(".ingredient-section-editor input");

        return !headings?.length || headings[headings.length - 1].reportValidity();
      }),
      Stream.map(() => (action === "sync" ? Message.StartedSync() : Message.AddedSection())),
    ),
);

/** Only an explicit addition moves focus, never loading or renaming existing headings. */
export const lastSection = Html.ref("LastSection", "input");

/** A run's identity survives renames, including names equal to either neighboring heading. */
export function sections(ingredients: typeof draft.Type.ingredients) {
  const runs: { id: number; section: string | undefined; indices: number[] }[] = [];
  ingredients.forEach(({ run, section }, index) => {
    const last = runs.at(-1);

    if (last && last.id === run) last.indices.push(index);
    else runs.push({ id: run, section, indices: [index] });
  });

  return runs.map((run) => ({
    ...run,
    empty: runs.length > 1 && run.indices.every((i) => !ingredients[i].name.trim()),
  }));
}

function toDraft(recipe: typeof draft.Type): RecipeDraft {
  return {
    ...recipe,
    servings: Number(recipe.servings),
    minutes: Number(recipe.minutes),
    ingredients: recipe.ingredients.map(({ run: _run, ...item }) => ({
      ...item,
      quantity: Number(item.quantity),
    })),
  };
}

/** Changes in household data never replace the revision or fields of an open draft. */
export const Editor = Html.component({
  name: "RecipeForm",
  restore: false,
  props: Schema.Struct({
    recipe: Schema.toEncoded(RecipeSchema),
    meal: Schema.optional(mealDraft),
    expectedRevision: ExpectedRevisionSchema,
    warnings: Schema.optional(Schema.Array(text)),
    collections: Schema.Array(CollectionSchema),
    groceries: Schema.Array(SavedGrocerySchema),
    busy: Schema.Boolean,
    error: text,
    removable: Schema.Boolean,
    result: State.fields.result,
  }),
  reads: { product: RecipeEditor },
  model: Model,
  message: Message,
  events: Action,
});

/** Seed the recipe and its optional meal once per editor generation. */
export const init = Editor.init(({ props: { recipe, meal, collections } }) => {
  let run = 0;

  return {
    recipe: {
      ...recipe,
      servings: String(recipe.servings),
      minutes: String(recipe.minutes),
      category: meal || collections.some((entry) => entry.name === recipe.category) ? recipe.category : "",
      ingredients: recipe.ingredients.map((item, index) => {
        if (index && item.section !== recipe.ingredients[index - 1].section) run = index;

        return { ...item, run, quantity: String(item.quantity) };
      }),
    },
    meal: meal && { ...meal, scale: String(meal.scale) },
    nextRun: recipe.ingredients.length,
    confirmDelete: false,
    photoError: "",
    syncMessage: "",
    syncFailed: false,
    importError: "",
  };
});

/** Only a new, successful household completion may replace a product draft or link an ingredient. */
export const update = Editor.update(($, message) => {
  const { recipe, meal, nextRun } = $.model;
  const { ingredients, instructions } = recipe;
  const edit = (patch: Partial<typeof recipe>) => $.evolve({ recipe: { ...recipe, ...patch } });

  const ingredient = (index: number, patch: Partial<typeof row.Type>) =>
    edit({ ingredients: ingredients.with(index, { ...ingredients[index], ...patch }) });

  switch (message._tag) {
    case "EditedField":
      return edit({ [message.field]: message.value });
    case "EditedMeal":
      return $.evolve({ meal: meal && { ...meal, [message.field]: message.value } });
    case "ChangedSlot":
      return $.evolve({ meal: meal && { ...meal, slot: message.slot } });
    case "EditedStep":
      return edit({ instructions: instructions.with(message.index, message.value) });
    case "AddedStep":
      return edit({ instructions: [...instructions, ""] });
    case "RemovedStep":
      return edit({ instructions: instructions.toSpliced(message.index, 1) });
    case "EditedName":
      return ingredient(message.index, {
        name: message.value,
        originalText: undefined,
        groceryItemId: undefined,
        grocerySuggestions: undefined,
      });
    case "EditedQuantity":
      return ingredient(message.index, { quantity: message.value });
    case "EditedUnit":
      return ingredient(message.index, { unit: message.unit });
    case "SelectedGrocery":
      return ingredient(message.index, {
        groceryItemId: message.id,
        grocerySuggestions:
          message.id === undefined ? ingredients[message.index].grocerySuggestions : undefined,
      });
    case "OpenedProduct":
      return $.send(RecipeEditor, Product.Opened({ index: message.index, item: message.item }));
    case "ReceivedResult": {
      const { result } = $.props;
      const product = $.reads.product;

      if (
        !product ||
        !result?.ok ||
        product.pending !== result.operationId ||
        result.grocery?.id !== product.item.id
      )
        return $.model;
      const { index, item } = product;

      if (result.action === "SubmittedGrocery")
        return ingredient(index, { groceryItemId: item.id }).send(RecipeEditor, Product.Closed());

      if (result.action === "RecoveredGrocery")
        return $.send(
          RecipeEditor,
          result.grocery ? Product.Opened({ index, item: result.grocery }) : Product.Closed(),
        );

      return $.model;
    }

    case "AddedIngredient": {
      const { run, section } = ingredients[message.index];

      return edit({
        ingredients: ingredients.toSpliced(message.index + 1, 0, {
          run,
          section,
          name: "",
          quantity: "1",
          unit: "each",
        }),
      });
    }

    case "RemovedIngredient":
      return edit({ ingredients: ingredients.toSpliced(message.index, 1) });
    case "EditedSection":
      return edit({
        ingredients: ingredients.map((item) =>
          item.run === message.run ? { ...item, section: message.value } : item,
        ),
      });
    case "AddedSection": {
      const sectioned = ingredients.some((item) => item.section !== undefined);

      const next = sectioned
        ? edit({
            ingredients: [
              ...ingredients,
              { name: "", quantity: "1", unit: "each", section: "", run: nextRun },
            ],
          }).evolve({ nextRun: nextRun + 1 })
        : edit({ ingredients: ingredients.map((item) => ({ ...item, section: "" })) });

      return next.run(HtmlCommand.focus(lastSection, () => Component.noop));
    }

    case "RemovedSection": {
      const runs = sections(ingredients);
      const position = runs.findIndex((run) => run.id === message.run);
      const neighbor = runs[position - 1] ?? runs[position + 1];

      return edit({
        ingredients: runs[position].empty
          ? ingredients.filter((item) => item.run !== message.run)
          : ingredients.map((item) =>
              item.run === message.run
                ? { ...item, run: neighbor?.id ?? item.run, section: neighbor?.section }
                : item,
            ),
      });
    }

    case "SelectedPhoto": {
      const { file } = message;

      if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 1_200_000)
        return $.evolve({ photoError: "Choose a JPG, PNG, or WebP photo smaller than 1.2 MB." });

      return $.evolve({ photoError: "" }).run(ReadPhoto.make({ file }));
    }

    case "ReadPhoto":
      return edit({ photo: message.photo });
    case "FailedPhoto":
      return $.evolve({ photoError: "That photo couldn’t be read. Please try another." });
    case "StartedSync":
      return $.evolve({ syncFailed: false, syncMessage: "" }).run(Sync.make({ recipe: toDraft(recipe) }));
    case "Synced": {
      const { matched, unmatched, failed } = message.report;

      return edit({
        ingredients: message.recipe.ingredients.map((item, index) => ({
          ...item,
          run: ingredients[index].run,
          quantity: String(item.quantity),
        })),
      }).evolve({
        syncFailed: failed > 0,
        syncMessage: `${matched} linked · ${unmatched} need review · ${failed} failed. Existing links and exclusions were kept. Save recipe to keep these changes.`,
      });
    }

    case "FailedSync":
      return $.evolve({ syncFailed: true, syncMessage: message.error });
    case "RequestedImport":
      return recipe.source.trim()
        ? $.evolve({ importError: "" }).run(importRecipe(recipe.source.trim()))
        : $.model;
    case "Imported":
      return $.emit(
        Action.Opened({
          modal: {
            kind: "editor",
            expectedRevision: null,
            recipe: { ...message.recipe, category: message.recipe.category || recipe.category },
            warnings: message.warnings,
          },
        }),
      );
    case "FailedImport":
      return $.evolve({ importError: message.error });
    case "RequestedDelete":
      if ($.props.expectedRevision === null) return $.model;

      return $.props.meal
        ? $.emit(
            Action.DeletedMeal({
              id: $.props.meal.id,
              expectedRevision: $.props.expectedRevision,
              close: true,
            }),
          )
        : $.evolve({ confirmDelete: true });
    case "KeptRecipe":
      return $.evolve({ confirmDelete: false });
    case "ConfirmedDelete":
      return $.props.expectedRevision === null
        ? $.model
        : $.emit(Action.DeletedRecipe({ id: $.props.recipe.id, expectedRevision: $.props.expectedRevision }));
    case "Submitted": {
      const draft = toDraft(recipe);

      const trimmed = draft.ingredients.map((item) =>
        item.section === undefined ? item : { ...item, section: item.section.trim() },
      );

      return $.emit(
        Action.SubmittedRecipe({
          recipe: {
            ...draft,
            ingredients: ingredientSections(trimmed).flatMap(({ items }) => items.map(({ item }) => item)),
          },
          meal: meal && { ...meal, scale: Number(meal.scale) },
          expectedRevision: $.props.expectedRevision,
        }),
      );
    }
  }
});
