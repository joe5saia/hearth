import { Context, Effect, Layer, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApi, HttpApiClient, HttpApiClientError } from "effect/http-api";
import { browserEvent, browserOperation, browserResponse } from "./browser-observability";
import {
  failureStatus,
  HouseholdApi,
  isPublicFailure,
  operationHeader,
  type PublicFailure,
  sectionsHeader,
} from "./household-api";

/** A household request the server answered with a failure; `message` is safe to show and `status` drives recovery. */
export class ApiError extends Schema.TaggedError<ApiError>()("ApiError", {
  message: Schema.String,
  status: Schema.Number,
}) {}

/** The request or its response body never arrived, so a write may or may not have committed. */
export class ApiUnavailable extends Schema.TaggedError<ApiUnavailable>()("ApiUnavailable", {
  cause: Schema.Defect(),
}) {}

/** Only a client error other than a timeout establishes that a write was refused. */
export const writeUnconfirmed = (failure: ApiError | ApiUnavailable) =>
  failure._tag === "ApiUnavailable" ||
  failure.status < 400 ||
  failure.status >= 500 ||
  failure.status === 408;

/** Operation ID for requests in its scope; a write's follow-up read repeats the write's ID for correlation. */
export const OperationId = Context.Reference<string | undefined>("hearth/OperationId", {
  defaultValue: () => undefined,
});

const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

// Records each request's outcome with the server's correlation headers; failures pass through unchanged.
const observed = (client: HttpClient.HttpClient) =>
  client.pipe(
    HttpClient.mapRequestEffect((request) =>
      Effect.map(OperationId, (id) =>
        HttpClientRequest.setHeaders(request, {
          "Content-Type": "application/json",
          [operationHeader]: id ?? crypto.randomUUID(),
          // Marks a client that keeps ingredient sections; the server stops older tabs from dropping them.
          [sectionsHeader]: "1",
        }),
      ),
    ),
    HttpClient.transform((effect, request) => {
      const started = performance.now();
      const operationId = request.headers[operationHeader.toLowerCase()] ?? "";
      const operation = browserOperation(request.url.replace(/^\/api\//, ""));
      const method = methods.find((method) => method === request.method);

      return effect.pipe(
        // No trace context leaves the browser, whichever query or Command makes the call.
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.tapError(() =>
          Effect.sync(() =>
            browserEvent("browser_request", {
              operation,
              method,
              outcome: "network_error",
              durationMs: performance.now() - started,
              relatedOperationId: operationId,
            }),
          ),
        ),
        Effect.tap((response) =>
          Effect.sync(() =>
            browserEvent("browser_request", {
              operation,
              method,
              status: response.status,
              outcome: response.status < 300 ? "success" : "error",
              durationMs: performance.now() - started,
              ...browserResponse(new Headers(response.headers), operationId),
            }),
          ),
        ),
      );
    }),
  );

/**
 * The typed client for the household API. Its Layer is shared, so every query and Command calls through one
 * client, and a test replaces it with a Layer instead of a network. The server alone validates request bodies, so an
 * invalid draft still gets the server's specific message; the browser skips payload checks. Every request carries
 * the operation and ingredient-section headers and no trace context.
 */
export class HouseholdClient extends Context.Service<
  HouseholdClient,
  HttpApiClient.ForApi<typeof HouseholdApi>
>()("hearth/HouseholdClient") {
  static readonly layer = Layer.effect(
    HouseholdClient,
    HttpApiClient.make(HouseholdApi.annotate(HttpApi.PayloadParseOptions, { disableChecks: true }), {
      transformClient: observed,
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}

/**
 * Reads an editor draft, which holds a record's encoded form, as the record the API takes. Checks are left to
 * the server so validation messages stay in one place.
 */
export const draft = <S extends Schema.Constraint>(schema: S) =>
  Schema.decodeEffect(schema, { disableChecks: true });

/**
 * Narrows a household call's failures for the page. A failure the server explains arrives as `ApiError` with its
 * text; a lost request or an unreadable response is `ApiUnavailable`, because a write may have committed. `read`
 * picks the wording for a failure status the API does not declare.
 */
export const explained = <A, E, R>(
  call: Effect.Effect<A, E, R>,
  options: { readonly operationId?: string | undefined; readonly read?: boolean } = {},
) =>
  call.pipe(
    Effect.catch((error): Effect.Effect<never, ApiError | ApiUnavailable> => {
      if (isPublicFailure(error))
        return Effect.fail(new ApiError({ status: failureStatus(error), message: error.error }));

      if (error instanceof HttpApiClientError.HttpApiClientError && error.status !== undefined)
        return Effect.fail(
          new ApiError({
            status: error.status,
            message: options.read
              ? "Household data couldn’t be loaded. Refresh to try loading it again."
              : "The household request couldn’t be confirmed. Refresh to check the current state before making the change again.",
          }),
        );

      return Effect.fail(new ApiUnavailable({ cause: error }));
    }),
    Effect.provideService(OperationId, options.operationId),
  );

/**
 * The words to show for a failed household call: the server's own when it explained the failure, otherwise
 * `fallback`, which should say what a person can do next.
 */
export const failureText = (
  error: ApiError | ApiUnavailable | PublicFailure | HttpApiClientError.HttpApiClientError,
  fallback: string,
) => (error instanceof ApiError ? error.message : isPublicFailure(error) ? error.error : fallback);
