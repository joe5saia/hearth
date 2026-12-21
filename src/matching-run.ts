import { Effect, Schema } from "effect";
import { MatchReportSchema, RecipeId, type Recipe } from "./domain";
import { database, decodeStored, Publication, StoredDataError } from "./storage";
import { background, record } from "./observability";
import { decodeRecipes } from "./recipes";
import { decodeGroceries } from "./groceries";
import {
  matchIngredients,
  matchingFailureReason,
  normalizationModel,
  selectionModel,
} from "./ingredient-matching";

const StoredRecipeContext = Schema.Struct({
  id: RecipeId,
  ingredients: Schema.String,
  instructions: Schema.String,
});

const decodeStoredContexts = decodeStored(Schema.Array(StoredRecipeContext));

const decodeMatchedIds = decodeStored(Schema.Array(Schema.Struct({ id: RecipeId })));

const decodeGroceryRevision = decodeStored(Schema.Struct({ version: Schema.Number }));

/** Missing AI binding; transports own rendering its established public message. */
export class AiUnavailable extends Schema.TaggedError<AiUnavailable>()("AiUnavailable", {
  message: Schema.String,
}) {}

/**
 * Schedules best-effort matching in the background, independently of the saving request's cancellation.
 * Missing bindings or an empty scope are a no-op; matching failures never reject a successful save.
 */
export const matchNewRecipes = (
  db: D1Database,
  ai: Ai | undefined,
  ctx: ExecutionContext | undefined,
  recipeIds: readonly string[],
) =>
  // matchGroceries records its failures; they must never turn a successful save into an error.
  ai && recipeIds.length
    ? background(
        ctx,
        matchGroceries(db, ai, undefined, recipeIds).pipe(Effect.provideService(Publication, undefined)),
      )
    : Effect.void;

/**
 * Matches a snapshot and persists only recipes whose context and grocery revision remain unchanged.
 * Draft mode returns a matched draft without saving it; scoped background runs cap inference at 20 seconds.
 * Storage failures do not prove that writes failed to commit and are never retried here.
 */
