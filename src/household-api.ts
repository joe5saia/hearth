import { Context, Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware } from "effect/http-api";
import {
  CollectionInputSchema,
  DateSchema,
  ExpectedRevisionSchema,
  GroceryId,
  GroceryInputSchema,
  SavedGrocerySchema,
  HouseholdSchema,
  MatchReportSchema,
  MealSchema,
  RecipeId,
  RecipeInputFields,
  RecipeSchema,
  RenameAisleSchema,
  ShoppingAdditionsInputSchema,
  ShoppingItemPatchSchema,
  ShoppingListInputSchema,
  ShoppingListItemSchema,
  ShoppingListSchema,
  ShoppingPurchaseSchema,
  ShoppingRemovalSchema,
  ShoppingOrderSchema,
} from "./domain";
import {
  CookingActionSchema,
  CookingAdjustmentsSchema,
  CookingDayDraftSchema,
  CookingDaySchema,
  RequestIdSchema,
} from "./cooking-contract";
import {
  NewTicketMessageSchema,
  NewTicketSchema,
  TicketDetailSchema,
  TicketPersonSchema,
  TicketSummarySchema,
} from "./tickets-contract";
import type { AiUnavailable } from "./matching-run";
import type { HouseholdError } from "./storage";

// Every failure keeps Hearth's `{ error }` body. The text is safe to show to a household member.
const failure = { error: Schema.String };

/** 400: no write, except when quick-add reports the grocery it saved without list membership. */
export class BadRequestFailure extends Schema.Class<BadRequestFailure>("hearth/BadRequestFailure")(
  {
    ...failure,
    catalogOnly: Schema.optionalKey(SavedGrocerySchema),
  },
  {
    httpApiStatus: 400,
  },
) {}

/** 403: the caller may not make this change. */
export class ForbiddenFailure extends Schema.Class<ForbiddenFailure>("hearth/ForbiddenFailure")(failure, {
  httpApiStatus: 403,
}) {}

/** 404: the route or the requested household record does not exist. */
export class NotFoundFailure extends Schema.Class<NotFoundFailure>("hearth/NotFoundFailure")(failure, {
  httpApiStatus: 404,
}) {}

/** 409: current household state, usually a newer revision, prevents the change; reload before retrying. */
export class ConflictFailure extends Schema.Class<ConflictFailure>("hearth/ConflictFailure")(failure, {
  httpApiStatus: 409,
}) {}

/** 500: storage or an unexpected failure; a write may or may not have committed, so refresh before retrying. */
export class ServerFailure extends Schema.Class<ServerFailure>("hearth/ServerFailure")(failure, {
  httpApiStatus: 500,
}) {}

/** 503: a dependency such as AI matching is temporarily unavailable. */
export class UnavailableFailure extends Schema.Class<UnavailableFailure>("hearth/UnavailableFailure")(
  failure,
  {
    httpApiStatus: 503,
  },
) {}

/** A failure the server explains to the household; `error` is safe to show. */
export type PublicFailure =
  | BadRequestFailure
  | ForbiddenFailure
  | NotFoundFailure
  | ConflictFailure
  | ServerFailure
  | UnavailableFailure;

// The one list of public failures: every endpoint declares them, and the status each is sent with.
const publicFailures = [
  [BadRequestFailure, 400],
  [ForbiddenFailure, 403],
  [NotFoundFailure, 404],
  [ConflictFailure, 409],
  [ServerFailure, 500],
  [UnavailableFailure, 503],
] as const;

const errors = publicFailures.map(([schema]) => schema);

/** Recognizes a failure the server explained, as the client decodes it from a declared status. */
export const isPublicFailure = Schema.is(Schema.Union(errors));

/** The HTTP status a public failure is sent with. */
export const failureStatus = (failure: PublicFailure) =>
  publicFailures.find(([schema]) => failure instanceof schema)?.[1] ?? 500;

