import { Effect, Schema, Struct } from "effect";
import {
  IngredientSchema,
  matchesRecipeSearch,
  RecipeFields,
  RecipeSchema,
  SavedRecipeSchema,
  RecipeWriteSchema,
  RecipeId,
  type Recipe,
  type RecipeDraft,
  type GroceryItem,
} from "./domain";
import { getGroceries, linkIngredients } from "./groceries";
import {
  Conflict,
  MissingReference,
  NotFound,
  Publication,
  ValidationError,
  commit,
  database,
  decodeStored,
  staleWrite,
  checkRevision,
} from "./storage";
import { importRecipe } from "./recipe-import";
import { record } from "./observability";
import { preparePhoto } from "./photos";

/** SQL representation with JSON-encoded ingredient and instruction columns. */
export type RecipeRow = Omit<RecipeDraft, "ingredients" | "instructions"> & {
  ingredients: string;
  instructions: string;
};

/** Decodes untrusted SQL recipe rows, including JSON columns, without write-only size limits. */
export const decodeRecipes = decodeStored(
  Schema.Array(
    Schema.Struct({
      ...SavedRecipeSchema.fields,
      ingredients: Schema.fromJsonString(RecipeSchema.fields.ingredients),
      instructions: Schema.fromJsonString(RecipeSchema.fields.instructions),
    }),
  ),
);

/** Builds a conditional write; null permits creation only, never replacement. */
export function recipeStatement(db: D1Database, recipe: Recipe, expectedRevision: string | null) {
  return db
    .prepare(`INSERT INTO recipes (id,title,description,servings,minutes,category,photo,source,ingredients,instructions)
    SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10 WHERE ?11 IS NULL OR EXISTS (SELECT 1 FROM recipes WHERE id=?1 AND revision=?11)
    ON CONFLICT(id) DO UPDATE SET title=excluded.title,description=excluded.description,
    servings=excluded.servings,minutes=excluded.minutes,category=excluded.category,photo=excluded.photo,
    source=excluded.source,ingredients=excluded.ingredients,instructions=excluded.instructions
    WHERE recipes.revision=?11`)
    .bind(
      recipe.id,
      recipe.title.trim(),
      recipe.description,
      recipe.servings,
      recipe.minutes,
      recipe.category,
      recipe.photo,
      recipe.source,
      JSON.stringify(recipe.ingredients),
      JSON.stringify(recipe.instructions),
      expectedRevision,
    );
}

const recipesById = Effect.fn("recipes.byId")(function* (db: D1Database, ids: readonly RecipeId[]) {
  const rows = yield* database(() =>
    db
      .prepare(`SELECT * FROM recipes WHERE id IN (${ids.map(() => "?").join(",")})`)
      .bind(...ids)
      .all(),
  );

  const recipes = yield* decodeRecipes(rows.results);
  const byId = new Map(recipes.map((recipe) => [recipe.id, recipe]));

  return { byId, missingIds: ids.filter((id) => !byId.has(id)) };
});

/** Reads recipes in requested ID order, reporting absent IDs separately. */
export const getRecipes = Effect.fn("recipes.getRecipes")(function* (
  db: D1Database,
  ids: readonly RecipeId[],
) {
  if (!ids.length) return { recipes: [], missingIds: [] };

  const { byId, missingIds } = yield* recipesById(db, ids);

  return {
    recipes: ids.flatMap((id) => {
      const recipe = byId.get(id);

      return recipe === undefined ? [] : [recipe];
    }),
    missingIds,
  };
});

const decodeSearchRows = decodeStored(
  Schema.Array(
    Schema.Struct({
      id: RecipeId,
      revision: Schema.NonEmptyString,
      title: RecipeFields.fields.title,
      ingredients: Schema.fromJsonString(Schema.Array(IngredientSchema)),
    }),
  ),
  { onExcessProperty: "error" },
);

/**
 * Finds recipes the way the app's search does, by title and ingredient names, ordered by title then ID.
 * Returns one page of summaries with the total match count and how many recipes were searched.
 */
export const searchRecipes = Effect.fn("recipes.searchRecipes")(function* (
  db: D1Database,
  query: string,
  page: { readonly limit: number; readonly offset: number },
) {
  const rows = yield* database(() =>
    db.prepare("SELECT id,revision,title,ingredients FROM recipes ORDER BY title,id").all(),
  );

  const matching = (yield* decodeSearchRows(rows.results)).filter((row) => matchesRecipeSearch(row, query));

  return {
    recipes: matching.slice(page.offset, page.offset + page.limit),
    total: matching.length,
    searched: rows.results.length,
  };
});

