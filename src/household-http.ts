import { Context, Effect, Layer, Option, Schema, Struct, Tracer, type Types } from "effect";
import { HttpMiddleware, HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder, HttpApiError } from "effect/http-api";
import {
  ApiBoundary,
  BadRequestFailure,
  ExpectedRevision,
  ForbiddenFailure,
  HouseholdApi,
  InvalidPayload,
  NotFoundFailure,
  RequireAuthor,
  RevisionGuard,
  sectionsHeader,
  TicketAuthor,
  ticketId,
  toPublicFailure,
  unexpectedFailure,
} from "./household-api";
import {
  adjustCookingDay,
  applyCookingDay,
  expireCookingTimers,
  getCookingDay,
  updateCookingTask,
} from "./cooking";
import { ExpectedRevisionSchema } from "./domain";
import { deliverEvents, type EventsEnv } from "./events";
import { deleteGrocery, renameAisle, saveGrocery, saveGroceryToList } from "./groceries";
import {
  addDemoData,
  addShoppingItems,
  deleteCollection,
  deleteMeal,
  deleteShoppingList,
  getHousehold,
  patchMealNote,
  removeShoppingItems,
  saveCollection,
  saveMeal,
  saveShoppingList,
  setShoppingItem,
  setShoppingOrder,
} from "./household";
import { matchGroceries, matchNewRecipes, type AiUnavailable } from "./matching-run";
import { background, CurrentObservation, record, type Observation } from "./observability";
import { deleteRecipe, hasStoredSections, importRecipeDraft, saveRecipe } from "./recipes";
import { Conflict, requireRevision, type HouseholdError } from "./storage";
import { addTicketMessage, getTicket, listTickets, openTicket, type TicketAuthor as Author } from "./tickets";

/** Current bindings and verified caller for one website request; never retained across requests. */
export type WebsiteBindings = {
  readonly db: D1Database;
  readonly ai: Ai | undefined;
  readonly ctx: ExecutionContext | undefined;
  readonly events: Omit<EventsEnv, "DB">;
  readonly author: Author | null;
};

// HttpApi handlers are built once per isolate, so per-request bindings arrive in the request's context.
const CurrentBindings = Context.Reference<WebsiteBindings | undefined>("hearth/WebsiteBindings", {
  defaultValue: () => undefined,
});

const bindings = Effect.flatMap(CurrentBindings, (value) =>
  value
    ? Effect.succeed(value)
    : Effect.die(new Error("Website bindings were not provided for this request.")),
);

const unknownPage = "That page couldn’t be found.";

/** Records the expected failure, then fails with its public `{ error }` response and status. */
export const publicFailure = (error: HouseholdError | AiUnavailable) =>
  record("api_failure", { reason: error._tag, outcome: "error" }, error).pipe(
    Effect.andThen(Effect.fail(toPublicFailure(error))),
  );

const respond = <A, R>(effect: Effect.Effect<A, HouseholdError | AiUnavailable, R>) =>
  Effect.catch(effect, publicFailure);

const ok = { ok: true as const };

// A guarded write answers `{ ok: true }` once storage accepts the revision its draft was read at, which
// `RevisionGuard` read before the body.
const guarded = <R>(
  write: (db: D1Database, revision: string | null) => Effect.Effect<unknown, HouseholdError, R>,
) =>
  Effect.gen(function* () {
    const { db } = yield* bindings;
    yield* write(db, yield* ExpectedRevision);

    return ok;
  }).pipe(respond);

// A request from a validated decoder is the only kind of failure here, so its record is always ValidationError.
const invalid = (error: string) =>
  record("api_failure", { reason: "ValidationError", outcome: "error" }).pipe(
    Effect.andThen(Effect.fail(new BadRequestFailure({ error }))),
  );

