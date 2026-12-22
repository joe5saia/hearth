import type { Storage, Statement } from "./storage";
import { Array, Effect, Schema } from "effect";
import {
  HouseholdSchema,
  CollectionSchema,
  SavedCollectionSchema,
  SavedMealSchema,
  SavedShoppingOrderSchema,
  IdSchema,
  MealSchema,
  ShoppingListInputSchema,
  ShoppingListSchema,
  ShoppingListItemSchema,
  ShoppingPurchaseSchema,
  ShoppingAdditionsSchema,
  decideShoppingAddition,
  projectShoppingSources,
  shoppingSourceLimit,
  ShoppingItemPatchSchema,
  ShoppingOrderSchema,
  DateSchema,
  RecipeId,
  RecipeSchema,
  mealRecipeChange,
  type MealRecipeChange,
  type Collection,
  type Meal,
  type ShoppingAddition,
  type ShoppingOrder,
  type CalendarDate,
  type GroceryId,
} from "./domain";
import {
  acknowledged,
  execute,
  rowEvidence,
  versionStatement,
  database,
  decodeStored,
  ValidationError,
  MissingReference,
  Conflict,
  staleWrite,
  deleteVersion,
} from "./storage";
import { decodeRecipes, matchRecipeIngredients } from "./recipes";
import { decodeGroceries, getGroceries, matchGrocery } from "./groceries";
import { sampleRecipes, sampleStatements, sampleGroceries } from "./seed";
import { record } from "./observability";
import { preparePhoto } from "./photos";

const validate = <S extends Schema.Constraint>(schema: S, input: S["Encoded"], message: string) =>
  Schema.decodeEffect(schema)(input).pipe(Effect.mapError(() => new ValidationError({ message })));

const ok = { ok: true } as const;

const decodeCollection = decodeStored(SavedCollectionSchema);

const decodeCollections = decodeStored(Schema.Array(SavedCollectionSchema));

const decodeShoppingList = decodeStored(ShoppingListSchema);

const decodePurchases = decodeStored(Schema.Array(ShoppingPurchaseSchema));

const decodeShoppingItems = decodeStored(
  Schema.Array(
    Schema.Struct({
      ...ShoppingListItemSchema.fields,
      sources: Schema.fromJsonString(ShoppingListItemSchema.fields.sources),
    }),
  ),
);

const shoppingItemColumns =
  "list_id AS listId,grocery_id AS groceryId,checked,packages,sources,added_at AS addedAt,checked_at AS checkedAt";

const StoredMeal = Schema.Struct({
  ...SavedMealSchema.fields,
  recipe: Schema.NullOr(Schema.fromJsonString(RecipeSchema)),
});

const decodeMeal = decodeStored(SavedMealSchema);

const StoredShoppingOrder = Schema.Struct({
  revision: SavedShoppingOrderSchema.fields.revision,
  aisles: Schema.fromJsonString(ShoppingOrderSchema.fields.aisles),
  items: Schema.fromJsonString(ShoppingOrderSchema.fields.items),
});

const decodeShoppingOrder = decodeStored(StoredShoppingOrder);

const shoppingOrderSql = "SELECT aisles,items,revision FROM shopping_order WHERE id=1";

const decodeHouseholdRows = decodeStored(
  Schema.Struct({
    recipesAdded: Schema.Array(Schema.Struct({ id: RecipeId })),
    meals: Schema.Array(StoredMeal),
    shoppingLists: HouseholdSchema.fields.shoppingLists,
    shoppingOrder: StoredShoppingOrder,
  }),
);

const decodeHousehold = decodeStored(HouseholdSchema);

const decodeRevision = decodeStored(Schema.Struct({ revision: SavedShoppingOrderSchema.fields.revision }));

const decodeMealVersion = decodeStored(
  Schema.NullOr(
    Schema.Struct({
      revision: StoredMeal.fields.revision,
      recipeId: MealSchema.fields.recipeId,
      hasRecipe: Schema.Literals([0, 1]),
    }),
  ),
);

