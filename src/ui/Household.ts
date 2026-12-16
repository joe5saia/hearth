import { Effect, Predicate, Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { api, ApiUnavailable, draft } from "../api";
import { browserEvent, browserOperation, browserResponse } from "../browser-observability";
import {
  dateKey,
  GroceryItemSchema,
  HouseholdSchema,
  MatchReportSchema,
  MealSchema,
  RecipeSchema,
  ShoppingListSchema,
} from "../domain";
import { Action, LocationState, ShoppingEdit } from "./State";
import { listName } from "./lists/format";

const id = Schema.TemplateLiteral([
  Schema.String,
  "-",
  Schema.String,
  "-",
  Schema.String,
  "-",
  Schema.String,
  "-",
  Schema.String,
]);

/** Shopping taps that become an optimistic edit before they are written. */
const ShoppingAction = Schema.Union([
  Action.cases.Undid,
  Action.cases.Reordered,
  Action.cases.ChangedPackages,
  Action.cases.ToggledChecked,
  Action.cases.RemovedFromList,
  Action.cases.AddedToList,
  Action.cases.AddedExisting,
  Action.cases.AddedFromMeals,
  Action.cases.CarriedOver,
]).pipe(Schema.toTaggedUnion("_tag"));

/** Actions that write one household request without an optimistic edit. */
const Mutation = Schema.Union([
  Action.cases.RequestedSample,
  Action.cases.RequestedMatch,
  Action.cases.SubmittedGrocery,
  Action.cases.DeletedGrocery,
  Action.cases.SubmittedCollection,
  Action.cases.DeletedCollection,
  Action.cases.SubmittedRecipe,
  Action.cases.DeletedRecipe,
  Action.cases.SubmittedMeal,
  Action.cases.DeletedMeal,
  Action.cases.SubmittedNote,
  Action.cases.LinkedGrocery,
  Action.cases.SubmittedList,
  Action.cases.DeletedList,
  Action.cases.RenamedAisle,
]);

/** A shopping tap that becomes an optimistic edit. */
export type ShoppingAction = typeof ShoppingAction.Type;

/** Every action the provider queues as a write. */
export const Change = Schema.Union([ShoppingAction, Mutation]).pipe(Schema.toTaggedUnion("_tag"));

/** Shopping taps are written as optimistic edits; every other change is a plain mutation. */
export const isShoppingAction = Change.isAnyOf(ShoppingAction.discriminants);

const queued = {
  entry: Schema.Number,
  depth: Schema.Number,
  started: Schema.Number,
};

/**
 * An optimistic edit stays pending through read-back, so navigation cannot change the target list.
 * A job without an edit always carries a mutation, so every job maps to exactly one request.
 */
export const Job = Schema.Union([
  Schema.Struct({
    ...queued,
    action: ShoppingAction,
    edit: ShoppingEdit,
    notice: Schema.optional(Schema.String),
  }),
  Schema.Struct({ ...queued, action: Mutation, extraListId: Schema.optional(Schema.String) }),
]);

const receipt = Schema.Struct({
  operationId: id,
  path: Schema.String,
  close: Schema.Boolean,
  toast: Schema.String,
  dequeued: Schema.Number,
  written: Schema.Number,
  acknowledged: Schema.Boolean,
  status: Schema.optional(Schema.Number),
  error: Schema.String,
  report: Schema.optional(MatchReportSchema),
});

const read = Schema.Struct({
  sequence: Schema.Number,
  epoch: Schema.Number,
  revision: Schema.Number,
  initial: Schema.Boolean,
  resume: Schema.optionalKey(Schema.Boolean),
  receipt: Schema.optionalKey(receipt),
  recovery: Schema.optionalKey(Schema.Struct({ entry: Schema.Number, id: Schema.optional(Schema.String) })),
});

/** Only the provider accepts I/O completions and browser notifications. */
export const Message = UiSchema.TaggedEnum({
  Dispatched: { action: Action },
  Read: { read, data: Schema.optional(HouseholdSchema), error: Schema.String },
  Written: { receipt },
  Visited: {
    route: LocationState,
    index: Schema.Number,
    action: Schema.Literals(["initial", "push", "replace", "pop"]),
  },
  Resumed: {},
  Resized: { mobileLayout: Schema.Boolean },
  ExpiredToast: {},
  ExpiredUndo: {},
  Searched: { value: Schema.String },
});

/** Reads can overlap; the provider checks the issuing sequence and epoch before publishing. */
export class Load extends Command.Service<Load>()("Hearth/Load", { args: read.fields, success: Message }) {
  /** Keep the operation ID of a write on its follow-up read for request correlation. */
  static readonly layer = this.toLayer(
    Effect.succeed((request) =>
      Effect.gen(function* () {
        const started = performance.now();
        const operationId = request.receipt?.operationId ?? crypto.randomUUID();

        // The raw response, so download and decode time are measured separately.
        const response = yield* api((h) => h.household.getHousehold({ responseMode: "response-only" }), {
          operationId,
          read: true,
        });

        const body = yield* response.text.pipe(Effect.mapError((cause) => new ApiUnavailable({ cause })));
        const headers = new Headers(response.headers);

        const downloaded = performance.now();

        const data = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(HouseholdSchema))(body).pipe(
          Effect.tapError(() =>
            Effect.sync(() =>
              browserEvent("browser_household", {
                outcome: "error",
                reason: "decode_error",
                durationMs: performance.now() - started,
                ...browserResponse(headers, operationId),
              }),
            ),
          ),
        );

        const decoded = performance.now();
        requestAnimationFrame(() =>
          requestAnimationFrame(() =>
            browserEvent("browser_household", {
              outcome: "success",
              initial: request.initial,
              durationMs: performance.now() - (request.initial ? 0 : started),
              downloadMs: downloaded - started,
              decodeMs: decoded - downloaded,
              bytes: new TextEncoder().encode(body).byteLength,
              recipes: data.recipes.length,
              meals: data.meals.length,
              groceries: data.groceries.length,
              ...browserResponse(headers, operationId),
            }),
          ),
        );

        return Message.Read({ read: request, data, error: "" });
      }).pipe(
        Effect.catch((failure) =>
          Effect.succeed(
            Message.Read({
              read: request,
              error:
                failure._tag === "ApiError"
                  ? failure.message
                  : "Household data couldn’t be loaded. Refresh to try loading it again.",
            }),
          ),
        ),
      ),
    ),
  );
}

