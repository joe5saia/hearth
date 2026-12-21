import { Record, Schema } from "effect";
import { UiSchema } from "effect/ui";
import type { Html } from "effect/ui/html";
import {
  CollectionSchema,
  DateSchema,
  ExpectedRevisionSchema,
  GroceryId,
  GroceryItemSchema,
  HouseholdSchema,
  MatchReportSchema,
  MealSchema,
  PackageCountSchema,
  RecipeSchema,
  ShoppingAdditionsSchema,
  ShoppingItemPatchSchema,
  ShoppingListItemSchema,
  ShoppingListSchema,
  SavedGrocerySchema,
  SavedShoppingOrderSchema,
  SavedRecipeSchema,
  defaultShoppingList,
} from "../domain";
import { FeedbackInputSchema } from "../feedback-contract";
import { LocationState } from "../navigation";

export { LocationState, Routes } from "../navigation";

const { page, mode, sort, list: text, collection, search, week, ...detail } = LocationState.fields;

const recipeDraft = Schema.toEncoded(RecipeSchema);

/** A creation is explicit. A missing guard must never turn an edit into an insert. */
export const groceryDraft = Schema.toEncoded(
  Schema.Struct({ ...GroceryItemSchema.fields, revision: ExpectedRevisionSchema }),
);

/** Meal drafts keep the revision of the whole meal, independent of private recipe metadata. */
export const mealDraft = Schema.toEncoded(
  Schema.Struct({ ...MealSchema.fields, revision: ExpectedRevisionSchema }),
);

const listDraft = Schema.toEncoded(
  Schema.Struct({ ...ShoppingListSchema.fields, revision: ExpectedRevisionSchema }),
);

/** A new collection starts with a blank name. */
export const collectionDraft = Schema.Struct({
  ...CollectionSchema.fields,
  name: Schema.String,
  revision: ExpectedRevisionSchema,
});

const modal = Schema.Union([
  Schema.Struct({
    kind: Schema.Literals(["collections", "shopping-lists", "chatgpt", "import"]),
  }),
  Schema.Struct({ kind: Schema.Literal("shopping-recipes"), list: ShoppingListSchema }),
  Schema.Struct({ kind: Schema.Literal("feedback"), context: FeedbackInputSchema.fields.context }),
  Schema.Struct({
    kind: Schema.Literal("grocery"),
    item: groceryDraft,
    addToList: Schema.optionalKey(ShoppingListSchema.fields.id),
  }),
  Schema.Struct({ kind: Schema.Literal("collection"), collection: collectionDraft }),
  Schema.Struct({ kind: Schema.Literal("meal"), meal: mealDraft }),
  Schema.Struct({
    kind: Schema.Literal("recipe"),
    recipe: SavedRecipeSchema,
    meal: Schema.optionalKey(Schema.Never),
    returnToMeal: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({
    kind: Schema.Literal("recipe"),
    recipe: RecipeSchema,
    meal: mealDraft,
    returnToMeal: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("editor"),
    recipe: recipeDraft,
    meal: Schema.optional(mealDraft),
    expectedRevision: ExpectedRevisionSchema,
    warnings: Schema.optional(Schema.Array(Schema.String)),
  }),
]);

/** A dialog owns a draft based on the revision that was opened. */
export type Modal = typeof modal.Type;

/** Queued changes are scoped to the chosen list except for the household-wide store order. */
export const ShoppingEdit = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("order"), order: SavedShoppingOrderSchema }),
  Schema.Struct({
    kind: Schema.Literal("item"),
    listId: Schema.String,
    groceryId: GroceryId,
    ...ShoppingItemPatchSchema.fields,
  }),
  Schema.Struct({ kind: Schema.Literal("add"), listId: Schema.String, items: ShoppingAdditionsSchema }),
  Schema.Struct({
    kind: Schema.Literal("remove"),
    listId: Schema.String,
    groceryIds: Schema.Array(GroceryId),
  }),
]);

/** An editor can claim its own submission before handing it to the queue. */
export const OperationId = Schema.String.check(Schema.isUUID(4));

const deletion = { id: Schema.String, expectedRevision: Schema.NonEmptyString };