function mealStatement(
  db: Storage,
  { id, date, slot, scale, note }: Omit<Meal, "recipeId" | "recipe">,
  change: MealRecipeChange,
  revision: string | null,
) {
  const upsert = (recipe: string | null) =>
    versionStatement(db, {
      table: "meals",
      id,
      revision,
      capture: change._tag === "Capture",
      values: { recipeId: change.recipeId, date, slot, scale, note, recipe },
    });

  switch (change._tag) {
    case "Preserve":
      return db
        .prepare(`UPDATE meals SET date=?,slot=?,scale=?,note=?
        WHERE id=? AND revision=? AND recipeId IS ? AND recipe IS NOT NULL`)
        .bind(date, slot, scale, note, id, revision, change.recipeId);
    case "Capture":
    case "Clear":
      return upsert(null);
    case "Replace":
      return upsert(JSON.stringify(change.recipe));
  }
}

/** Loads and decodes a single transaction snapshot, retaining each collection's SQL ordering. */
export const getHousehold = Effect.fn("household.load")(function* (db: Storage) {
  // One batch keeps all eight reads in the same transaction snapshot.
  const snapshot = yield* database(() =>
    db.read([
      db.prepare("SELECT * FROM recipes ORDER BY title"),
      // Recipe writes upsert in place, so rowid order is addition order; data imports copy rows in rowid order.
      db.prepare("SELECT id FROM recipes ORDER BY rowid"),
      db.prepare("SELECT * FROM meals ORDER BY date,slot,id"),
      db.prepare("SELECT id,date,label,revision FROM shopping_lists ORDER BY date,created_at,id"),
      db.prepare(
        `SELECT ${shoppingItemColumns} FROM shopping_list_items ORDER BY list_id,added_at,grocery_id`,
      ),
      db.prepare("SELECT * FROM collections ORDER BY name"),
      db.prepare("SELECT * FROM groceries ORDER BY name,id"),
      db.prepare(shoppingOrderSql),
    ]),
  );

  const [recipes, recipesAdded, meals, lists, items, collections, groceries, shoppingOrder] = snapshot;

  yield* record("household_snapshot", {
    recipes: recipes.results.length,
    meals: meals.results.length,
    groceries: groceries.results.length,
  });

  const rows = yield* decodeHouseholdRows({
    recipesAdded: recipesAdded.results,
    meals: meals.results,
    shoppingLists: lists.results,
    shoppingOrder: shoppingOrder.results[0],
  });

  return yield* decodeHousehold({
    ...rows,
    recipes: yield* decodeRecipes(recipes.results),
    recipesAdded: rows.recipesAdded.map((row) => row.id),
    shoppingItems: yield* decodeShoppingItems(items.results),
    collections: yield* decodeCollections(collections.results),
    groceries: yield* decodeGroceries(groceries.results),
  });
});

/** Every dated list by date then ID, with how many groceries it holds and how many are picked up. */
export const listShoppingLists = Effect.fn("household.listShoppingLists")(function* (db: Storage) {
  const data = yield* getHousehold(db);

  return [...data.shoppingLists]
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
    .map((list) => {
      const rows = data.shoppingItems.filter((item) => item.listId === list.id);

      return {
        ...list,
        items: rows.length,
        checked: rows.filter((item) => item.checked === 1).length,
      };
    });
});

/** Lists decoded collections by name then ID, including legacy collection IDs. */
export const listCollections = Effect.fn("household.listCollections")(function* (db: Storage) {
  const rows = yield* database(() => db.prepare("SELECT * FROM collections ORDER BY name,id").all());

  const collections = yield* decodeCollections(rows.results);

  return { collections };
});

/** Upserts a trimmed collection name, enforcing new-write ID and unique-name constraints. */
export const saveCollection = Effect.fn("household.saveCollection")(function* (
  db: Storage,
  input: Collection,
  revision: string | null,
) {
  const message = "Add a collection name of 100 characters or less.";
  const collection = yield* validate(CollectionSchema, { ...input, name: input.name.trim() }, message);
  yield* validate(IdSchema, collection.id, message);

  const { data } = yield* execute(db, { collection, revision }, ({ collection, revision }) => ({
    replay: "ticket",
    admission: {
      kind: "changed",
      statement: versionStatement(db, {
        table: "collections",
        id: collection.id,
        revision,
        values: collection,
      }),
    },
    evidence: rowEvidence("collections", collection.id),
    miss: () =>
      new Conflict({
        message:
          "This collection changed, no longer exists, or its name is already in use. Reload before saving.",
      }),
  }));

  return { collection: yield* decodeCollection(data.collection) };
});