// Browser tabs loaded before ingredient sections existed silently drop the field when they save.
// Their saves cannot remove sections; current clients send the marker header and may.
const keepSections = Effect.fn("api.keepSections")(function* (
  headers: Readonly<Record<string, string | undefined>>,
  kind: "recipe" | "meal",
  id: string,
  ingredients: readonly { readonly section?: string | undefined }[],
) {
  const { db } = yield* bindings;

  if (
    headers[sectionsHeader.toLowerCase()] !== undefined ||
    ingredients.some((item) => item.section !== undefined) ||
    !(yield* hasStoredSections(db, kind, id))
  )
    return;

  return yield* new Conflict({
    message:
      "This recipe has ingredient sections that this version of Hearth can’t keep. Nothing was saved. Reload Hearth, then make your change again.",
  });
});

// The request body is read once and cached, so the guard, the decoder and this check share it.
const HttpServerRequestText = Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
  Effect.orDie(request.text),
);

const parsesAsJson = (text: string) => {
  try {
    JSON.parse(text);

    return true;
  } catch {
    return false;
  }
};

// Marcus paths with a malformed ticket ID are missing pages, as before the shared API.
const missingPage = record("api_failure", { reason: "NotFound", outcome: "error" }).pipe(
  Effect.andThen(Effect.fail(new NotFoundFailure({ error: unknownPage }))),
);

const ApiBoundaryLive = Layer.succeed(ApiBoundary)((httpEffect, { endpoint, group }) =>
  httpEffect.pipe(
    // Only decoding failures are translated here; endpoint failures are already public.
    Effect.catch(
      (
        error,
      ): Effect.Effect<never, Types.unhandled | BadRequestFailure | NotFoundFailure, HttpRouter.Provided> => {
        if (!HttpApiError.HttpApiSchemaError.is(error)) return Effect.fail(error);

        switch (error.kind) {
          case "Params":
            return group.identifier === "marcus" ? missingPage : invalid("Invalid item ID.");
          case "Query":
            return invalid("Choose a valid sample week.");
          case "Payload":
            return Effect.flatMap(HttpServerRequestText, (text) =>
              invalid(
                text !== "" && !parsesAsJson(text)
                  ? "Please send valid JSON."
                  : Option.getOrElse(
                      Context.getOption(endpoint.annotations, InvalidPayload),
                      () => "Invalid request.",
                    ),
              ),
            );
          default:
            return Effect.fail(error);
        }
      },
    ),
    // Unexpected failures stay private; the caller learns only that the state may need a refresh.
    Effect.catchDefect((defect) =>
      Effect.flatMap(HttpServerRequest.HttpServerRequest, ({ source }) =>
        // A request the caller abandoned is recorded as such, as before the shared API.
        record(
          "api_failure",
          {
            reason: source instanceof Request && source.signal.aborted ? "aborted" : "internal_error",
            outcome: "error",
          },
          defect instanceof Error ? defect : undefined,
        ),
      ).pipe(Effect.andThen(Effect.fail(unexpectedFailure()))),
    ),
    Effect.withSpan("api.operation", {}, { captureStackTrace: false }),
  ),
);

const guard = Schema.Struct({ expectedRevision: Schema.optional(ExpectedRevisionSchema) });

const RevisionGuardLive = Layer.succeed(RevisionGuard)((httpEffect) =>
  Effect.gen(function* () {
    const text = yield* HttpServerRequestText;
    let body: unknown;

    try {
      body = text === "" ? {} : JSON.parse(text);
    } catch {
      return yield* invalid("Please send valid JSON.");
    }

    const { expectedRevision } = yield* Schema.decodeUnknownEffect(guard)(body).pipe(
      Effect.catch(() => invalid("Reload before saving.")),
    );

    const revision = yield* respond(requireRevision(expectedRevision));

    return yield* Effect.provideService(httpEffect, ExpectedRevision, revision);
  }),
);