/** The public failure, with its status and text, that the website and MCP both report for an expected error. */
export const toPublicFailure = (error: HouseholdError | AiUnavailable): PublicFailure => {
  switch (error._tag) {
    case "ValidationError":
    case "MissingReference":
      return new BadRequestFailure({ error: error.message });
    case "NotFound":
      return new NotFoundFailure({ error: error.message });
    case "Conflict":
      return new ConflictFailure({ error: error.message });
    case "AiUnavailable":
      return new UnavailableFailure({ error: error.message });
    case "StorageError":
      return new ServerFailure({ error: storageUnavailable });
    case "StoredDataError":
      return new ServerFailure({
        error:
          "Some saved household data couldn’t be read. Refresh to check the current state before retrying any changes. If this continues, report it with the request ID.",
      });
  }
};

/**
 * What a caller is told after an unexpected failure. Its cause stays private, and a write may or may not have
 * committed, so the advice is to look before trying again.
 */
export const unexpectedFailure = () =>
  new ServerFailure({
    error:
      "We couldn’t complete this household request. Refresh to check the current state before retrying any changes. If this continues, report it with the request ID.",
  });

/** What a caller is told when storage failed and a write may or may not have committed. */
export const storageUnavailable =
  "Household data is unavailable. Refresh to check the current state before retrying any changes.";

/** The revision a guarded write was drafted from, or null to create; decoded before the body. */
export class ExpectedRevision extends Context.Service<ExpectedRevision, typeof ExpectedRevisionSchema.Type>()(
  "hearth/ExpectedRevision",
) {}

/**
 * Reads `expectedRevision` from a guarded write's body before the body itself is validated, so a stale or
 * outdated client always learns to reload first. A missing guard is a 409, never an implicit create.
 */
export class RevisionGuard extends HttpApiMiddleware.Service<RevisionGuard, { provides: ExpectedRevision }>()(
  "hearth/RevisionGuard",
  { error: [BadRequestFailure, ConflictFailure] },
) {}

/** The Access-verified household member writing to Marcus; checked before the message is read. */
export class TicketAuthor extends Context.Service<TicketAuthor, typeof TicketPersonSchema.Type>()(
  "hearth/TicketAuthor",
) {}

/** Requires a signed-in household member for Marcus writes. */
export class RequireAuthor extends HttpApiMiddleware.Service<RequireAuthor, { provides: TicketAuthor }>()(
  "hearth/RequireAuthor",
  { error: ForbiddenFailure },
) {}

/** Every endpoint answers validation failures with its own message and hides unexpected failures behind a 500. */
export class ApiBoundary extends HttpApiMiddleware.Service<ApiBoundary>()("hearth/ApiBoundary", {
  error: [BadRequestFailure, NotFoundFailure, ServerFailure],
}) {}

/** The `{ error }` text a request body that fails validation receives; part of each endpoint's public contract. */
export class InvalidPayload extends Context.Service<InvalidPayload, string>()("hearth/InvalidPayload") {}

/** Header naming one browser operation; a write's follow-up read repeats it for correlation. */
export const operationHeader = "X-Hearth-Operation-Id";

/** Header marking a client that keeps ingredient sections; saves from older tabs cannot drop them. */
export const sectionsHeader = "X-Hearth-Ingredient-Sections";

/**
 * A guarded write's body: the record plus the revision its draft was read at. `RevisionGuard` checks the
 * revision before the record is validated; the record's own `revision` is the stored value it came from.
 */
const guarded = <Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.Struct({ ...fields, expectedRevision: ExpectedRevisionSchema });

/** A guarded delete's body names only the revision being deleted. */
const RevisionOnly = guarded({});

const Ok = Schema.Struct({ ok: Schema.Literal(true) });

/** A household-wide matching run's outcome. */
export const GroceryMatchSchema = Schema.Struct({ ok: Schema.Literal(true), report: MatchReportSchema });

/** A recipe draft with grocery links and suggestions filled in; nothing is saved. */
export const RecipeMatchSchema = Schema.Struct({ ...GroceryMatchSchema.fields, recipe: RecipeSchema });

/** A recipe draft read from a link, for review before saving. */
export const ImportedRecipeSchema = Schema.Struct({
  recipe: RecipeSchema,
  warnings: Schema.Array(Schema.String),
});