type Client = Parameters<Parameters<typeof api>[0]>[0];

const grocery = draft(GroceryItemSchema);

const recipeDraft = draft(RecipeSchema);

const mealDraft = draft(MealSchema);

const listDraft = draft(ShoppingListSchema);

// `path` labels the write for telemetry and conflict recovery; the client builds the real URL from the API.
function requestFor(job: typeof Job.Type) {
  const request = (
    path: string,
    call: (household: Client) => Effect.Effect<unknown, unknown>,
    toast = "",
    close = false,
  ) => ({ path, call, toast, close });

  const guard = (record: { readonly revision?: string | undefined }) => record.revision ?? null;

  if ("edit" in job) {
    const { edit } = job;

    if (edit.kind === "order")
      return request(
        "shopping-order",
        (h) =>
          h.shopping.saveShoppingOrder({ payload: { ...edit.order, expectedRevision: guard(edit.order) } }),
        "Store route saved",
      );
    const path = `shopping-lists/${encodeURIComponent(edit.listId)}/items`;
    const params = { listId: edit.listId };

    switch (edit.kind) {
      case "add":
        return request(path, (h) => h.shopping.addShoppingItems({ params, payload: { items: edit.items } }));
      case "remove":
        return request(path, (h) =>
          h.shopping.removeShoppingItems({ params, payload: { groceryIds: edit.groceryIds } }),
        );
      case "item":
        return request(`${path}/${encodeURIComponent(edit.groceryId)}`, (h) =>
          h.shopping.setShoppingItem({
            params: { ...params, groceryId: edit.groceryId },
            payload: { checked: edit.checked, packages: edit.packages },
          }),
        );
    }
  }

  const { action: a, extraListId } = job;

  switch (a._tag) {
    case "RequestedSample":
      return request(
        "demo",
        (h) => h.household.addSample({ query: { today: dateKey(new Date()) } }),
        "Your sample week is ready",
      );
    case "RequestedMatch":
      return request("groceries/match", (h) => h.groceries.matchGroceries());
    case "SubmittedGrocery":
      return extraListId
        ? request(
            "shopping-items",
            (h) =>
              Effect.flatMap(grocery(a.item), (item) =>
                h.groceries.saveGroceryToList({
                  payload: { ...item, listId: extraListId, expectedRevision: guard(item) },
                }),
              ),
            `Added ${a.item.name}`,
            true,
          )
        : request(
            "groceries",
            (h) =>
              Effect.flatMap(grocery(a.item), (item) =>
                h.groceries.saveGrocery({ payload: { ...item, expectedRevision: guard(item) } }),
              ),
            "Grocery item saved",
            !a.nested,
          );
    case "DeletedGrocery":
      return request(
        `groceries/${encodeURIComponent(a.item.id)}`,
        (h) =>
          Effect.flatMap(grocery(a.item), (item) =>
            h.groceries.deleteGrocery({
              params: { id: item.id },
              payload: { expectedRevision: guard(item) },
            }),
          ),
        "Grocery item deleted",
        true,
      );
    case "SubmittedCollection":
      return request(
        "collections",
        (h) =>
          h.collections.saveCollection({
            payload: { ...a.collection, expectedRevision: guard(a.collection) },
          }),
        "Collection saved",
      );
    case "DeletedCollection":
      return request(
        `collections/${encodeURIComponent(a.collection.id)}`,
        (h) =>
          h.collections.deleteCollection({
            params: { id: a.collection.id },
            payload: { expectedRevision: guard(a.collection) },
          }),
        "Collection deleted; recipes kept",
      );
    case "SubmittedRecipe": {
      const { meal, recipe } = a;

      return meal
        ? request(
            "meals",
            (h) =>
              Effect.flatMap(mealDraft({ ...meal, recipe }), (saved) =>
                h.meals.saveMeal({ payload: { ...saved, expectedRevision: guard(saved) } }),
              ),
            "Meal saved",
            true,
          )
        : request(
            "recipes",
            (h) =>
              Effect.flatMap(recipeDraft(recipe), (saved) =>
                h.recipes.saveRecipe({ payload: { ...saved, expectedRevision: guard(saved) } }),
              ),
            a.isNew
              ? "Recipe saved. Automatic grocery matches appear after refresh."
              : "Recipe saved to your collection",
            true,
          );
    }

    case "DeletedRecipe":
      return request(
        `recipes/${encodeURIComponent(a.recipe.id)}`,
        (h) =>
          Effect.flatMap(recipeDraft(a.recipe), (recipe) =>
            h.recipes.deleteRecipe({
              params: { id: recipe.id },
              payload: { expectedRevision: guard(recipe) },
            }),
          ),
        "Recipe deleted",
        true,
      );
    case "SubmittedMeal":
      return request(
        "meals",
        (h) =>
          Effect.flatMap(mealDraft(a.meal), (meal) =>
            h.meals.saveMeal({ payload: { ...meal, expectedRevision: guard(meal) } }),
          ),
        "Meal plan updated",
        true,
      );
    case "DeletedMeal":
      return request(
        `meals/${encodeURIComponent(a.meal.id)}`,
        (h) =>
          h.meals.deleteMeal({ params: { id: a.meal.id }, payload: { expectedRevision: guard(a.meal) } }),
        "Meal removed",
        a.close,
      );
    case "SubmittedNote":
      return request(
        `meals/${encodeURIComponent(a.meal.id)}`,
        (h) =>
          h.meals.saveMealNote({
            params: { id: a.meal.id },
            payload: { note: a.note, expectedNote: a.expectedNote },
          }),
        "Meal note saved",
      );
    case "LinkedGrocery": {
      const { meal } = a;

      const ingredients = a.recipe.ingredients.map((item, index) =>
        index === a.index ? { ...item, groceryItemId: a.id, grocerySuggestions: undefined } : item,
      );

      const recipe = { ...a.recipe, ingredients };

      return meal
        ? request(
            "meals",
            (h) =>
              Effect.flatMap(mealDraft(meal), (saved) =>
                h.meals.saveMeal({ payload: { ...saved, recipe, expectedRevision: guard(saved) } }),
              ),
            "Grocery item linked",
          )
        : request(
            "recipes",
            (h) => h.recipes.saveRecipe({ payload: { ...recipe, expectedRevision: guard(recipe) } }),
            "Grocery item linked",
          );
    }

    case "SubmittedList":
      return request(
        "shopping-lists",
        (h) =>
          Effect.flatMap(listDraft(a.list), (list) =>
            h.shopping.saveShoppingList({ payload: { ...list, expectedRevision: guard(list) } }),
          ),
        a.list.revision ? "List saved" : `Created ${listName(a.list)} list`,
      );
    case "DeletedList":
      return request(
        `shopping-lists/${encodeURIComponent(a.list.id)}`,
        (h) =>
          h.shopping.deleteShoppingList({
            params: { listId: a.list.id },
            payload: { expectedRevision: guard(a.list) },
          }),
        `Deleted ${listName(a.list)} list`,
      );
    case "RenamedAisle":
      return request(
        "shopping-aisles",
        (h) => h.groceries.renameAisle({ payload: { from: a.from, to: a.to } }),
        "Aisle renamed",
      );
  }
}