const RequireAuthorLive = Layer.succeed(RequireAuthor)((httpEffect) =>
  Effect.gen(function* () {
    const { author } = yield* bindings;

    // The path is checked before the caller, so a malformed ticket path stays a missing page for everyone.
    const { ticketId: id } = yield* HttpRouter.params;

    if (id !== undefined && !Schema.is(ticketId)(id)) return yield* missingPage;

    if (!author)
      return yield* Effect.fail(
        new ForbiddenFailure({ error: "Sign in as a household member to message Marcus." }),
      );

    return yield* Effect.provideService(httpEffect, TicketAuthor, author);
  }),
);

// Guarded handlers drop `expectedRevision` from the record: `RevisionGuard` already read it, before the body.
const HouseholdHandlers = HttpApiBuilder.group(HouseholdApi, "household", (handlers) =>
  handlers
    .handle("getHousehold", () =>
      Effect.gen(function* () {
        const { db } = yield* bindings;
        const household = yield* getHousehold(db);
        const started = performance.now();
        const body = JSON.stringify(household);
        yield* record("household_response", {
          bytes: new TextEncoder().encode(body).byteLength,
          durationMs: performance.now() - started,
        });

        // Already serialized for the size measurement, so it is sent as is rather than encoded again.
        return HttpServerResponse.text(body, { contentType: "application/json" });
      }).pipe(respond),
    )
    .handle("addSample", ({ query }) =>
      Effect.flatMap(bindings, ({ db }) => addDemoData(db, query.today)).pipe(respond, Effect.as(ok)),
    ),
);

const RecipesHandlers = HttpApiBuilder.group(HouseholdApi, "recipes", (handlers) =>
  handlers
    .handle("saveRecipe", ({ payload, request }) =>
      Effect.gen(function* () {
        const recipe = Struct.omit(payload, ["expectedRevision"]);
        const { db, ai, ctx } = yield* bindings;
        yield* keepSections(request.headers, "recipe", recipe.id, recipe.ingredients);
        const saved = yield* saveRecipe(db, recipe, yield* ExpectedRevision);

        if (saved.created) yield* matchNewRecipes(db, ai, ctx, [recipe.id]);

        return ok;
      }).pipe(respond),
    )
    .handle("deleteRecipe", ({ params }) => guarded((db, revision) => deleteRecipe(db, params.id, revision)))
    .handle("importRecipe", ({ payload }) => respond(importRecipeDraft(payload.url)))
    .handle("matchRecipe", ({ payload, request }) =>
      Effect.flatMap(bindings, ({ db, ai }) =>
        matchGroceries(db, ai, request.headers["cf-ray"], undefined, payload),
      ).pipe(
        respond,
        Effect.flatMap(({ ok, report, recipe }) =>
          recipe
            ? Effect.succeed({ ok, report, recipe })
            : Effect.die(new Error("Matching a recipe draft returned no recipe.")),
        ),
      ),
    ),
);

const MealsHandlers = HttpApiBuilder.group(HouseholdApi, "meals", (handlers) =>
  handlers
    .handle("saveMeal", ({ payload, request }) =>
      Effect.gen(function* () {
        const meal = Struct.omit(payload, ["expectedRevision"]);
        const { db } = yield* bindings;

        if (meal.recipe) yield* keepSections(request.headers, "meal", meal.id, meal.recipe.ingredients);
        yield* saveMeal(db, meal, yield* ExpectedRevision);

        return ok;
      }).pipe(respond),
    )
    .handle("saveMealNote", ({ params, payload }) =>
      Effect.flatMap(bindings, ({ db }) => patchMealNote(db, params.id, payload)).pipe(
        respond,
        Effect.as(ok),
      ),
    )
    .handle("deleteMeal", ({ params }) => guarded((db, revision) => deleteMeal(db, params.id, revision))),
);