/** Links omitted ingredient identities; explicit null keeps an ingredient unlinked. */
export const matchRecipeIngredients = Effect.fn("recipes.matchRecipeIngredients")(function* (
  db: D1Database,
  recipes: readonly Recipe[],
  groceries?: readonly GroceryItem[],
) {
  const catalog = groceries ?? (yield* getGroceries(db));

  return yield* Effect.forEach(recipes, (recipe) =>
    Effect.gen(function* () {
      return {
        ...recipe,
        ingredients: yield* linkIngredients(recipe.ingredients, catalog),
      };
    }),
  );
});

const decodeCollectionNames = decodeStored(Schema.Array(Schema.Struct({ name: Schema.String })));

function validateCollections(db: D1Database, names: readonly string[]) {
  return Effect.gen(function* () {
    if (!names.some((name) => name !== "")) return;

    const collections = yield* database(() => db.prepare("SELECT name FROM collections").all());

    const namesInStorage = yield* decodeCollectionNames(collections.results);

    const existing = new Set(namesInStorage.map((collection) => collection.name));

    if (names.some((name) => name !== "" && !existing.has(name)))
      return yield* new MissingReference({
        message:
          "A collection no longer exists. Choose an existing collection name or use an empty string for Uncollected. No recipes were changed.",
      });
  });
}

const decodeRecipe = (recipe: RecipeDraft, message: string) =>
  Schema.decodeEffect(RecipeWriteSchema)(recipe).pipe(
    Effect.mapError(() => new ValidationError({ message })),
  );

const snapshots = (db: D1Database, receipt: string) =>
  db.prepare("SELECT recipe FROM marcus_action_recipes WHERE receipt=? ORDER BY position").bind(receipt);

const decodeSnapshots = decodeStored(
  Schema.Array(Schema.Struct({ recipe: Schema.fromJsonString(SavedRecipeSchema) })),
);

// RETURNING runs before the revision triggers. Select after every write, still inside the batch.
const saveBatch = Effect.fn("recipes.saveBatch")(function* (
  db: D1Database,
  ids: readonly RecipeId[],
  writes: D1PreparedStatement[],
  assets: D1PreparedStatement[],
) {
  const requested = JSON.stringify(ids);
  const source = `FROM json_each(?) requested JOIN recipes ON recipes.id=requested.value`;
  const publish = yield* Publication;

  // For a ticket, answer directly from the ordered audit rows, just as on replay.
  const result = publish
    ? publish({
        snapshots: (receipt) => [
          ...assets,
          db
            .prepare(`INSERT INTO marcus_action_recipes(receipt,position,recipe)
      SELECT ?,requested.key,json_object('id',recipes.id,'revision',revision,'title',title,
        'description',description,'servings',servings,'minutes',minutes,'category',category,
        'photo',photo,'source',source,'ingredients',json(ingredients),'instructions',json(instructions))
      ${source} WHERE EXISTS (SELECT 1 FROM marcus_actions WHERE receipt=?)`)
            .bind(receipt, requested, receipt),
          snapshots(db, receipt),
        ],
      })
    : [...assets, db.prepare(`SELECT recipes.* ${source} ORDER BY requested.key`).bind(requested)];

  const batch = yield* database(() => db.batch([...writes, ...result]));

  if (!batch[0].meta.changes) return yield* staleWrite();
  const rows = batch[batch.length - 1].results;

  return publish ? (yield* decodeSnapshots(rows)).map(({ recipe }) => recipe) : yield* decodeRecipes(rows);
});

/** Replays the batch even if the household subsequently edited or deleted every recipe. */
export const replayRecipes = Effect.fn("recipes.replay")(function* (db: D1Database, receipt: string) {
  const rows = yield* database(() => snapshots(db, receipt).all());

  return (yield* decodeSnapshots(rows.results)).map(({ recipe }) => recipe);
});