/** Deletes a collection; database triggers leave its recipes uncollected. */
export const deleteCollection = (db: Storage, id: string, expectedRevision: string | null) =>
  deleteVersion(db, "collections", id, expectedRevision);

/** Atomically captures/preserves a meal's independent recipe; explicit edits never update its source. */
export const saveMeal = Effect.fn("household.saveMeal")(function* (
  db: Storage,
  meal: Meal,
  revision: string | null,
) {
  const row = yield* database(() =>
    db
      .prepare("SELECT revision,recipeId,recipe IS NOT NULL AS hasRecipe FROM meals WHERE id=?")
      .bind(meal.id)
      .first(),
  );

  const current = yield* decodeMealVersion(row);

  if ((current?.revision ?? null) !== revision) return yield* staleWrite();

  const change = mealRecipeChange(meal, current?.hasRecipe ? current : null);

  if ("error" in change) return yield* new ValidationError({ message: change.error });

  if (change.recipeId !== null && change._tag !== "Preserve") {
    const source = yield* database(() =>
      db.prepare("SELECT id FROM recipes WHERE id=?").bind(change.recipeId).first(),
    );

    if (!source)
      return yield* new MissingReference({
        message: "That recipe no longer exists. Choose another recipe.",
      });
  }

  let prepared = change;
  const assets: Statement[] = [];

  if (change._tag === "Replace") {
    const photo = yield* preparePhoto(db, change.recipe.photo);
    const groceries = yield* getGroceries(db);

    const ingredients = change.recipe.ingredients.map((ingredient) => {
      // Historical links and explicit exclusions belong to the snapshot; only omissions request matching.
      if (ingredient.groceryItemId !== undefined) return ingredient;
      const match = matchGrocery(ingredient.name, groceries);

      return match ? { ...ingredient, groceryItemId: match.id, grocerySuggestions: undefined } : ingredient;
    });

    prepared = { ...change, recipe: { ...change.recipe, photo: photo.photo, ingredients } };
    assets.push(...photo.statements);
  }

  const { data } = yield* execute(db, { meal, prepared, revision }, ({ meal, prepared, revision }) => ({
    replay: "ticket",
    admission: { kind: "changed", statement: mealStatement(db, meal, prepared, revision) },
    evidence: rowEvidence("meals", meal.id),
    after: assets,
    miss: staleWrite,
  }));

  return { meal: yield* decodeMeal(data.meal) };
});

/** Deletes only the observed meal version. */
export const deleteMeal = (db: Storage, id: string, expectedRevision: string | null) =>
  deleteVersion(db, "meals", id, expectedRevision);

/** Compares only the note, preserving concurrent schedule and recipe edits. */
export const patchMealNote = Effect.fn("household.patchMealNote")(function* (
  db: Storage,
  id: string,
  input: { note: string; expectedNote: string },
) {
  yield* execute(db, { id, ...input }, ({ id, note, expectedNote }) => ({
    replay: "local",
    admission: {
      kind: "changed",
      statement: db
        .prepare("UPDATE meals SET note=? WHERE id=? AND note=? AND (recipe IS NOT NULL OR ? <> '')")
        .bind(note, id, expectedNote, note.trim()),
    },
    evidence: acknowledged,
    miss: staleWrite,
  }));

  return ok;
});

/** Creates or edits a list's date and label; a null expectation is create-only. */
export const saveShoppingList = Effect.fn("household.saveShoppingList")(function* (
  db: Storage,
  input: typeof ShoppingListInputSchema.Type,
  revision: string | null,
) {
  const list = yield* validate(
    ShoppingListInputSchema,
    input,
    "Choose a list date and a label of 100 characters or less.",
  );

  const { data } = yield* execute(db, { list, revision }, ({ list, revision }) => ({
    replay: "ticket",
    admission: {
      kind: "changed",
      statement: versionStatement(db, { table: "shopping_lists", id: list.id, revision, values: list }),
    },
    evidence: rowEvidence("shopping_lists", list.id),
    miss: staleWrite,
  }));

  return { list: yield* decodeShoppingList(data.list) };
});

/** Deletes the observed list version together with every item on it. */
export const deleteShoppingList = (db: Storage, id: string, expectedRevision: string | null) =>
  deleteVersion(db, "shopping_lists", id, expectedRevision);

const missingList = () =>
  new MissingReference({ message: "That shopping list no longer exists. Refresh to see the current lists." });