const GroceriesHandlers = HttpApiBuilder.group(HouseholdApi, "groceries", (handlers) =>
  handlers
    .handle("saveGrocery", ({ payload }) =>
      guarded((db, revision) => saveGrocery(db, Struct.omit(payload, ["expectedRevision"]), revision)),
    )
    .handle("deleteGrocery", ({ params }) =>
      guarded((db, revision) => deleteGrocery(db, params.id, revision)),
    )
    .handle("matchGroceries", ({ request }) =>
      Effect.flatMap(bindings, ({ db, ai }) => matchGroceries(db, ai, request.headers["cf-ray"])).pipe(
        respond,
        Effect.map(({ ok, report }) => ({ ok, report })),
      ),
    )
    .handle("saveGroceryToList", ({ payload }) => {
      const { listId, ...grocery } = Struct.omit(payload, ["expectedRevision"]);

      return Effect.gen(function* () {
        const { db } = yield* bindings;
        const saved = yield* respond(saveGroceryToList(db, grocery, listId, yield* ExpectedRevision));

        if (saved.outcome === "catalogOnly") {
          yield* record("api_failure", { reason: "MissingReference", outcome: "error" });

          return yield* Effect.fail(
            new BadRequestFailure({
              error:
                "The grocery was saved, but that shopping list no longer exists. Refresh to see the current lists.",
              catalogOnly: saved.grocery,
            }),
          );
        }

        return ok;
      });
    })
    .handle("renameAisle", ({ payload }) =>
      Effect.flatMap(bindings, ({ db }) => renameAisle(db, payload)).pipe(respond, Effect.as(ok)),
    ),
);

const CollectionsHandlers = HttpApiBuilder.group(HouseholdApi, "collections", (handlers) =>
  handlers
    .handle("saveCollection", ({ payload }) =>
      guarded((db, revision) => saveCollection(db, Struct.omit(payload, ["expectedRevision"]), revision)),
    )
    .handle("deleteCollection", ({ params }) =>
      guarded((db, revision) => deleteCollection(db, params.id, revision)),
    ),
);

const ShoppingHandlers = HttpApiBuilder.group(HouseholdApi, "shopping", (handlers) =>
  handlers
    .handle("saveShoppingOrder", ({ payload }) =>
      guarded((db, revision) => setShoppingOrder(db, Struct.omit(payload, ["expectedRevision"]), revision)),
    )
    .handle("saveShoppingList", ({ payload }) =>
      guarded((db, revision) => saveShoppingList(db, Struct.omit(payload, ["expectedRevision"]), revision)),
    )
    .handle("deleteShoppingList", ({ params }) =>
      guarded((db, revision) => deleteShoppingList(db, params.listId, revision)),
    )
    .handle("addShoppingItems", ({ params, payload }) =>
      respond(
        Effect.flatMap(bindings, ({ db }) =>
          addShoppingItems(db, params.listId, payload.items, payload.includeItems),
        ),
      ),
    )
    .handle("removeShoppingItems", ({ params, payload }) =>
      respond(
        Effect.flatMap(bindings, ({ db }) => removeShoppingItems(db, params.listId, payload.groceryIds)),
      ),
    )
    .handle("setShoppingItem", ({ params, payload }) =>
      Effect.flatMap(bindings, ({ db }) =>
        setShoppingItem(db, params.listId, params.groceryId, payload),
      ).pipe(respond, Effect.as(ok)),
    ),
);

// A new human message or cooking change is announced to subscribers after its batch commits.
const announce = Effect.flatMap(bindings, ({ ctx, db, events }) =>
  background(ctx, deliverEvents({ ...events, DB: db })),
);

const MarcusHandlers = HttpApiBuilder.group(HouseholdApi, "marcus", (handlers) =>
  handlers
    .handle("listTickets", () => respond(Effect.flatMap(bindings, ({ db }) => listTickets(db))))
    .handle("getTicket", ({ params }) =>
      respond(Effect.flatMap(bindings, ({ db }) => getTicket(db, params.ticketId))),
    )
    .handle("openTicket", ({ payload }) =>
      Effect.gen(function* () {
        const { db } = yield* bindings;
        const ticket = yield* openTicket(db, yield* TicketAuthor, payload);
        yield* announce;

        return ticket;
      }).pipe(respond),
    )
    .handle("addTicketMessage", ({ params, payload }) =>
      Effect.gen(function* () {
        const { db } = yield* bindings;
        const ticket = yield* addTicketMessage(db, yield* TicketAuthor, params.ticketId, payload);
        yield* announce;

        return ticket;
      }).pipe(respond),
    ),
);

