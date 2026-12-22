import { Context, Effect, Layer, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Query, UiSchema } from "effect/ui";
import { ApiError, ApiUnavailable, draft, explained, HouseholdClient, writeUnconfirmed } from "../api";
import { browserEvent, browserOperation, browserResponse } from "../browser-observability";
import {
  dateKey,
  GroceryId,
  GroceryItemSchema,
  HouseholdSchema,
  MatchReportSchema,
  MealSchema,
  RecipeId,
  RecipeSchema,
  SavedGrocerySchema,
  ShoppingListInputSchema,
} from "../domain";
import { BadRequestFailure, ShoppingAdditionResultSchema } from "../household-api";
import { applyShoppingEdit } from "./Optimistic";
import { Outcome, work } from "./Settlement";
import { Action, LocationState, OperationId, ShoppingEdit, type State } from "./State";
import { listName } from "./lists/format";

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

const Editor = Schema.Struct({
  entry: Schema.Number,
  editorGeneration: Schema.Number,
});

const queued = {
  operationId: OperationId,
  owner: Editor,
  sequence: Schema.Number,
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
    destination: Schema.optional(Schema.String),
  }),
  Schema.Struct({ ...queued, action: Mutation, extraListId: Schema.optional(Schema.String) }),
]);

const receipt = Schema.Struct({
  operationId: OperationId,
  path: Schema.String,
  close: Schema.Boolean,
  toast: Schema.String,
  dequeued: Schema.Number,
  written: Schema.Number,
  outcome: Outcome,
  status: Schema.optional(Schema.Number),
  error: Schema.String,
  report: Schema.optional(MatchReportSchema),
  additions: Schema.optional(ShoppingAdditionResultSchema),
  catalogOnly: Schema.optionalKey(Schema.Struct({ grocery: SavedGrocerySchema, listId: Schema.String })),
});

/** A receipt stays with its job only while a fresh household is still due. */
export const Pending = work(Job, receipt);

/** A GET covers only the writes already answered when it began, even on the render before Loaded. */
export const covers = (through: number) => (job: typeof Job.Type) => job.sequence <= through;

/** A draft replacement belongs to the editor that requested it, even across navigation. */
export const Recovery = Schema.Struct({
  operationId: OperationId,
  owner: Editor,
  id: Schema.optional(Schema.String),
});

/** Only the provider accepts I/O completions and browser notifications. */
export const Message = UiSchema.TaggedEnum({
  Dispatched: { action: Action },
  Loaded: {},
  LoadFailed: { error: Schema.String },
  Refreshed: {
    resume: Schema.optionalKey(Schema.Boolean),
    recovery: Schema.optionalKey(Recovery),
  },
  Written: { receipt },
  Visited: {
    route: LocationState,
    index: Schema.Number,
    action: Schema.Literals(["initial", "push", "replace", "pop"]),
  },
  Resumed: {},
  Resized: { mobileLayout: Schema.Boolean },
  DismissedNotice: {},
  Searched: { value: Schema.String },
});

/** What pages show before the first household arrives. */
export const emptyHousehold: State["data"] = {
  recipes: [],
  recipesAdded: [],
  meals: [],
  collections: [],
  groceries: [],
  shoppingLists: [],
  shoppingItems: [],
  shoppingOrder: null,
};

const Snapshot = Schema.Struct({ data: HouseholdSchema, through: Schema.Number });

/** Project the queue in issue order over the last read, including after a failed or older refresh. */
export function householdView(
  result: AsyncResult.AsyncResult<typeof Snapshot.Type, unknown>,
  pending: ReadonlyArray<typeof Pending.Type>,
) {
  const snapshot = Option.getOrUndefined(AsyncResult.value(result));

  if (!snapshot) return emptyHousehold;
  const { data, through } = snapshot;
  const covered = covers(through);
  let view = data;

  for (const { job, receipt } of pending) {
    if (covered(job)) continue;

    if ("edit" in job) view = applyShoppingEdit(view, job.edit, receipt?.additions);
    else if (receipt?.catalogOnly) {
      const { grocery, listId } = receipt.catalogOnly;
      view = {
        ...view,
        groceries: [...view.groceries.filter((item) => item.id !== grocery.id), grocery],
        shoppingLists: view.shoppingLists.filter((list) => list.id !== listId),
        shoppingItems: view.shoppingItems.filter((item) => item.listId !== listId),
      };
    }
  }

  return view;
}

/** The words shown when the household can't be read. */
export const loadError = (failure: ApiError | ApiUnavailable | undefined) =>
  failure?._tag === "ApiError"
    ? failure.message
    : "Household data couldn’t be loaded. Refresh to try loading it again.";