/** Reads one list, its purchases, products and store route in one snapshot. A missing list fails. */
export const getShoppingListItems = Effect.fn("household.getShoppingListItems")(function* (
  db: Storage,
  listId: string,
) {
  const [list, rows, groceries, order] = yield* database(() =>
    db.read([
      db.prepare("SELECT id,date,label,revision FROM shopping_lists WHERE id=?").bind(listId),
      db
        .prepare(
          `SELECT ${shoppingItemColumns} FROM shopping_list_items WHERE list_id=? ORDER BY added_at,grocery_id`,
        )
        .bind(listId),
      db
        .prepare(
          "SELECT * FROM groceries WHERE id IN (SELECT grocery_id FROM shopping_list_items WHERE list_id=?)",
        )
        .bind(listId),
      db.prepare(shoppingOrderSql),
    ]),
  );

  if (!list.results.length) return yield* missingList();

  return {
    list: yield* decodeShoppingList(list.results[0]),
    items: yield* decodeShoppingItems(rows.results),
    groceries: yield* decodeGroceries(groceries.results),
    shoppingOrder: yield* decodeShoppingOrder(order.results[0]),
  };
});

/**
 * A missing grocery, list or reviewed row rejects the batch. A changed purchase is a per-item
 * conflict: its count, check and sources stay untouched while other additions can succeed.
 */
export const addShoppingItems = Effect.fn("household.addShoppingItems")(function* (
  db: Storage,
  listId: string,
  input: readonly ShoppingAddition[],
  includeItems = false,
) {
  const validated = yield* validate(
    ShoppingAdditionsSchema,
    input,
    "Add between 1 and 500 groceries, each once, with whole package counts.",
  );

  const additions = validated.map((item) =>
    item.sources ? { ...item, sources: projectShoppingSources([], item.sources).incoming } : item,
  );

  for (const { groceryId, replace, expectedPurchase, attachOnly, packages, checked, sources } of additions) {
    if (attachOnly && (!sources?.length || replace || packages !== undefined || checked !== undefined))
      return yield* new ValidationError({
        message: "Attach sources without changing the package count or pickup status.",
      });

    if (
      expectedPurchase &&
      (!replace || expectedPurchase.listId !== listId || expectedPurchase.groceryId !== groceryId)
    )
      return yield* new ValidationError({
        message: "Review the replacement on the same shopping list and grocery before adding it.",
      });
  }

  const ids = JSON.stringify(additions.map((item) => item.groceryId));

  // D1 caps strings at 2 MB. Sixteen rows with 50 fully escaped sources each fit in one binding;
  // even 500 rows need only 32 bindings. Join the chunks before testing the whole batch.
  const chunks = Array.chunksOf(additions, 16).map((items) => JSON.stringify(items));

  const requested = `WITH chunks(payload) AS (VALUES ${chunks.map(() => "(?)").join(",")}), requested AS MATERIALIZED (
          SELECT g.id, old.packages AS saved, old.checked AS picked,
            json_extract(j.value,'$.packages') AS quantity,
            COALESCE(json_extract(j.value,'$.checked'),0) AS pickup,
            COALESCE(json_extract(j.value,'$.sources'),'[]') AS reasons,
            COALESCE(json_extract(j.value,'$.replace'),0) AS replacing,
            json_extract(j.value,'$.attachOnly') AS attaching,
            json_extract(j.value,'$.expectedPurchase.packages') AS expected_count,
            json_extract(j.value,'$.expectedPurchase.checked') AS expected_check
          FROM chunks CROSS JOIN json_each(chunks.payload) j
          LEFT JOIN groceries g ON g.id=json_extract(j.value,'$.groceryId')
          LEFT JOIN shopping_list_items old ON old.list_id=? AND old.grocery_id=g.id
        )`;

  const valid = `EXISTS (SELECT 1 FROM shopping_lists WHERE id=?)
          AND NOT EXISTS (SELECT 1 FROM requested WHERE id IS NULL OR (saved IS NULL AND (attaching OR expected_count IS NOT NULL)))`;

  const after = includeItems
    ? db
        .prepare(`SELECT ${shoppingItemColumns} FROM shopping_list_items
    WHERE list_id=? AND grocery_id IN (SELECT value FROM json_each(?))`)
        .bind(listId, ids)
    : undefined;

  // Every conflict is still an admitted result. Freeze its purchases before the merge.
  const saved = yield* execute(db, { listId, chunks, ids }, ({ listId, chunks, ids }) => {
    const known = db
      .prepare("SELECT id FROM groceries WHERE id IN (SELECT value FROM json_each(?))")
      .bind(ids);

    const list = db.prepare("SELECT id FROM shopping_lists WHERE id=?").bind(listId);

    return {
      replay: "ticket",
      admission: {
        kind: "predicate",
        statements: [known, list],
        test: { sql: `(${requested} SELECT ${valid})`, bindings: [...chunks, listId, listId] },
      },
      evidence: {
        sql: `json_object('before',(SELECT json_group_array(json_object('listId',list_id,'groceryId',grocery_id,
          'checked',checked,'packages',packages)) FROM shopping_list_items
          WHERE list_id=? AND grocery_id IN (SELECT value FROM json_each(?))))`,
        bindings: [listId, ids],
      },
      after: [
        db
          .prepare(`${requested}
        INSERT INTO shopping_list_items(list_id,grocery_id,checked,packages,sources,checked_at)
        SELECT ?,id,CASE WHEN saved IS NULL OR replacing THEN pickup ELSE picked END,
          COALESCE(quantity,saved,1),reasons,CASE WHEN pickup THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') END
        FROM requested
        WHERE ${valid}
          AND (saved IS NULL
            OR (replacing AND (expected_count IS NULL OR (saved=expected_count AND picked=expected_check)))
            OR (NOT replacing AND picked=0 AND (quantity IS NULL OR saved=quantity)))
        ON CONFLICT(list_id,grocery_id) DO UPDATE SET
          checked=excluded.checked,
          checked_at=CASE WHEN excluded.checked<>checked THEN excluded.checked_at ELSE checked_at END,
          packages=excluded.packages,
          sources=(SELECT json_group_array(json(value)) FROM (
            SELECT value FROM json_each(shopping_list_items.sources)
            UNION ALL SELECT value FROM json_each(excluded.sources)
              WHERE value NOT IN (SELECT value FROM json_each(shopping_list_items.sources))
            LIMIT ${shoppingSourceLimit}))`)
          .bind(...chunks, listId, listId, listId),
        ...(after ? [after] : []),
      ],
      miss(result) {
        if (result(known).results.length !== additions.length)
          return new MissingReference({
            message:
              "Some of those groceries no longer exist. Refresh the groceries before adding them; no items were added.",
          });

        return result(list).results.length ? missingPurchase() : missingList();
      },
    };
  });

  const result = yield* shoppingReceipt(additions, saved.data.before);

  return after ? { ...result, items: yield* decodeShoppingItems(saved.result(after).results) } : result;
});