const CookingHandlers = HttpApiBuilder.group(HouseholdApi, "cooking", (handlers) =>
  handlers
    .handle("getCookingDay", ({ params }) =>
      Effect.gen(function* () {
        const { db } = yield* bindings;

        // A read that finds a timer past its deadline ends it; that is a change its subscribers wait for.
        if ((yield* expireCookingTimers(db)) > 0) yield* announce;

        return { day: yield* getCookingDay(db, params.date) };
      }).pipe(respond),
    )
    .handle("applyCookingDay", ({ params, payload }) =>
      Effect.gen(function* () {
        const { db } = yield* bindings;

        const saved = yield* applyCookingDay(db, params.date, {
          requestId: payload.requestId,
          draft: payload.draft,
          expectedRevision: yield* ExpectedRevision,
        });

        yield* announce;

        return saved;
      }).pipe(respond),
    )
    .handle("adjustCookingDay", ({ params, payload }) =>
      Effect.gen(function* () {
        const { db } = yield* bindings;

        const saved = yield* adjustCookingDay(db, params.date, {
          requestId: payload.requestId,
          adjustments: payload.adjustments,
          expectedRevision: yield* ExpectedRevision,
        });

        yield* announce;

        return saved;
      }).pipe(respond),
    )
    .handle("updateCookingTask", ({ params, payload }) =>
      Effect.gen(function* () {
        const { db } = yield* bindings;
        const saved = yield* updateCookingTask(db, params.date, params.taskId, payload);
        yield* announce;

        return saved;
      }).pipe(respond),
    ),
);

// Unknown paths and methods under /api keep the household's `{ error }` 404 instead of an empty body.
const UnknownRoutes = HttpRouter.add(
  "*",
  "/api/*",
  record("api_failure", { reason: "NotFound", outcome: "error" }).pipe(
    Effect.as(HttpServerResponse.jsonUnsafe({ error: unknownPage }, { status: 404 })),
    Effect.withSpan("api.operation", {}, { captureStackTrace: false }),
  ),
);

const { handler } = HttpRouter.toWebHandler(
  Layer.mergeAll(
    HttpApiBuilder.layer(HouseholdApi).pipe(
      Layer.provide([
        HouseholdHandlers,
        RecipesHandlers,
        MealsHandlers,
        GroceriesHandlers,
        CollectionsHandlers,
        ShoppingHandlers,
        MarcusHandlers,
        CookingHandlers,
      ]),
      Layer.provide([ApiBoundaryLive, RevisionGuardLive, RequireAuthorLive]),
    ),
    UnknownRoutes,
  ).pipe(Layer.provide(HttpServer.layerServices)),
  { disableLogger: true },
);

/**
 * Serves one `/api` request from the shared household API definition, after the caller is authenticated.
 * Runs under the request's observation and tracer; the router's own spans are off because they export URLs.
 */
export async function serveHouseholdApi(
  request: Request,
  website: WebsiteBindings,
  observation: Observation,
  tracer: Tracer.Tracer,
) {
  // The router cannot match a path whose percent-encoding is malformed; it names an invalid ID, not a missing page.
  try {
    decodeURIComponent(new URL(request.url).pathname);
  } catch {
    observation.event("api_failure", { reason: "ValidationError", outcome: "error" });

    return Response.json(
      { error: "Invalid item ID." },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const response = await handler(
    request,
    Context.make(CurrentBindings, website).pipe(
      Context.add(CurrentObservation, observation),
      Context.add(Tracer.Tracer, tracer),
      Context.add(Tracer.ParentSpan, observation.root),
      Context.add(HttpMiddleware.TracerDisabledWhen, () => true),
    ),
  );

  if (!response.headers.has("Cache-Control")) response.headers.set("Cache-Control", "no-store");

  return response;
}
