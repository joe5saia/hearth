import { Effect, Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { api, ApiUnavailable, responseBody } from "../api";
import { browserEvent, browserOperation, browserResponse } from "../browser-observability";
import { dateKey, HouseholdSchema, MatchReportSchema } from "../domain";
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
        const response = yield* api("household", "GET", undefined, operationId);

        const body = yield* Effect.tryPromise({
          try: () => response.text(),
          catch: (cause) => new ApiUnavailable({ cause }),
        });

        const downloaded = performance.now();

        const data = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(HouseholdSchema))(body).pipe(
          Effect.tapError(() =>
            Effect.sync(() =>
              browserEvent("browser_household", {
                outcome: "error",
                reason: "decode_error",
                durationMs: performance.now() - started,
                ...browserResponse(response, operationId),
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
              ...browserResponse(response, operationId),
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

function requestFor(job: typeof Job.Type) {
  const request = (
    path: string,
    method: Parameters<typeof api>[1],
    body: Parameters<typeof api>[2],
    toast = "",
    close = false,
  ) => ({ path, method, body, toast, close });

  const remove = (
    path: string,
    record: { id: string; revision?: string | undefined },
    toast: string,
    close = true,
  ) =>
    request(
      `${path}/${encodeURIComponent(record.id)}`,
      "DELETE",
      { expectedRevision: record.revision ?? null },
      toast,
      close,
    );

  if ("edit" in job) {
    const { edit } = job;

    if (edit.kind === "order") return request("shopping-order", "PUT", edit.order, "Store route saved");
    const path = `shopping-lists/${encodeURIComponent(edit.listId)}/items`;

    switch (edit.kind) {
      case "add":
        return request(path, "POST", { items: edit.items });
      case "remove":
        return request(path, "DELETE", { groceryIds: edit.groceryIds });
      case "item":
        return request(`${path}/${encodeURIComponent(edit.groceryId)}`, "PATCH", {
          checked: edit.checked,
          packages: edit.packages,
        });
    }
  }

  const { action: a, extraListId } = job;

  switch (a._tag) {
    case "RequestedSample":
      return request(`demo?today=${dateKey(new Date())}`, "POST", undefined, "Your sample week is ready");
    case "RequestedMatch":
      return request("groceries/match", "POST", undefined);
    case "SubmittedGrocery":
      return extraListId
        ? request("shopping-items", "PUT", { ...a.item, listId: extraListId }, `Added ${a.item.name}`, true)
        : request("groceries", "PUT", a.item, "Grocery item saved", !a.nested);
    case "DeletedGrocery":
      return remove("groceries", a.item, "Grocery item deleted");
    case "SubmittedCollection":
      return request("collections", "PUT", a.collection, "Collection saved");
    case "DeletedCollection":
      return remove("collections", a.collection, "Collection deleted; recipes kept", false);
    case "SubmittedRecipe":
      return a.meal
        ? request("meals", "PUT", { ...a.meal, recipe: a.recipe }, "Meal saved", true)
        : request(
            "recipes",
            "PUT",
            a.recipe,
            a.isNew
              ? "Recipe saved. Automatic grocery matches appear after refresh."
              : "Recipe saved to your collection",
            true,
          );
    case "DeletedRecipe":
      return remove("recipes", a.recipe, "Recipe deleted");
    case "SubmittedMeal":
      return request("meals", "PUT", a.meal, "Meal plan updated", true);
    case "DeletedMeal":
      return remove("meals", a.meal, "Meal removed", a.close);
    case "SubmittedNote":
      return request(
        `meals/${encodeURIComponent(a.meal.id)}`,
        "PATCH",
        { note: a.note, expectedNote: a.expectedNote },
        "Meal note saved",
      );
    case "LinkedGrocery": {
      const ingredients = a.recipe.ingredients.map((item, index) =>
        index === a.index ? { ...item, groceryItemId: a.id, grocerySuggestions: undefined } : item,
      );

      const recipe = { ...a.recipe, ingredients };

      return a.meal
        ? request("meals", "PUT", { ...a.meal, recipe }, "Grocery item linked")
        : request("recipes", "PUT", recipe, "Grocery item linked");
    }

    case "SubmittedList":
      return request(
        "shopping-lists",
        "PUT",
        a.list,
        a.list.revision ? "List saved" : `Created ${listName(a.list)} list`,
      );
    case "DeletedList":
      return remove("shopping-lists", a.list, `Deleted ${listName(a.list)} list`, false);
    case "RenamedAisle":
      return request("shopping-aisles", "PUT", { from: a.from, to: a.to }, "Aisle renamed");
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
        const { path, method, body, close, toast } = requestFor(job);
        const operationId = crypto.randomUUID();
        const start = { path, close, toast, operationId, dequeued: performance.now() };

        return yield* api(path, method, body, operationId).pipe(
          Effect.flatMap((response) =>
            job.action._tag === "RequestedMatch"
              ? responseBody(Schema.Struct({ report: MatchReportSchema }))(response).pipe(
                  Effect.map(({ report }) => report),
                )
              : Effect.succeed(undefined),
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