export const matchGroceries = Effect.fn("matching.run")(function* (
  db: D1Database,
  ai?: Ai,
  ray?: string | null,
  recipeIds?: readonly string[],
  draft?: Recipe,
) {
  const started = performance.now();
  const publish = yield* Publication;
  const runId = crypto.randomUUID();
  let matchedRecipe: Recipe | undefined;
  console.info(
    JSON.stringify({
      event: "ingredient_matching_started",
      runId,
      scope: draft ? "recipe_draft" : recipeIds ? "new_recipes" : "household",
      cfRay: ray && /^[a-f0-9]{16}-[A-Z]{3}$/.test(ray) ? ray : null,
      normalizationModel,
      selectionModel,
    }),
  );

  if (!ai) {
    yield* record("matching_failure", { reason: "ai_unavailable", outcome: "error" });
    console.error(
      JSON.stringify({
        event: "ingredient_matching_failed",
        runId,
        stage: "setup",
        reason: "ai_unavailable",
      }),
    );

    return yield* new AiUnavailable({
      message:
        "AI ingredient matching requires a Cloudflare deployment with an AI binding. Local recipe saves still use exact matching.",
    });
  }

  let stage = "snapshot";

  const counts = yield* Effect.gen(function* () {
    const snapshot = yield* database(() =>
      db.batch([
        db.prepare("SELECT * FROM recipes"),
        db.prepare("SELECT * FROM groceries ORDER BY name,id"),
        db.prepare("SELECT version FROM grocery_revision WHERE id=1"),
      ]),
    );

    const [recipes, products, revisions] = snapshot;

    if (!recipes || !products || !revisions)
      return yield* new StoredDataError({ cause: new Error("Incomplete matching snapshot") });

    const originals = yield* decodeRecipes(recipes.results);
    const groceries = yield* decodeGroceries(products.results);
    const revision = (yield* decodeGroceryRevision(revisions.results[0])).version;

    stage = "matching";

    // Reserve ten seconds of waitUntil's lifetime for cancellation and D1 persistence.
    const result = yield* matchIngredients(
      ai,
      draft ? [draft] : originals,
      groceries,
      db,
      runId,
      recipeIds,
      recipeIds ? started + 20_000 : undefined,
      originals,
    ).pipe(Effect.withSpan("matching.ingredients"));

    if (draft) {
      matchedRecipe = result.recipes[0];

      return result.report;
    }

    stage = "persistence";

    // The write guard compares the exact JSON bytes from the snapshot, not re-encoded arrays.
    const rows = yield* decodeStoredContexts(recipes.results);
    const storedById = new Map(rows.map((row) => [row.id, row]));
    const proposedById = new Map(result.recipes.map((recipe) => [recipe.id, recipe]));

    const changed: {
      original: (typeof originals)[number];
      proposed: (typeof result.recipes)[number];
      stored: typeof StoredRecipeContext.Type;
      links: number;
      edits: number;
    }[] = [];

    for (const original of originals) {
      const stored = storedById.get(original.id);
      const proposed = proposedById.get(original.id);

      if (!stored || !proposed)
        return yield* new StoredDataError({ cause: new Error("Incomplete recipe match") });

      // Matching only changes links and suggestions. Positions distinguish repeated lines within a recipe.
      let links = 0;
      let edits = 0;

      for (const [position, ingredient] of proposed.ingredients.entries()) {
        const before = original.ingredients[position];

        if (ingredient.groceryItemId !== before.groceryItemId) links++;

        if (JSON.stringify(ingredient) !== JSON.stringify(before)) edits++;
      }

      if (edits) changed.push({ original, proposed, stored, links, edits });
    }

    console.info(
      JSON.stringify({
        event: "ingredient_matching_persisting",
        runId,
        changedRecipes: changed.length,
        proposedMatches: result.report.matched,
        elapsedMs: Math.round(performance.now() - started),
      }),
    );

    if (!changed.length && !publish) return result.report;

    const update = ({ original, proposed, stored }: (typeof changed)[number]) =>
      db
        .prepare(
          `UPDATE recipes SET ingredients=?
           WHERE id=? AND ingredients=? AND title=? AND description=? AND category=? AND instructions=?
             AND (SELECT version FROM grocery_revision WHERE id=1)=?
           RETURNING id`,
        )
        .bind(
          JSON.stringify(proposed.ingredients),
          original.id,
          stored.ingredients,
          original.title,
          original.description,
          original.category,
          stored.instructions,
          revision,
        );

    if (publish) {
      // Freeze timing at submission; each guarded miss adjusts the report in the same batch.
      result.report.totalMs = performance.now() - started;

      const batch = publish({
        when: "1",
        data: "?",
        bindings: [JSON.stringify({ ok: true, report: result.report })],
        snapshots: (receipt) => [
          ...changed.flatMap((change) => [
            update(change),
            db
              .prepare(`UPDATE mcp_idempotency SET result=json_set(result,
            '$.data.report.matched',json_extract(result,'$.data.report.matched')-?,
            '$.data.report.conflicts',json_extract(result,'$.data.report.conflicts')+?)
            WHERE changes()=0 AND json_extract(result,'$.receipt')=?`)
              .bind(change.links, change.edits, receipt),
          ]),
          db
            .prepare(
              `SELECT json_extract(result,'$.data.report') AS report FROM mcp_idempotency WHERE json_extract(result,'$.receipt')=?`,
            )
            .bind(receipt),
        ],
      });

      const saved = yield* database(() => db.batch(batch));

      const row = yield* decodeStored(Schema.Struct({ report: Schema.fromJsonString(MatchReportSchema) }))(
        saved[saved.length - 1].results[0],
      );

      return row.report;
    }

    const writes = yield* database(() => db.batch(changed.map(update)));

    const saved = yield* decodeMatchedIds(writes.flatMap((write) => write.results));
    const savedIds = new Set(saved.map(({ id }) => id));

    for (const { original, links, edits } of changed) {
      if (!savedIds.has(original.id)) {
        result.report.matched -= links;
        result.report.conflicts += edits;
      }
    }

    return result.report;
  }).pipe(
    Effect.tapError((error) =>
      record("matching_failure", { reason: matchingFailureReason(error), outcome: "error" }, error),
    ),
    Effect.tapError((error) =>
      Effect.sync(() => {
        console.error(
          JSON.stringify({
            event: "ingredient_matching_failed",
            runId,
            stage,
            reason: matchingFailureReason(error),
            elapsedMs: Math.round(performance.now() - started),
          }),
        );
      }),
    ),
  );

  const report = publish ? counts : { ...counts, totalMs: performance.now() - started };
  yield* record("matching_completed", {
    ...report,
    outcome: report.failed || report.conflicts ? "partial" : "complete",
  });
  console.info(
    JSON.stringify({
      event: "ingredient_matching_completed",
      runId,
      outcome: report.failed || report.conflicts ? "partial" : "complete",
      ...report,
    }),
  );

  return matchedRecipe ? { ok: true as const, report, recipe: matchedRecipe } : { ok: true as const, report };
});