/** Messages from either family to the same household provider. */
export const Action = UiSchema.TaggedEnum({
  Navigated: { page },
  ChangedRoute: {
    patch: Schema.Struct({
      ...detail,
      list: text,
      page: Schema.optionalKey(page),
      mode: Schema.optionalKey(mode),
      sort: Schema.optionalKey(sort),
      search: Schema.optionalKey(search),
      collection: Schema.optionalKey(collection),
      week: Schema.optionalKey(week),
    }),
    replace: Schema.optionalKey(Schema.Boolean),
  },
  Opened: { modal },
  Closed: {},
  Recovered: {},
  Retried: {},
  RequestedSample: {},
  RequestedFeedback: {},
  StartedMeal: { date: text, recipeId: Schema.optional(Schema.NullOr(Schema.String)) },
  StartedRecipe: {},
  Jumped: { date: DateSchema },
  SubmittedMeal: { meal: mealDraft },
  DeletedMeal: { ...deletion, close: Schema.Boolean },
  SubmittedNote: {
    operationId: OperationId,
    meal: mealDraft,
    note: Schema.String,
    expectedNote: Schema.String,
  },
  SubmittedRecipe: {
    recipe: recipeDraft,
    meal: Schema.optional(mealDraft),
    expectedRevision: ExpectedRevisionSchema,
  },
  DeletedRecipe: deletion,
  LinkedGrocery: {
    recipe: RecipeSchema,
    expectedRevision: Schema.NonEmptyString,
    meal: Schema.optional(mealDraft),
    index: Schema.Number,
    id: GroceryId,
  },
  SubmittedCollection: { collection: collectionDraft },
  DeletedCollection: deletion,
  SubmittedGrocery: {
    item: groceryDraft,
    nested: Schema.optionalKey(Schema.Boolean),
    operationId: OperationId,
  },
  DeletedGrocery: deletion,
  RecoveredGrocery: { id: Schema.String, operationId: OperationId },
  RequestedMatch: { operationId: OperationId },
  EditedExtra: { value: Schema.String },
  AddedExisting: { item: GroceryItemSchema },
  SubmittedList: { list: listDraft, operationId: OperationId },
  DeletedList: { list: ShoppingListSchema, operationId: OperationId },
  OpenedList: { id: Schema.String },
  CarriedOver: { from: ShoppingListSchema, groceryIds: Schema.Array(GroceryId) },
  AddedFromMeals: { list: ShoppingListSchema, additions: ShoppingAdditionsSchema },
  AddedToList: { item: GroceryItemSchema },
  RemovedFromList: { entry: ShoppingListItemSchema, name: Schema.String },
  ToggledChecked: { id: GroceryId },
  ChangedPackages: {
    list: ShoppingListSchema,
    id: GroceryId,
    packages: PackageCountSchema,
    expectedPackages: PackageCountSchema,
    operationId: OperationId,
  },
  Reordered: { order: SavedShoppingOrderSchema },
  RenamedAisle: { from: Schema.String, to: Schema.String, operationId: OperationId },
  Undid: {},
});

/** Household actions are also the event channel for form components. */
export type Action = typeof Action.Type;

/** Stateless page views return actions through the root's builder. */
export type Builder = Html.H<Action>;

/** Public household state; a new result object identifies each completed form operation. */
export const State = Schema.Struct({
  device: Schema.Literals(["desktop", "touch"]),
  mobileLayout: Schema.Boolean,
  route: LocationState,
  data: Schema.Struct({ ...HouseholdSchema.fields, shoppingOrder: Schema.NullOr(SavedShoppingOrderSchema) }),
  loaded: Schema.Boolean,
  busy: Schema.Boolean,
  modal: Schema.NullOr(modal),
  editorGeneration: Schema.Number,
  conflictPath: Schema.String,
  error: Schema.String,
  toast: Schema.String,
  undo: Schema.NullOr(Schema.Struct({ message: Schema.String, edit: ShoppingEdit })),
  extra: Schema.String,
  shoppingPending: Schema.Number,
  /** Inline shopping can finish in the same render as a blocking form submission. */
  inlineResult: Schema.NullOr(
    Schema.Struct({ operationId: OperationId, sequence: Schema.Number, ok: Schema.Boolean }),
  ),
  debouncedBuilderSearch: Schema.String,
  jump: Schema.NullOr(Schema.Struct({ date: DateSchema, sequence: Schema.Number })),
  /** A request, by sequence, to put focus back on a control once a dialog has gone. */
  focus: Schema.NullOr(
    Schema.Struct({ target: Schema.Literals(["extra", "options"]), sequence: Schema.Number }),
  ),
  result: Schema.NullOr(
    Schema.Struct({
      action: Schema.Literals(Record.keys(Action.cases)),
      ok: Schema.Boolean,
      report: Schema.optional(MatchReportSchema),
      grocery: Schema.optional(SavedGrocerySchema),
      operationId: OperationId,
    }),
  ),
});

/** Snapshot shared by the two page families. */
export type State = typeof State.Type;

/** An unknown or deleted list falls back to today's default. */
export function currentList({ data, route }: Pick<State, "data" | "route">) {
  return data.shoppingLists.find((list) => list.id === route.list) ?? defaultShoppingList(data.shoppingLists);
}

/** Aisle suggestions are unique, sorted naturally and exclude blanks. */
export function aisles({ data }: State) {
  return [...new Set(data.groceries.map((item) => item.aisle.trim()).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true }),
  );
}