/** Validates and links all recipes before atomically creating them with fresh IDs. */
export const createRecipes = Effect.fn("recipes.createRecipes")(function* (
  db: D1Database,
  inputs: readonly Omit<Recipe, "id">[],
) {
  if (!inputs.length) return { recipes: [] };

  const linked = yield* matchRecipeIngredients(
    db,
    inputs.map((input) => ({
      ...input,
      id: RecipeId.make(crypto.randomUUID()),
      title: input.title.trim(),
    })),
  );

  const recipes = yield* Effect.forEach(linked, (recipe) =>
    decodeRecipe(
      recipe,
      "Invalid recipe: check title, quantities, instructions, category, and URLs. No recipes were created.",
    ),
  );

  yield* validateCollections(
    db,
    recipes.map((recipe) => recipe.category),
  );

  const prepared = yield* Effect.forEach(recipes, (recipe) =>
    Effect.gen(function* () {
      const { photo, statements } = yield* preparePhoto(db, recipe.photo);

      return { recipe: { ...recipe, photo }, statements };
    }),
  );

  const ids = recipes.map((recipe) => recipe.id);
  const writes = prepared.map(({ recipe }) => recipeStatement(db, recipe, null));
  const assets = prepared.flatMap(({ statements }) => statements);

  return { recipes: yield* saveBatch(db, ids, writes, assets) };
});

type RecipePatch = {
  readonly id: RecipeId;
  readonly expectedRevision: string;
  readonly changes: Partial<typeof RecipeFields.Type>;
};

/** Patches supplied columns in one guarded statement; any stale version rejects the entire batch. */
export const updateRecipes = Effect.fn("recipes.updateRecipes")(function* (
  db: D1Database,
  updates: readonly RecipePatch[],
) {
  if (!updates.length) return { recipes: [], missingIds: [] };

  const ids = updates.map((update) => update.id);
  const { byId, missingIds } = yield* recipesById(db, ids);

  if (missingIds.length)
    return yield* new NotFound({
      message: `Recipes not found: ${missingIds.join(", ")}. No recipes were updated.`,
    });

  const targets = [];

  for (const { id, expectedRevision, changes } of updates) {
    const recipe = byId.get(id);

    if (recipe?.revision !== expectedRevision) return yield* staleWrite();
    targets.push({ recipe, expectedRevision, changes });
  }

  const groceries = targets.some(({ changes }) => changes.ingredients !== undefined)
    ? yield* getGroceries(db)
    : [];

  const linked = yield* Effect.forEach(targets, (target) =>
    Effect.gen(function* () {
      const { changes } = target;

      if (changes.ingredients === undefined) return target;

      const ingredients = yield* linkIngredients(changes.ingredients, groceries);

      return { ...target, changes: { ...changes, ingredients } };
    }),
  );

  const patches: RecipePatch[] = [];

  for (const { recipe, expectedRevision, changes } of linked) {
    const decoded = yield* decodeRecipe(
      { ...recipe, ...changes },
      "Invalid changes: check title, quantities, instructions, category, and URLs. No recipes were updated.",
    );

    // Validate the whole replacement, but only authorize the fields the caller supplied.
    patches.push({ id: recipe.id, expectedRevision, changes: Struct.pick(decoded, Struct.keys(changes)) });
  }

  yield* validateCollections(
    db,
    patches.flatMap(({ changes }) => (changes.category === undefined ? [] : [changes.category])),
  );

  const prepared = yield* Effect.forEach(patches, (patch) =>
    Effect.gen(function* () {
      if (patch.changes.photo === undefined) return { patch, statements: [] };
      const { photo, statements } = yield* preparePhoto(db, patch.changes.photo);

      return { patch: { ...patch, changes: { ...patch.changes, photo } }, statements };
    }),
  );

  // MATERIALIZED freezes the complete version check before the first row's trigger rotates its token.
  // A single UPDATE avoids later batch statements observing earlier token rotations.
  const columns = Struct.keys(RecipeFields.fields);

  const write = db
    .prepare(`
      WITH patches(value) AS MATERIALIZED (VALUES ${prepared.map(() => "(?)").join(",")}),
      guard AS MATERIALIZED (SELECT NOT EXISTS (
        SELECT 1 FROM patches LEFT JOIN recipes ON recipes.id=json_extract(value,'$.id')
        WHERE recipes.id IS NULL OR recipes.revision IS NOT json_extract(value,'$.expectedRevision')
      ) AS valid)
      UPDATE recipes SET ${columns
        .map(
          (column) => `${column}=CASE
        WHEN json_type(value,'$.changes.${column}') IS NOT NULL
        THEN json_extract(value,'$.changes.${column}')
        ELSE ${column} END`,
        )
        .join(",")}
      FROM patches WHERE (SELECT valid FROM guard) AND recipes.id=json_extract(value,'$.id')
    `)
    .bind(
      // D1 limits each string to 2 MB; keep individually validated patches in separate bindings.
      ...prepared.map(({ patch }) => JSON.stringify(patch)),
    );

  const assets = prepared.flatMap(({ statements }) => statements);

  return { recipes: yield* saveBatch(db, ids, [write], assets), missingIds: [] };
});

