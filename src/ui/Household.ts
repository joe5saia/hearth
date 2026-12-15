import { Effect, Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { api, ApiError } from "../api";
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

/** An optimistic edit stays pending through read-back, so navigation cannot change the target list. */
export const Job = Schema.Struct({
  action: Action,
  entry: Schema.Number,
  edit: Schema.optional(ShoppingEdit),
  extraListId: Schema.optional(Schema.String),
  notice: Schema.optional(Schema.String),
  depth: Schema.Number,
  started: Schema.Number,
});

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
      Effect.promise(async () => {
        const started = performance.now();
        const operationId = request.receipt?.operationId ?? crypto.randomUUID();

        try {
          const response = await api("household", "GET", undefined, operationId);
          const body = await response.text();
          const downloaded = performance.now();
          let data: typeof HouseholdSchema.Type;

          try {
            data = Schema.decodeUnknownSync(HouseholdSchema)(JSON.parse(body));
          } catch (failure) {
            browserEvent("browser_household", {
              outcome: "error",
              reason: "decode_error",
              durationMs: performance.now() - started,
              ...browserResponse(response, operationId),
            });
            throw failure;
          }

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
        } catch (failure) {
          return Message.Read({
            read: request,
            error:
              failure instanceof ApiError
                ? failure.message
                : "Household data couldn’t be loaded. Refresh to try loading it again.",
          });
        }
      }),
    ),
  );
}

function requestFor({ action: a, edit, extraListId }: typeof Job.Type) {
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

  if (edit) {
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
    default:
      throw new Error(`Not a household mutation: ${a._tag}`);
  }
}

/** Acknowledgement and refresh are distinct events: never retry an acknowledged mutation. */
export class Write extends Command.Service<Write>()("Hearth/Write", {
  args: Job.fields,
  success: Message,
  mode: "queue",
}) {
  /** Sends field-level edits or the original editor revision through the household adapter. */
  static readonly layer = this.toLayer(
    Effect.succeed((job) =>
      Effect.promise(async () => {
        const { path, method, body, close, toast } = requestFor(job);
        const operationId = crypto.randomUUID();
        const start = { path, close, toast, operationId, dequeued: performance.now() };

        try {
          const response = await api(path, method, body, operationId);

          const report =
            job.action._tag === "RequestedMatch"
              ? Schema.decodeUnknownSync(Schema.Struct({ report: MatchReportSchema }))(await response.json())
                  .report
              : undefined;

          return Message.Written({
            receipt: { ...start, acknowledged: true, written: performance.now(), error: "", report },
          });
        } catch (failure) {
          const error =
            failure instanceof ApiError
              ? failure.message
              : job.edit
                ? "Your shopping change couldn’t be confirmed. Refresh to check the current list before changing it again."
                : "Your change couldn’t be confirmed. Refresh to check the current household before making it again.";

          const status =
            failure instanceof ApiError && Schema.is(Schema.Number)(failure.cause)
              ? failure.cause
              : undefined;

          return Message.Written({
            receipt: { ...start, acknowledged: false, written: performance.now(), error, status },
          });
        }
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

      if (job.edit)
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
