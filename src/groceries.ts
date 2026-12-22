import type { Storage } from "./storage";
import { Effect, Schema } from "effect";
import {
  Conflict,
  MissingReference,
  ValidationError,
  acknowledged,
  execute,
  rowEvidence,
  versionStatement,
  deleteVersion,
  database,
  decodeStored,
  staleWrite,
} from "./storage";
import {
  GroceryItemSchema,
  SavedGrocerySchema,
  RenameAisleSchema,
  type GroceryItem,
  type GroceryDraft,
  type Ingredient,
  type GroceryId,
} from "./domain";

const normalize = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();

/** Browser-safe exact name/alias matching; ambiguous or blank names have no match. */
export function matchGrocery<T extends GroceryItem>(name: string, groceries: readonly T[]): T | undefined {
  const key = normalize(name);

  if (!key) return undefined;

  const matches = groceries.filter((item) =>
    [item.name, ...item.aliases].some((alias) => normalize(alias) === key),
  );

  return matches.length === 1 ? matches[0] : undefined;
}

/** SQL representation with aliases stored as JSON text. */
export type GroceryRow = Omit<GroceryDraft, "aliases"> & { aliases: string };

const StoredGrocery = Schema.Struct({
  ...SavedGrocerySchema.fields,
  aliases: Schema.fromJsonString(GroceryItemSchema.fields.aliases),
});

/** Decodes untrusted SQL grocery rows, including their JSON aliases. */
export const decodeGroceries = decodeStored(Schema.Array(StoredGrocery));

/** Reads validated catalog items in name/ID order. */
export const getGroceries = Effect.fn("groceries.getGroceries")(function* (db: Storage) {
  const rows = yield* database(() => db.prepare("SELECT * FROM groceries ORDER BY name,id").all());

  return yield* decodeGroceries(rows.results);
});

/** Matches omitted links, preserves explicit null, and rejects missing explicit grocery IDs. */
export const linkIngredients = Effect.fn("groceries.linkIngredients")(function* (
  ingredients: readonly Ingredient[],
  groceries: readonly GroceryItem[],
) {
  return yield* Effect.forEach(ingredients, (ingredient) =>
    Effect.gen(function* () {
      if (ingredient.groceryItemId !== undefined) {
        if (
          ingredient.groceryItemId !== null &&
          !groceries.some((item) => item.id === ingredient.groceryItemId)
        )
          return yield* new MissingReference({
            message: "That grocery item no longer exists. No recipes were changed.",
          });

        return { ...ingredient, grocerySuggestions: undefined };
      }

      const match = matchGrocery(ingredient.name, groceries);

      const suggestions = ingredient.grocerySuggestions?.filter((id) =>
        groceries.some((item) => item.id === id),
      );

      return match
        ? { ...ingredient, groceryItemId: match.id, grocerySuggestions: undefined }
        : { ...ingredient, grocerySuggestions: suggestions?.length ? suggestions : undefined };
    }),
  );
});

const validGrocery = (item: GroceryItem) =>
  Schema.decodeEffect(GroceryItemSchema)(item).pipe(
    Effect.mapError(
      () => new ValidationError({ message: "Check the grocery name, package quantity, unit, and URL." }),
    ),
    Effect.map((decoded) => ({ ...decoded, name: decoded.name.trim(), aisle: decoded.aisle.trim() })),
  );

/** Validates and upserts a catalog item, trimming its display name and aisle. */
export const saveGrocery = Effect.fn("groceries.saveGrocery")(function* (
  db: Storage,
  item: GroceryItem,
  revision: string | null,
) {
  const grocery = yield* validGrocery(item);

  const { data } = yield* execute(db, { grocery, revision }, ({ grocery, revision }) => ({
    replay: "ticket",
    admission: { kind: "changed", statement: groceryStatement(db, grocery, revision) },
    evidence: rowEvidence("groceries", grocery.id),
    miss: staleWrite,
  }));

  return { grocery: yield* decodeStored(SavedGrocerySchema)(data.grocery) };
});