const missingPurchase = () =>
  new MissingReference({
    message: "A reviewed grocery is no longer on this list. Refresh the list; no items were added.",
  });

/** The same pre-write rows determine the first response and any replay, even after a later shop. */
export const shoppingReceipt = Effect.fn("household.shoppingReceipt")(function* (
  additions: readonly ShoppingAddition[],
  before: typeof Schema.Json.Type,
) {
  const existing = new Map((yield* decodePurchases(before)).map((row) => [row.groceryId, row]));

  const added: GroceryId[] = [];
  const updated: GroceryId[] = [];
  const unchanged: GroceryId[] = [];
  const conflicts = [];

  for (const item of additions) {
    const decision = decideShoppingAddition(item, existing.get(item.groceryId));

    switch (decision.kind) {
      case "insert":
        added.push(item.groceryId);
        break;
      case "replace":
        updated.push(item.groceryId);
        break;
      case "sources":
        unchanged.push(item.groceryId);
        break;
      case "conflict": {
        if (!decision.prior) return yield* missingPurchase();
        const { groceryId, checked, packages } = decision.prior;
        conflicts.push({ groceryId, checked, packages });
        break;
      }
    }
  }

  return { added, updated, unchanged, conflicts };
});

/** Changes checked state or package count for a grocery already on a list; never adds it. */
export const setShoppingItem = Effect.fn("household.setShoppingItem")(function* (
  db: Storage,
  listId: string,
  groceryId: GroceryId,
  input: typeof ShoppingItemPatchSchema.Type,
) {
  const patch = yield* validate(
    ShoppingItemPatchSchema,
    input,
    "Choose checked or unchecked and a whole package count.",
  );

  yield* execute(db, { listId, groceryId, patch }, ({ listId, groceryId, patch }) => {
    const existing = db
      .prepare("SELECT 1 FROM shopping_list_items WHERE list_id=? AND grocery_id=?")
      .bind(listId, groceryId);

    const update = db
      .prepare(
        `UPDATE shopping_list_items SET
          checked=COALESCE(?3,checked),
          checked_at=CASE WHEN ?3 IS NULL OR ?3=checked THEN checked_at
            WHEN ?3=1 THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') ELSE NULL END,
          packages=COALESCE(?4,packages)
        WHERE list_id=?1 AND grocery_id=?2 AND (?5 IS NULL OR packages=?5)`,
      )
      .bind(listId, groceryId, patch.checked ?? null, patch.packages ?? null, patch.expectedPackages ?? null);

    return {
      replay: "ticket",
      admission: { kind: "changed", statement: update },
      evidence: acknowledged,
      after: [existing],
      miss: (result) =>
        result(existing).results.length
          ? new Conflict({
              message:
                "The amount changed while you were editing. Cancel and reopen the amount to edit the latest count.",
            })
          : new MissingReference({
              message: "That grocery is no longer on this list. Refresh the list before changing it.",
            }),
    };
  });

  return ok;
});