/** How each requested grocery fared; a conflict reports the row that was kept. */
export const ShoppingAdditionResultSchema = Schema.Struct({
  items: Schema.optionalKey(Schema.Array(ShoppingListItemSchema)),
  added: Schema.Array(GroceryId),
  updated: Schema.Array(GroceryId),
  unchanged: Schema.Array(GroceryId),
  conflicts: Schema.Array(
    ShoppingPurchaseSchema.mapFields(({ groceryId, checked, packages }) => ({
      groceryId,
      checked,
      packages,
    })),
  ),
});

/** How many of the requested groceries were on the list. */
export const ShoppingRemovalResultSchema = Schema.Struct({ removed: Schema.Number });

/** A Marcus ticket ID in a path: the same 36-character form as before; anything else is an unknown page. */
export const ticketId = Schema.String.check(Schema.isPattern(/^[0-9a-f-]{36}$/));

/** The household snapshot both website families render. */
export class HouseholdGroup extends HttpApiGroup.make("household").add(
  HttpApiEndpoint.get("getHousehold", "/household", {
    disableCodecs: true,
    success: HouseholdSchema,
    error: errors,
  }),
  HttpApiEndpoint.post("addSample", "/demo", {
    disableCodecs: true,
    query: { today: DateSchema },
    success: Ok,
    error: errors,
  }),
) {}

/** Recipes, their import from a link, and grocery matching for a draft. */
export class RecipesGroup extends HttpApiGroup.make("recipes").add(
  HttpApiEndpoint.put("saveRecipe", "/recipes", {
    disableCodecs: true,
    payload: guarded({ ...RecipeSchema.fields, ...RecipeInputFields.fields }),
    success: Ok,
    error: errors,
  })
    .annotate(InvalidPayload, "The recipe is missing required fields.")
    .middleware(RevisionGuard),
  HttpApiEndpoint.delete("deleteRecipe", "/recipes/:id", {
    disableCodecs: true,
    payload: RevisionOnly,
    params: { id: RecipeId },
    success: Ok,
    error: errors,
  }).middleware(RevisionGuard),
  HttpApiEndpoint.post("importRecipe", "/recipes/import", {
    disableCodecs: true,
    payload: Schema.Struct({ url: Schema.String }),
    success: ImportedRecipeSchema,
    error: errors,
  }).annotate(InvalidPayload, "Paste a NYT Cooking recipe URL."),
  HttpApiEndpoint.post("matchRecipe", "/recipes/match", {
    disableCodecs: true,
    payload: RecipeSchema,
    success: RecipeMatchSchema,
    error: errors,
  }).annotate(InvalidPayload, "The recipe is missing required fields."),
) {}

/** Planned meals; a note edit compares the note it replaces instead of the whole meal's revision. */
export class MealsGroup extends HttpApiGroup.make("meals").add(
  HttpApiEndpoint.put("saveMeal", "/meals", {
    disableCodecs: true,
    payload: guarded(MealSchema.fields),
    success: Ok,
    error: errors,
  })
    .annotate(InvalidPayload, "The meal is missing required fields.")
    .middleware(RevisionGuard),
  HttpApiEndpoint.patch("saveMealNote", "/meals/:id", {
    disableCodecs: true,
    params: { id: Schema.String },
    payload: Schema.Struct({ note: MealSchema.fields.note, expectedNote: MealSchema.fields.note }),
    success: Ok,
    error: errors,
  }).annotate(InvalidPayload, "Send the note and the previously read note."),
  HttpApiEndpoint.delete("deleteMeal", "/meals/:id", {
    disableCodecs: true,
    payload: RevisionOnly,
    params: { id: Schema.String },
    success: Ok,
    error: errors,
  }).middleware(RevisionGuard),
) {}