/** Acknowledgement and refresh are distinct events: never retry an acknowledged mutation. */
export class Write extends Command.Service<Write>()("Hearth/Write", {
  args: { job: Job },
  success: Message,
  mode: "queue",
}) {
  /** Sends field-level edits or the original editor revision through the household adapter. */
  static readonly layer = this.toLayer(
    Effect.succeed(({ job }) =>
      Effect.gen(function* () {
        const { path, call, close, toast } = requestFor(job);
        const operationId = crypto.randomUUID();
        const start = { path, close, toast, operationId, dequeued: performance.now() };

        return yield* api(call, { operationId }).pipe(
          Effect.map((result) =>
            Predicate.hasProperty(result, "report") && Schema.is(MatchReportSchema)(result.report)
              ? result.report
              : undefined,
          ),
          Effect.match({
            onSuccess: (report) =>
              Message.Written({
                receipt: { ...start, acknowledged: true, written: performance.now(), error: "", report },
              }),
            onFailure: (failure) =>
              Message.Written({
                receipt: {
                  ...start,
                  acknowledged: false,
                  written: performance.now(),
                  status: failure._tag === "ApiError" ? failure.status : undefined,
                  error:
                    failure._tag === "ApiError"
                      ? failure.message
                      : "edit" in job
                        ? "Your shopping change couldn’t be confirmed. Refresh to check the current list before changing it again."
                        : "Your change couldn’t be confirmed. Refresh to check the current household before making it again.",
                },
              }),
          }),
        );
      }),
    ),
  );
}

/** Records one outcome after reconciliation, including time spent waiting behind earlier edits. */
export const RecordSave = Command.make(
  "RecordSave",
  { args: { job: Job, receipt, refreshFailed: Schema.Boolean } },
  ({ job, receipt: r, refreshFailed }) =>
    Effect.sync(() => {
      const common = {
        acknowledged: r.acknowledged,
        durationMs: performance.now() - job.started,
        relatedOperationId: r.operationId,
      };

      const outcome = !r.acknowledged ? "error" : refreshFailed ? "saved_refresh_failed" : "success";

      if ("edit" in job)
        browserEvent("browser_shopping_save", {
          ...common,
          outcome,
          operation: job.edit.kind === "order" ? "shopping-order" : "shopping-lists",
          queueDepth: job.depth,
          queueMs: r.dequeued - job.started,
          writeMs: r.written - r.dequeued,
          refreshMs: r.acknowledged ? performance.now() - r.written : 0,
        });
      else browserEvent("browser_mutation", { ...common, outcome, operation: browserOperation(r.path) });
    }),
);