/** Deletes groceries from one list; groceries already absent are ignored. */
export const removeShoppingItems = Effect.fn("household.removeShoppingItems")(function* (
  db: Storage,
  listId: string,
  groceryIds: readonly GroceryId[],
) {
  const { data } = yield* execute(db, { listId, groceryIds }, ({ listId, groceryIds }) => ({
    replay: "ticket",
    admission: {
      kind: "atomic",
      statements: [
        db
          .prepare(
            "DELETE FROM shopping_list_items WHERE list_id=? AND grocery_id IN (SELECT value FROM json_each(?))",
          )
          .bind(listId, JSON.stringify(groceryIds)),
      ],
    },
    evidence: { sql: "json_object('removed',changes())", bindings: [] },
    miss: staleWrite,
  }));

  return yield* decodeStored(Schema.Struct({ removed: Schema.Int }))(data);
});

/** Replaces both saved shopping sequences after validating uniqueness and size. */
export const setShoppingOrder = Effect.fn("household.setShoppingOrder")(function* (
  db: Storage,
  input: ShoppingOrder,
  revision: string | null,
) {
  const order = yield* validate(ShoppingOrderSchema, input, "Shopping order must contain unique strings.");

  const { data } = yield* execute(db, { order, revision }, ({ order, revision }) => ({
    replay: "ticket",
    admission: {
      kind: "changed",
      statement: versionStatement(db, {
        table: "shopping_order",
        id: 1,
        revision,
        values: { aisles: JSON.stringify(order.aisles), items: JSON.stringify(order.items) },
      }),
    },
    evidence: {
      sql: `(SELECT json_object('ok',json('true'),'revision',revision) FROM shopping_order WHERE id=1)`,
      bindings: [],
    },
    miss: staleWrite,
  }));

  const token = yield* decodeRevision(data);

  return { ...ok, ...token };
});

/** Adds the entire sample week only if the recipe catalog is empty at commit. */
export const addDemoData = Effect.fn("household.addDemoData")(function* (db: Storage, today: CalendarDate) {
  yield* validate(DateSchema, today, "Choose a valid sample week.");
  const groceries = yield* getGroceries(db);

  const additions = sampleGroceries.filter(
    (sample) =>
      !groceries.some(
        (grocery) =>
          grocery.id === sample.id || sample.aliases.some((alias) => matchGrocery(alias, [grocery])),
      ),
  );

  const linkedSamples = yield* matchRecipeIngredients(db, sampleRecipes, [...groceries, ...additions]);
  yield* execute(db, { today, additions, linkedSamples }, ({ today, additions, linkedSamples }) => {
    const { admission, following } = sampleStatements(db, today, additions, linkedSamples);

    return {
      replay: "ticket",
      admission: { kind: "changed", statement: admission },
      evidence: acknowledged,
      after: following,
      miss: () => new Conflict({ message: "Sample recipes are only added to an empty household." }),
    };
  });

  return ok;
});
