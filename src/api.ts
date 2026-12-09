import { Option, Schema } from "effect";
import { browserEvent, browserOperation, browserResponse } from "./browser-observability";
import {
  type Collection,
  type MealDraft,
  type RecipeDraft,
  type GroceryDraft,
  type GroceryId,
  type Rating,
  type ShoppingAddition,
  type ShoppingListSchema,
  type ShoppingOrder,
} from "./domain";
import type { NewTicketMessageSchema, NewTicketSchema } from "./tickets-contract";

/** A household request failure whose message is safe to show; only deliberately translated HTTP failures produce one. */
export class ApiError extends Error {}

/** Sends one household API request with telemetry; throws `ApiError` with displayable text when it fails. */
export async function api(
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
    | { checked?: 0 | 1; packages?: number }
    | { from: string; to: string }
    | { expectedRevision: string | null }
    | { note: string; expectedNote: string }
    | { checked: 0 | 1 }
    | { rating: Rating }
    | typeof NewTicketSchema.Encoded
    | typeof NewTicketMessageSchema.Encoded,
  operationId = crypto.randomUUID(),
) {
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
    const guarded =
      method === "PUT" &&
      [
        "recipes",
        "meals",
        "groceries",
        "shopping-items",
        "collections",
        "shopping-lists",
        "shopping-order",
      ].includes(path);

    init.body = JSON.stringify(
      guarded ? { ...body, expectedRevision: "revision" in body ? (body.revision ?? null) : null } : body,
    );
  }

  let response: Response;

  try {
    response = await fetch(`/api/${path}`, init);
  } catch (failure) {
    browserEvent("browser_request", {
      operation: browserOperation(path),
      method,
      outcome: "network_error",
      durationMs: performance.now() - started,
      relatedOperationId: operationId,
    });
    throw failure;
  }

  browserEvent("browser_request", {
    operation: browserOperation(path),
    method,
    status: response.status,
    outcome: response.ok ? "success" : "error",
    durationMs: performance.now() - started,
    ...browserResponse(response, operationId),
  });

  if (!response.ok) {
    const failure = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.String }))(
      await response.json().catch(() => null),
    );

    throw new ApiError(
      Option.isSome(failure)
        ? failure.value.error
        : method === "GET"
          ? "Household data couldn’t be loaded. Refresh to try loading it again."
          : "The household request couldn’t be confirmed. Refresh to check the current state before making the change again.",
      { cause: response.status },
    );
  }

  return response;
}