/** The grocery catalog, aisles, and catalog-wide ingredient matching. */
export class GroceriesGroup extends HttpApiGroup.make("groceries").add(
  HttpApiEndpoint.put("saveGrocery", "/groceries", {
    disableCodecs: true,
    payload: guarded(GroceryInputSchema.fields),
    success: Ok,
    error: errors,
  })
    .annotate(InvalidPayload, "Invalid grocery item.")
    .middleware(RevisionGuard),
  HttpApiEndpoint.delete("deleteGrocery", "/groceries/:id", {
    disableCodecs: true,
    payload: RevisionOnly,
    params: { id: GroceryId },
    success: Ok,
    error: errors,
  }).middleware(RevisionGuard),
  HttpApiEndpoint.post("matchGroceries", "/groceries/match", {
    disableCodecs: true,
    success: GroceryMatchSchema,
    error: errors,
  }),
  HttpApiEndpoint.put("saveGroceryToList", "/shopping-items", {
    disableCodecs: true,
    payload: guarded({ ...GroceryInputSchema.fields, listId: ShoppingListSchema.fields.id }),
    success: Ok,
    error: errors,
  })
    .annotate(InvalidPayload, "Invalid grocery item.")
    .middleware(RevisionGuard),
  HttpApiEndpoint.put("renameAisle", "/shopping-aisles", {
    disableCodecs: true,
    payload: RenameAisleSchema,
    success: Ok,
    error: errors,
  }).annotate(InvalidPayload, "Enter a valid aisle name."),
) {}

/** Recipe collections, referenced from recipes by name. */
export class CollectionsGroup extends HttpApiGroup.make("collections").add(
  HttpApiEndpoint.put("saveCollection", "/collections", {
    disableCodecs: true,
    payload: guarded(CollectionInputSchema.fields),
    success: Ok,
    error: errors,
  })
    .annotate(InvalidPayload, "Add a collection name.")
    .middleware(RevisionGuard),
  HttpApiEndpoint.delete("deleteCollection", "/collections/:id", {
    disableCodecs: true,
    payload: RevisionOnly,
    params: { id: Schema.String },
    success: Ok,
    error: errors,
  }).middleware(RevisionGuard),
) {}

/** Dated shopping lists, their items as field-scoped edits, and the household store route. */
export class ShoppingGroup extends HttpApiGroup.make("shopping").add(
  HttpApiEndpoint.put("saveShoppingOrder", "/shopping-order", {
    disableCodecs: true,
    payload: guarded(ShoppingOrderSchema.fields),
    success: Ok,
    error: errors,
  })
    .annotate(InvalidPayload, "Invalid shopping order.")
    .middleware(RevisionGuard),
  HttpApiEndpoint.put("saveShoppingList", "/shopping-lists", {
    disableCodecs: true,
    payload: guarded(ShoppingListInputSchema.fields),
    success: Ok,
    error: errors,
  })
    .annotate(InvalidPayload, "Choose a list date and a label of 100 characters or less.")
    .middleware(RevisionGuard),
  HttpApiEndpoint.delete("deleteShoppingList", "/shopping-lists/:listId", {
    disableCodecs: true,
    payload: RevisionOnly,
    params: { listId: Schema.String },
    success: Ok,
    error: errors,
  }).middleware(RevisionGuard),
  HttpApiEndpoint.post("addShoppingItems", "/shopping-lists/:listId/items", {
    disableCodecs: true,
    params: { listId: Schema.String },
    payload: Schema.Struct({
      items: ShoppingAdditionsInputSchema,
      includeItems: Schema.optionalKey(Schema.Boolean),
    }),
    success: ShoppingAdditionResultSchema,
    error: errors,
  }).annotate(InvalidPayload, "Add between 1 and 500 groceries, each once, with whole package counts."),
  HttpApiEndpoint.delete("removeShoppingItems", "/shopping-lists/:listId/items", {
    disableCodecs: true,
    params: { listId: Schema.String },
    payload: Schema.Struct({ groceryIds: ShoppingRemovalSchema }),
    success: ShoppingRemovalResultSchema,
    error: errors,
  }).annotate(InvalidPayload, "Choose between 1 and 500 groceries to remove."),
  HttpApiEndpoint.patch("setShoppingItem", "/shopping-lists/:listId/items/:groceryId", {
    disableCodecs: true,
    params: { listId: Schema.String, groceryId: GroceryId },
    payload: ShoppingItemPatchSchema,
    success: Ok,
    error: errors,
  }).annotate(InvalidPayload, "Choose checked or unchecked and a whole package count."),
) {}