/** A missing list refuses the draft at preflight. A list removed later leaves the catalog save intact. */
export const saveGroceryToList = Effect.fn("groceries.saveGroceryToList")(function* (
  db: Storage,
  item: GroceryItem,
  listId: string,
  revision: string | null,
) {
  const grocery = yield* validGrocery(item);

  const list = yield* database(() =>
    db.prepare("SELECT 1 FROM shopping_lists WHERE id=?").bind(listId).first(),
  );

  if (!list)
    return yield* new MissingReference({
      message: "That shopping list no longer exists. Refresh to see the current lists; nothing was saved.",
    });

  const entry = db
    .prepare("SELECT 1 FROM shopping_list_items WHERE list_id=? AND grocery_id=?")
    .bind(listId, grocery.id);

  const { data, result } = yield* execute(
    db,
    { grocery, revision, listId },
    ({ grocery, revision, listId }) => ({
      replay: "local",
      admission: { kind: "changed", statement: groceryStatement(db, grocery, revision) },
      evidence: rowEvidence("groceries", grocery.id),
      onChange: (when) =>
        db
          .prepare(
            `INSERT INTO shopping_list_items(list_id,grocery_id) SELECT ?1,?2
            WHERE ${when} AND EXISTS (SELECT 1 FROM shopping_lists WHERE id=?1)
            ON CONFLICT(list_id,grocery_id) DO UPDATE SET checked=0,checked_at=NULL`,
          )
          .bind(listId, grocery.id),
      after: [entry],
      miss: staleWrite,
    }),
  );

  return {
    outcome: result(entry).results.length ? ("listed" as const) : ("catalogOnly" as const),
    grocery: yield* decodeStored(SavedGrocerySchema)(data.grocery),
  };
});

/** A catalog insert must explicitly supply null; an edit must identify the observed version. */
function groceryStatement(db: Storage, grocery: GroceryItem, revision: string | null) {
  return versionStatement(db, {
    table: "groceries",
    id: grocery.id,
    revision,
    values: { ...grocery, aliases: JSON.stringify(grocery.aliases) },
  });
}

/** Atomically renames an aisle and its saved position, rejecting an occupied target. */
export const renameAisle = Effect.fn("groceries.renameAisle")(function* (
  db: Storage,
  input: typeof RenameAisleSchema.Type,
) {
  const decoded = yield* Schema.decodeEffect(RenameAisleSchema)(input).pipe(
    Effect.mapError(() => new ValidationError({ message: "Enter an aisle name up to 150 characters." })),
  );

  const from = decoded.from;
  const to = decoded.to.trim();

  if (from === to) return { ok: true as const };

  yield* execute(db, { from, to }, ({ from, to }) => ({
    replay: "local",
    admission: {
      kind: "changed",
      statement: db
        .prepare(
          "UPDATE groceries SET aisle=? WHERE aisle=? AND NOT EXISTS (SELECT 1 FROM groceries WHERE aisle=?)",
        )
        .bind(to, from, to),
    },
    evidence: acknowledged,
    onChange: (when) =>
      db
        .prepare(`UPDATE shopping_order SET aisles=(
            SELECT json_group_array(aisle) FROM (
              SELECT CASE WHEN value=? THEN ? ELSE value END AS aisle
              FROM json_each(shopping_order.aisles)
              GROUP BY aisle ORDER BY MIN(CAST(key AS INTEGER))
            )
          ) WHERE id=1 AND ${when}`)
        .bind(from, to),
    miss: () =>
      new Conflict({
        message: "That aisle no longer exists or the new name is already in use.",
      }),
  }));

  return { ok: true as const };
});

/** Atomically deletes a grocery, unlinks recipe ingredients, and removes it from every shopping list. */
export const deleteGrocery = (db: Storage, id: GroceryId, revision: string | null) =>
  deleteVersion(db, "groceries", id, revision);