/**
 * Whether a saved recipe, or a meal's recipe snapshot, has ingredient sections. Reads only; callers
 * still rely on the revision guard, which fails if sections were added after this read.
 */
export function hasStoredSections(db: D1Database, kind: "recipe" | "meal", id: string) {
  const sql =
    kind === "recipe"
      ? "SELECT 1 AS found FROM recipes, json_each(recipes.ingredients) WHERE recipes.id=? AND json_extract(json_each.value,'$.section') IS NOT NULL LIMIT 1"
      : "SELECT 1 AS found FROM meals, json_each(meals.recipe,'$.ingredients') WHERE meals.id=? AND json_extract(json_each.value,'$.section') IS NOT NULL LIMIT 1";

  return database(() => db.prepare(sql).bind(id).first()).pipe(Effect.map((row) => row !== null));
}

export const saveRecipe = Effect.fn("recipes.saveRecipe")(function* (
  db: D1Database,
  recipe: Recipe,
  expectedRevision: string | null,
) {
  const revision = yield* checkRevision(db, "recipes", recipe.id, expectedRevision);

  const decoded = yield* decodeRecipe(
    recipe,
    "Check your recipe: add a title, positive quantities, ingredients, instructions, and valid URLs.",
  );

  if (decoded.category) {
    const collection = yield* database(() =>
      db.prepare("SELECT id FROM collections WHERE name=? COLLATE BINARY").bind(decoded.category).first(),
    );

    if (!collection)
      return yield* new MissingReference({
        message: "That collection no longer exists. Choose another collection.",
      });
  }

  const [linked] = yield* matchRecipeIngredients(db, [decoded]);
  const photo = yield* preparePhoto(db, linked.photo);

  // Existence check, guarded write and assets share one transaction; concurrent creates cannot both win.
  const [existing, saved] = yield* database(() =>
    db.batch([
      db.prepare("SELECT id FROM recipes WHERE id=?").bind(linked.id),
      recipeStatement(db, { ...linked, photo: photo.photo }, revision),
      ...photo.statements,
    ]),
  );

  if (!saved.meta.changes) return yield* staleWrite();

  return { ok: true as const, created: !existing.results.length };
});

/** Deletes the observed recipe version; the database detaches meals without changing their snapshots. */
export const deleteRecipe = Effect.fn("recipes.deleteRecipe")(function* (
  db: D1Database,
  id: RecipeId,
  revision: string | null,
) {
  const [result] = yield* commit(db, [
    db.prepare("DELETE FROM recipes WHERE id=? AND revision=?").bind(id, revision),
  ]);

  if (!result.meta.changes)
    return yield* new Conflict({
      message: "This recipe changed or no longer exists. Reload before deleting it.",
    });

  return { ok: true as const };
});

/** Downloads and validates an import draft without persisting it. */
export const importRecipeDraft = Effect.fn("recipe.import")(
  function* (url: string) {
    if (url.length > 4000) return yield* new ValidationError({ message: "That URL is too long." });

    const result = yield* importRecipe(url.trim()).pipe(
      Effect.mapError((error) => new ValidationError({ message: error.message })),
      Effect.withSpan("import.download_parse"),
    );

    const recipe = yield* Schema.decodeEffect(RecipeSchema)(result.recipe).pipe(
      Effect.mapError(
        () =>
          new ValidationError({
            message: "This recipe contains missing or unsupported fields. Please add it manually.",
          }),
      ),
    );

    yield* record("import_completed", { ingredients: recipe.ingredients.length, outcome: "success" });

    return { recipe, warnings: result.warnings };
  },
  Effect.tapError(() => record("import_failure", { reason: "invalid_or_unavailable", outcome: "rejected" })),
);