/** Conversations with Marcus; the author always comes from the verified caller, never the body. */
export class MarcusGroup extends HttpApiGroup.make("marcus").add(
  HttpApiEndpoint.get("listTickets", "/marcus/tickets", {
    disableCodecs: true,
    success: Schema.Array(TicketSummarySchema),
    error: errors,
  }),
  HttpApiEndpoint.get("getTicket", "/marcus/tickets/:ticketId", {
    disableCodecs: true,
    params: { ticketId },
    success: TicketDetailSchema,
    error: errors,
  }),
  HttpApiEndpoint.post("openTicket", "/marcus/tickets", {
    disableCodecs: true,
    payload: NewTicketSchema,
    success: TicketDetailSchema,
    error: errors,
  })
    .annotate(InvalidPayload, "Write a message of up to 4,000 characters.")
    .middleware(RequireAuthor),
  HttpApiEndpoint.post("addTicketMessage", "/marcus/tickets/:ticketId/messages", {
    disableCodecs: true,
    params: { ticketId },
    payload: NewTicketMessageSchema,
    success: TicketDetailSchema,
    error: errors,
  })
    .annotate(InvalidPayload, "Write a message of up to 4,000 characters.")
    .middleware(RequireAuthor),
) {}

/** The saved agenda for a date, or null before anyone has set one up. */
export const CookingDayStateSchema = Schema.Struct({ day: Schema.NullOr(CookingDaySchema) });

/**
 * One shared cooking agenda per date. Setup and schedule moves carry the day's revision; checks and linked
 * timers do not, so two cooks never block each other. Every write names a request ID and applies once.
 */
export class CookingDaysGroup extends HttpApiGroup.make("cooking").add(
  HttpApiEndpoint.get("getCookingDay", "/cooking-days/:date", {
    disableCodecs: true,
    params: { date: DateSchema },
    success: CookingDayStateSchema,
    error: errors,
  }),
  HttpApiEndpoint.put("applyCookingDay", "/cooking-days/:date", {
    disableCodecs: true,
    params: { date: DateSchema },
    payload: guarded({ requestId: RequestIdSchema, draft: CookingDayDraftSchema }),
    success: CookingDayStateSchema,
    error: errors,
  })
    .annotate(InvalidPayload, "Check the agenda's serving times, dishes and steps.")
    .middleware(RevisionGuard),
  HttpApiEndpoint.post("adjustCookingDay", "/cooking-days/:date/adjustments", {
    disableCodecs: true,
    params: { date: DateSchema },
    payload: guarded({ requestId: RequestIdSchema, adjustments: CookingAdjustmentsSchema }),
    success: CookingDayStateSchema,
    error: errors,
  })
    .annotate(InvalidPayload, "Choose a serving time within the day.")
    .middleware(RevisionGuard),
  HttpApiEndpoint.post("updateCookingTask", "/cooking-days/:date/tasks/:taskId", {
    disableCodecs: true,
    params: { date: DateSchema, taskId: Schema.String },
    payload: Schema.Struct({ requestId: RequestIdSchema, action: CookingActionSchema }),
    success: CookingDayStateSchema,
    error: errors,
  }).annotate(InvalidPayload, "That agenda change isn’t one Hearth understands. Refresh and try again."),
) {}

/**
 * The website's household API under `/api`, shared by the Worker that serves it and the browser that calls it.
 * Telemetry, feedback, and photo routes are served outside it.
 */
export class HouseholdApi extends HttpApi.make("hearth")
  .add(
    HouseholdGroup,
    RecipesGroup,
    MealsGroup,
    GroceriesGroup,
    CollectionsGroup,
    ShoppingGroup,
    MarcusGroup,
    CookingDaysGroup,
  )
  .prefix("/api")
  .middleware(ApiBoundary) {}