/**
 * Writes execute serially. Capture the last answered sequence when a GET starts, not when it returns.
 * Only the first read after a write reuses its telemetry ID; every later read still covers that sequence.
 */
export class LastWrite extends Context.Service<
  LastWrite,
  { operationId: string | undefined; through: number }
>()("Hearth/LastWrite") {
  static readonly layer = Layer.sync(LastWrite, () => ({ operationId: undefined, through: 0 }));
}

/**
 * The whole household, cached for every component that shows it. It refetches only when a write or a resume
 * invalidates it, so an open editor never sees a background read replace its base.
 */
export class HouseholdQuery extends Query.Service<HouseholdQuery>()("Hearth/Household", {
  success: Snapshot,
  error: Schema.Union([ApiError, ApiUnavailable]),
  staleTime: "Infinity",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const last = yield* LastWrite;
      const client = yield* HouseholdClient;
      let initial = true;

      return () =>
        Effect.gen(function* () {
          const first = initial;
          initial = false;
          const started = performance.now();
          const operationId = last.operationId ?? crypto.randomUUID();
          const through = last.through;
          last.operationId = undefined;

          // The raw response, so download and decode time are measured separately.
          const response = yield* explained(
            client.household.getHousehold({ responseMode: "response-only" }),
            { operationId, read: true },
          );

          const headers = new Headers(response.headers);

          const unreadable = (cause: Error) => {
            if (response.status < 300)
              browserEvent(
                "browser_household",
                {
                  operation: "household",
                  method: "GET",
                  status: response.status,
                  outcome: "error",
                  reason: "decode_error",
                  durationMs: performance.now() - started,
                  ...browserResponse(headers, operationId),
                },
                cause,
              );

            return new ApiUnavailable({ cause });
          };

          const body = yield* response.text.pipe(Effect.mapError(unreadable));
          const downloaded = performance.now();

          const data = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(HouseholdSchema))(body).pipe(
            Effect.mapError(unreadable),
          );

          const decoded = performance.now();
          requestAnimationFrame(() =>
            requestAnimationFrame(() =>
              browserEvent("browser_household", {
                outcome: "success",
                initial: first,
                durationMs: performance.now() - (first ? 0 : started),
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

          return { data, through };
        });
    }),
  );
}

/** Rereads the household; mapped with `Command.afterRefetch`, its message arrives once the new copy is in. */
export class Refresh extends Command.Service<Refresh>()("Hearth/Refresh", {
  invalidates: () => [HouseholdQuery],
}) {
  static readonly layer = this.toLayer(() => Effect.void);
}

type Client = HouseholdClient["Service"];

const grocery = draft(GroceryItemSchema);

const recipeDraft = draft(RecipeSchema);

const sameRecipe = Schema.toEquivalence(Schema.toEncoded(RecipeSchema));

const mealDraft = draft(MealSchema);

const listDraft = draft(ShoppingListInputSchema);

// The wire record has no revision on create. Only expectedRevision can be null.
function fields<T extends { readonly revision: string | null }>({ revision: _revision, ...record }: T) {
  return record;
}

// `path` labels the write for telemetry and conflict recovery; the client builds the real URL from the API.
function requestFor(job: typeof Job.Type) {
  const request = (
    path: string,
    call: (household: Client) => Effect.Effect<unknown, unknown>,
    toast = "",
    close = false,
  ) => ({ path, close, toast, call: (client: Client) => Effect.as(call(client), {}) });

  if ("edit" in job) {
    const { edit } = job;

    if (edit.kind === "order")
      return request(
        "shopping-order",
        (h) =>
          h.shopping.saveShoppingOrder({ payload: { ...edit.order, expectedRevision: edit.order.revision } }),
        "Store route saved",
      );
    const path = `shopping-lists/${encodeURIComponent(edit.listId)}/items`;
    const params = { listId: edit.listId };

    switch (edit.kind) {
      case "add":
        return {
          path,
          close: false,
          toast: "",
          call: (h: Client) =>
            Effect.map(
              h.shopping.addShoppingItems({ params, payload: { items: edit.items, includeItems: true } }),
              (additions) => ({ additions }),
            ),
        };
      case "remove":
        return request(path, (h) =>
          h.shopping.removeShoppingItems({ params, payload: { groceryIds: edit.groceryIds } }),
        );
      case "item":
        return request(`${path}/${encodeURIComponent(edit.groceryId)}`, (h) =>
          h.shopping.setShoppingItem({
            params: { ...params, groceryId: edit.groceryId },
            payload: {
              checked: edit.checked,
              packages: edit.packages,
              expectedPackages: edit.expectedPackages,
            },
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
      return {
        path: "groceries/match",
        close: false,
        toast: "",
        call: (h: Client) => Effect.map(h.groceries.matchGroceries(), ({ report }) => ({ report })),
      };
    case "SubmittedGrocery":
      return extraListId
        ? {
            path: "shopping-items",
            close: true,
            toast: `Added ${a.item.name}`,
            call: (h: Client) =>
              Effect.flatMap(grocery(fields(a.item)), (item) =>
                h.groceries
                  .saveGroceryToList({
                    payload: { ...item, listId: extraListId, expectedRevision: a.item.revision },
                  })
                  .pipe(
                    Effect.as({}),
                    Effect.catchIf(
                      (failure) => failure instanceof BadRequestFailure,
                      (failure) =>
                        failure.catalogOnly
                          ? Effect.succeed({
                              catalogOnly: { grocery: failure.catalogOnly, listId: extraListId },
                              toast: `Saved ${failure.catalogOnly.name} in Groceries only. The shopping list was deleted.`,
                              error: failure.error,
                            })
                          : Effect.fail(failure),
                    ),
                  ),
              ),
          }
        : request(
            "groceries",
            (h) =>
              Effect.flatMap(grocery(fields(a.item)), (item) =>
                h.groceries.saveGrocery({ payload: { ...item, expectedRevision: a.item.revision } }),
              ),
            "Grocery item saved",
            !a.nested,
          );
    case "DeletedGrocery":
      return request(
        `groceries/${encodeURIComponent(a.id)}`,
        (h) =>
          Effect.flatMap(draft(GroceryId)(a.id), (id) =>
            h.groceries.deleteGrocery({
              params: { id },
              payload: { expectedRevision: a.expectedRevision },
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
            payload: { ...fields(a.collection), expectedRevision: a.collection.revision },
          }),
        "Collection saved",
      );
    case "DeletedCollection":
      return request(
        `collections/${encodeURIComponent(a.id)}`,
        (h) =>
          h.collections.deleteCollection({
            params: { id: a.id },
            payload: { expectedRevision: a.expectedRevision },
          }),
        "Collection deleted; recipes kept",
      );
    case "SubmittedRecipe": {
      const { meal, recipe } = a;
      // Compare with the editor's original copy, never a later household refresh.
      const replacement = meal?.recipe && sameRecipe(meal.recipe, recipe) ? undefined : recipe;

      return meal
        ? request(
            "meals",
            (h) =>
              Effect.flatMap(mealDraft({ ...fields(meal), recipe: replacement }), (saved) =>
                h.meals.saveMeal({ payload: { ...saved, expectedRevision: meal.revision } }),
              ),
            "Meal saved",
            true,
          )
        : request(
            "recipes",
            (h) =>
              Effect.flatMap(recipeDraft(recipe), (saved) =>
                h.recipes.saveRecipe({ payload: { ...saved, expectedRevision: a.expectedRevision } }),
              ),
            a.expectedRevision === null
              ? "Recipe saved. Automatic grocery matches appear after refresh."
              : "Recipe saved to your collection",
            true,
          );
    }

    case "DeletedRecipe":
      return request(
        `recipes/${encodeURIComponent(a.id)}`,
        (h) =>
          Effect.flatMap(draft(RecipeId)(a.id), (id) =>
            h.recipes.deleteRecipe({
              params: { id },
              payload: { expectedRevision: a.expectedRevision },
            }),
          ),
        "Recipe deleted",
        true,
      );
    case "SubmittedMeal":
      return request(
        "meals",
        (h) =>
          Effect.flatMap(mealDraft(fields(a.meal)), (meal) =>
            h.meals.saveMeal({ payload: { ...meal, expectedRevision: a.meal.revision } }),
          ),
        "Meal plan updated",
        true,
      );
    case "DeletedMeal":
      return request(
        `meals/${encodeURIComponent(a.id)}`,
        (h) =>
          h.meals.deleteMeal({ params: { id: a.id }, payload: { expectedRevision: a.expectedRevision } }),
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
              Effect.flatMap(mealDraft(fields(meal)), (saved) =>
                h.meals.saveMeal({ payload: { ...saved, recipe, expectedRevision: a.expectedRevision } }),
              ),
            "Grocery item linked",
          )
        : request(
            "recipes",
            (h) => h.recipes.saveRecipe({ payload: { ...recipe, expectedRevision: a.expectedRevision } }),
            "Grocery item linked",
          );
    }

    case "SubmittedList":
      return request(
        "shopping-lists",
        (h) =>
          Effect.flatMap(listDraft(fields(a.list)), (list) =>
            h.shopping.saveShoppingList({ payload: { ...list, expectedRevision: a.list.revision } }),
          ),
        a.list.revision === null ? `Created ${listName(a.list)} list` : "List saved",
      );
    case "DeletedList":
      return request(
        `shopping-lists/${encodeURIComponent(a.list.id)}`,
        (h) =>
          h.shopping.deleteShoppingList({
            params: { listId: a.list.id },
            payload: { expectedRevision: a.list.revision },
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

/** A rejected write whose answer needs no reread: its run fails, so its optimistic patch drops at once. */
export class WriteRejected extends Schema.TaggedError<WriteRejected>()("WriteRejected", { receipt }) {}

/** Acknowledgement and refresh are distinct events: never retry an acknowledged mutation. */
export class Write extends Command.Service<Write>()("Hearth/Write", {
  args: { job: Job },
  success: Message,
  error: WriteRejected,
  mode: "queue",
  // A live patch defers refetch until the burst ends. Keep the snapshot authoritative: householdView
  // applies the edits once, even when the cache drops its patches after a failed read.
  optimistic: ({ job }) => ("edit" in job ? [HouseholdQuery.patch({}, (snapshot) => snapshot)] : []),
  invalidates: () => [HouseholdQuery],
}) {
  /** Sends field-level edits or the original editor revision through the household adapter. */
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const last = yield* LastWrite;
      const client = yield* HouseholdClient;

      return ({ job }: { readonly job: typeof Job.Type }) =>
        Effect.gen(function* () {
          const { path, call, close, toast } = requestFor(job);
          const { operationId } = job;
          const start = { path, close, toast, operationId, dequeued: performance.now() };

          // A conflict, a vanished record or a rejected item edit is answered from the household it changed.
          const rereads = (status: number | undefined) =>
            status === 409 || ("edit" in job ? status === 400 && job.edit.kind !== "order" : status === 404);

          return yield* explained(call(client), { operationId }).pipe(
            // Set once the server has answered and before the run ends, so only the refetch it invalidates
            // repeats it.
            Effect.ensuring(
              Effect.sync(() => {
                last.operationId = operationId;
                last.through = job.sequence;
              }),
            ),
            Effect.matchEffect({
              onSuccess: (feedback) =>
                Effect.succeed(
                  Message.Written({
                    receipt: {
                      ...start,
                      error: "",
                      ...feedback,
                      outcome: "accepted",
                      written: performance.now(),
                    },
                  }),
                ),
              onFailure: (failure) => {
                const status = failure._tag === "ApiError" ? failure.status : undefined;
                const uncertain = writeUnconfirmed(failure);

                const rejected: typeof receipt.Type = {
                  ...start,
                  outcome: uncertain ? "unknown" : "rejected",
                  written: performance.now(),
                  status,
                  error:
                    failure._tag === "ApiError"
                      ? failure.message
                      : "edit" in job
                        ? "Your shopping change couldn’t be confirmed. Refresh to check the current list before changing it again."
                        : "Your change couldn’t be confirmed. Refresh to check the current household before making it again.",
                };

                return uncertain || rereads(status)
                  ? Effect.succeed(Message.Written({ receipt: rejected }))
                  : Effect.fail(new WriteRejected({ receipt: rejected }));
              },
            }),
          );
        });
    }),
  );
}

/** Records one outcome after reconciliation, including time spent waiting behind earlier edits. */
export const RecordSave = Command.make(
  "RecordSave",
  { args: { job: Job, receipt, refreshFailed: Schema.Boolean } },
  ({ job, receipt: r, refreshFailed }) =>
    Effect.sync(() => {
      const common = {
        acknowledged: r.outcome === "accepted",
        durationMs: performance.now() - job.started,
        relatedOperationId: r.operationId,
      };

      const outcome = !common.acknowledged ? "error" : refreshFailed ? "saved_refresh_failed" : "success";

      if ("edit" in job)
        browserEvent("browser_shopping_save", {
          ...common,
          outcome,
          operation: job.edit.kind === "order" ? "shopping-order" : "shopping-lists",
          queueDepth: job.depth,
          queueMs: r.dequeued - job.started,
          writeMs: r.written - r.dequeued,
          refreshMs: common.acknowledged ? performance.now() - r.written : 0,
        });
      else browserEvent("browser_mutation", { ...common, outcome, operation: browserOperation(r.path) });
    }),
);
