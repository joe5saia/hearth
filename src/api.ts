import { Effect, Option, Schema } from "effect";
import { browserEvent, browserOperation, browserResponse } from "./browser-observability";
import {
  type Collection,
  type MealDraft,
  type RecipeDraft,
  type GroceryDraft,
  type GroceryId,
  type ShoppingAddition,
  type ShoppingListSchema,
  type ShoppingOrder,
} from "./domain";
import type { NewTicketMessageSchema, NewTicketSchema } from "./tickets-contract";

/** A household request the server answered with a failure; `message` is safe to show and `status` drives recovery. */
export class ApiError extends Schema.TaggedError<ApiError>()("ApiError", {
  message: Schema.String,
  status: Schema.Number,
}) {}

/** The request or its response body never arrived, so a write may or may not have committed. */
export class ApiUnavailable extends Schema.TaggedError<ApiUnavailable>()("ApiUnavailable", {
  cause: Schema.Defect(),
}) {}

const failureBody = Schema.Struct({ error: Schema.String });

const guardedPaths = [
  "recipes",
  "meals",
  "groceries",
  "shopping-items",
  "collections",
  "shopping-lists",
  "shopping-order",
];

/** Sends one household API request with telemetry; a non-2xx response fails with displayable `ApiError` text. */
export const api = Effect.fn("api.request")(function* (
  path: string,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" = "GET",
  body?:
    | RecipeDraft
    | Collection
    | MealDraft
    | GroceryDraft
    | ShoppingOrder
    | { url: string }
    | (GroceryDraft & { listId: string })
    | typeof ShoppingListSchema.Encoded
    | { items: readonly ShoppingAddition[] }
    | { groceryIds: readonly GroceryId[] }
    | { checked?: 0 | 1 | undefined; packages?: number | undefined }
    | { from: string; to: string }
    | { expectedRevision: string | null }
    | { note: string; expectedNote: string }
    | { checked: 0 | 1 }
    | typeof NewTicketSchema.Encoded
    | typeof NewTicketMessageSchema.Encoded,
  relatedOperationId?: string,
) {
  // Each run gets its own ID, even when one Effect value is reused for repeated requests.
  const operationId = relatedOperationId ?? crypto.randomUUID();
  const started = performance.now();

  const init: RequestInit = {
    method,
    // Marks a client that keeps ingredient sections; the server stops older tabs from dropping them.
    headers: {
      "Content-Type": "application/json",
      "X-Hearth-Operation-Id": operationId,
      "X-Hearth-Ingredient-Sections": "1",
    },
  };

  if (body && method !== "GET") {
    // The token belongs to the draft being saved, never to a newer background refresh.
    const guarded = method === "PUT" && guardedPaths.includes(path);

    init.body = JSON.stringify(
      guarded ? { ...body, expectedRevision: "revision" in body ? (body.revision ?? null) : null } : body,
    );
  }

  // Not abortable: a write the browser already sent must still report its outcome.
  const response = yield* Effect.tryPromise({
    try: () => fetch(`/api/${path}`, init),
    catch: (cause) => new ApiUnavailable({ cause }),
  }).pipe(
    Effect.tapError(() =>
      Effect.sync(() =>
        browserEvent("browser_request", {
          operation: browserOperation(path),
          method,
          outcome: "network_error",
          durationMs: performance.now() - started,
          relatedOperationId: operationId,
        }),
      ),
    ),
  );

  browserEvent("browser_request", {
    operation: browserOperation(path),
    method,
    status: response.status,
    outcome: response.ok ? "success" : "error",
    durationMs: performance.now() - started,
    ...browserResponse(response, operationId),
  });

  if (response.ok) return response;

  const failure = Schema.decodeUnknownOption(failureBody)(
    yield* Effect.promise(() => response.json().catch(() => null)),
  );

  return yield* new ApiError({
    status: response.status,
    message: Option.isSome(failure)
      ? failure.value.error
      : method === "GET"
        ? "Household data couldn’t be loaded. Refresh to try loading it again."
        : "The household request couldn’t be confirmed. Refresh to check the current state before making the change again.",
  });
});

/** Reads and decodes a successful response body; an unreadable body is as uncertain as a lost response. */
export const responseBody =
  <S extends Schema.Constraint>(schema: S) =>
  (response: Response) =>
    Effect.tryPromise({
      try: () => response.json(),
      catch: (cause) => new ApiUnavailable({ cause }),
    }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema)));
