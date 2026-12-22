import { Context, Effect, Option, Schema } from "effect";
import { SavedMealSchema, SavedGrocerySchema, SavedCollectionSchema, ShoppingListSchema } from "./domain";
import { record } from "./observability";

/** Caller input failed validation; message is safe for public responses. */
export class ValidationError extends Schema.TaggedError<ValidationError>()("ValidationError", {
  message: Schema.String,
}) {}

/** A requested related household resource is absent. */
export class MissingReference extends Schema.TaggedError<MissingReference>()("MissingReference", {
  message: Schema.String,
}) {}

/** A requested resource was not found; transports retain their existing status mapping. */
export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", { message: Schema.String }) {}

/** Current household state prevents the operation; message describes the public conflict. */
export class Conflict extends Schema.TaggedError<Conflict>()("Conflict", { message: Schema.String }) {}

/** Safe recovery for stale, deleted, and duplicate-create writes. */
export const staleWrite = () =>
  new Conflict({
    message:
      "This item changed or no longer exists. Reload the latest household before saving or deleting; your changes were not applied.",
  });

/** Rejects old clients with document-reload guidance, not just a household refetch. */
export const requireRevision = (revision: string | null | undefined) =>
  revision === undefined
    ? Effect.fail(
        new Conflict({
          message:
            "Reload the app to get the latest version before saving or deleting; no changes were applied.",
        }),
      )
    : Effect.succeed(revision);

/** Prioritizes stale-draft recovery over related-resource validation; final writes must still guard atomically. */
export const checkRevision = Effect.fn("storage.checkRevision")(function* (
  db: D1Database,
  table: "recipes" | "meals",
  id: string,
  revision: string | null,
) {
  const valid = yield* database(() =>
    db
      .prepare(`SELECT 1 WHERE
      (?2 IS NULL AND NOT EXISTS (SELECT 1 FROM ${table} WHERE id=?1))
      OR EXISTS (SELECT 1 FROM ${table} WHERE id=?1 AND revision=?2)`)
      .bind(id, revision)
      .first(),
  );

  if (!valid) return yield* staleWrite();

  return revision;
});

// Only these columns can be replaced. Never derive identifiers or a replacement set from a request.
const columns = {
  recipes: [
    "title",
    "description",
    "servings",
    "minutes",
    "category",
    "photo",
    "source",
    "ingredients",
    "instructions",
  ],
  meals: ["recipeId", "date", "slot", "scale", "note", "recipe"],
  groceries: ["name", "url", "aisle", "quantity", "unit", "aliases"],
  shopping_lists: ["date", "label"],
  collections: ["name"],
  shopping_order: ["aisles", "items"],
} as const;

type Table = keyof typeof columns;

type Version = {
  [K in Table]: {
    readonly table: K;
    readonly id: K extends "shopping_order" ? 1 : string;
    readonly revision: string | null;
    readonly values: Readonly<Record<(typeof columns)[K][number], string | number | null>>;
  } & (K extends "meals" ? { readonly capture: boolean } : {});
}[Table];

/** Creates only on null, replaces only a live version. Additional domain checks share the same statement. */
export function versionStatement(db: D1Database, target: Version) {
  const { table, id, revision, values } = target;
  const fields: readonly string[] = columns[table];
  const value: Readonly<Record<string, string | number | null>> = values;
  const args: (string | number | null)[] = [id, revision];
  const parameter = (field: string) => `?${fields.indexOf(field) + 3}`;
  const recipe = parameter("recipeId");

  const condition =
    table === "meals"
      ? `${recipe} IS NULL OR EXISTS (SELECT 1 FROM recipes WHERE id=${recipe})`
      : table === "collections"
        ? `NOT EXISTS (SELECT 1 FROM collections WHERE name=${parameter("name")} AND id<>?1)`
        : "1";

  const input = fields.map((field) => {
    if (field === "recipe" && table === "meals" && target.capture)
      return `(SELECT json_object('id',id,'title',title,'description',description,'servings',servings,
        'minutes',minutes,'category',category,'photo',photo,'source',source,
        'ingredients',json(ingredients),'instructions',json(instructions)) FROM recipes WHERE id=${recipe})`;

    return `?${args.push(value[field])}`;
  });

  // The meal intent trigger distinguishes explicit relinking from a legacy writer by revision.
  const rotate = table === "meals" ? ", revision=lower(hex(randomblob(16)))" : "";

  return db
    .prepare(`INSERT INTO ${table}(id,${fields.join(",")}) SELECT ?1,${input.join(",")}
    WHERE (${condition}) AND (?2 IS NULL OR EXISTS (SELECT 1 FROM ${table} WHERE id=?1 AND revision=?2))
    ON CONFLICT(id) DO UPDATE SET ${fields.map((field) => `${field}=excluded.${field}`).join(",")}${rotate}
    WHERE ${table}.revision=?2`)
    .bind(...args);
}

// MCP also returns JSON text. Use the decoder's key order so retries return the same bytes.
const projections = {
  meals: { name: "meal", fields: SavedMealSchema.fields },
  groceries: { name: "grocery", fields: SavedGrocerySchema.fields },
  shopping_lists: { name: "list", fields: ShoppingListSchema.fields },
  collections: { name: "collection", fields: SavedCollectionSchema.fields },
} as const;

/** Read the post-trigger row once, in the same shape for ordinary responses and durable ticket receipts. */
export function rowEvidence(table: keyof typeof projections, id: string): Expression {
  const projection = projections[table];

  const fields = Object.keys(projection.fields).map(
    (key) => `'${key}',${key === "aliases" || key === "recipe" ? `json(${key})` : key}`,
  );

  return {
    sql: `(SELECT json_object('${projection.name}',json_object(${fields.join(",")})) FROM ${table} WHERE id=?)`,
    bindings: [id],
  };
}

/** Deletes exactly the observed version; never treats a missing target as success. */
export const deleteVersion = Effect.fn("storage.deleteVersion")(function* (
  db: D1Database,
  table: Exclude<Table, "shopping_order">,
  id: string,
  revision: string | null,
  miss: () => Conflict = staleWrite,
) {
  yield* execute(db, { table, id, revision }, ({ table, id, revision }) => ({
    replay: "ticket",
    admission: {
      kind: "changed",
      statement: db.prepare(`DELETE FROM ${table} WHERE id=? AND revision=?`).bind(id, revision),
    },
    evidence: acknowledged,
    miss,
  }));

  return { ok: true as const };
});

/** A database call rejected; its private cause does not prove a write failed to commit. */
export class StorageError extends Schema.TaggedError<StorageError>()("StorageError", {
  cause: Schema.Defect(),
}) {}

/** Stored values could not be decoded; keep the underlying cause private. */
export class StoredDataError extends Schema.TaggedError<StoredDataError>()("StoredDataError", {
  cause: Schema.Defect(),
}) {}

/** Expected shared-operation failures for explicit translation at each transport boundary. */
export type HouseholdError =
  | ValidationError
  | MissingReference
  | NotFound
  | Conflict
  | StorageError
  | StoredDataError;

/** Runs one database call with telemetry and private failure capture, never retrying writes. */
export const database = Effect.fn("db.call")(function* <A>(run: () => Promise<A>) {
  const started = performance.now();

  const result = yield* Effect.tryPromise({ try: run, catch: (cause) => new StorageError({ cause }) }).pipe(
    Effect.tapError(() =>
      record("database_call", {
        durationMs: performance.now() - started,
        outcome: "error",
        reason: "StorageError",
      }),
    ),
  );

  const durationMs = performance.now() - started;

  const decoded = Schema.decodeUnknownOption(Schema.Union([DatabaseResult, Schema.Array(DatabaseResult)]))(
    result,
  );

  if (Option.isNone(decoded)) {
    yield* record("database_call", { durationMs });

    return result;
  }

  const results = Array.isArray(decoded.value) ? decoded.value : [decoded.value];
  yield* record("database_call", {
    durationMs,
    outcome: "success",
    batchSize: results.length,
    rowsRead: results.reduce((sum, item) => sum + (item.meta.rows_read ?? 0), 0),
    rowsWritten: results.reduce((sum, item) => sum + (item.meta.rows_written ?? 0), 0),
    changes: results.reduce((sum, item) => sum + (item.meta.changes ?? 0), 0),
    sqlMs: results.reduce(
      (sum, item) => sum + (item.meta.timings?.sql_duration_ms ?? item.meta.duration ?? 0),
      0,
    ),
    attempts: results.reduce((sum, item) => sum + (item.meta.total_attempts ?? 1), 0),
  });

  return result;
});

const DatabaseResult = Schema.Struct({
  meta: Schema.Struct({
    rows_read: Schema.optional(Schema.Number),
    rows_written: Schema.optional(Schema.Number),
    changes: Schema.optional(Schema.Number),
    duration: Schema.optional(Schema.Number),
    total_attempts: Schema.optional(Schema.Number),
    timings: Schema.optional(Schema.Struct({ sql_duration_ms: Schema.Number })),
  }),
});

type Outcome = {
  readonly when?: string;
  readonly data?: string;
  readonly bindings?: readonly (string | number)[];
  readonly snapshots?: (receipt: string) => D1PreparedStatement[];
};

/** A single SQL expression with its bound values, never interpolated request data. */
export type Expression = { readonly sql: string; readonly bindings: readonly (string | number | null)[] };

/** Only an admitted transaction can publish its evidence under the ticket's key. */
export type Publication = {
  readonly receipt: string;
  readonly prepare: (decision: Expression) => readonly [D1PreparedStatement, ...D1PreparedStatement[]];
  readonly settle: (outcome: "committed" | "refused" | "miss" | "unresolved") => void;
};

/** Only ticket-authorized calls attach a durable receipt to the household transaction. */
export const Publication = Context.Reference<Publication | undefined>("hearth/Publication", {
  defaultValue: () => undefined,
});

/** The guard is the last mutation before the decision. SELECTs and triggers cannot replace its count. */
const affected = { sql: "changes()>0", bindings: [] };

/** Evidence for operations whose public result is just an acknowledgement. */
export const acknowledged = { sql: `json_object('ok',json('true'))`, bindings: [] };

/** All effects are in one batch. The decision can precede a guarded merge or follow a conditional write. */
export type WritePlan = {
  readonly replay: "ticket" | "local";
  readonly admission:
    | { readonly kind: "changed"; readonly statement: D1PreparedStatement }
    | { readonly kind: "predicate"; readonly test: Expression };
  readonly evidence: Expression;
  readonly before?: readonly D1PreparedStatement[];
  readonly after?: readonly D1PreparedStatement[];
  readonly miss: (result: ResultOf) => Conflict | MissingReference | NotFound;
};

type ResultOf = (statement: D1PreparedStatement) => D1Result;

const decision = (test: Expression, data: Expression): Expression => ({
  sql: `SELECT ${data.sql} AS data WHERE ${test.sql}`,
  bindings: [...data.bindings, ...test.bindings],
});

/** Bind one immutable observation. The returned row is also the receipt; no row means no success audit. */
export const execute = Effect.fn("storage.execute")(function* <T extends object>(
  db: D1Database,
  target: Readonly<T>,
  build: (target: Readonly<T>) => WritePlan,
) {
  const plan = build(target);
  const publish = plan.replay === "ticket" ? yield* Publication : undefined;
  const guard = plan.admission;
  const proof = decision(guard.kind === "changed" ? affected : guard.test, plan.evidence);

  const [answer, ...audit] = publish
    ? publish.prepare(proof)
    : [db.prepare(proof.sql).bind(...proof.bindings)];

  const batch = [
    ...(plan.before ?? []),
    ...(guard.kind === "changed" ? [guard.statement] : []),
    answer,
    ...audit,
    ...(plan.after ?? []),
  ];

  publish?.settle("unresolved");
  const results = yield* database(() => db.batch(batch));
  const result: ResultOf = (statement) => results[batch.indexOf(statement)];
  const row = result(answer).results[0];

  if (!row) {
    publish?.settle("refused");

    return yield* plan.miss(result);
  }

  publish?.settle("committed");

  const { data } = yield* decodeStored(
    Schema.Struct({ data: Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)) }),
  )(row);

  return { data, result };
});

/** Publish legacy snapshot batches through the same ticket fence. */
export const commit = Effect.fn("storage.commit")(function* (
  db: D1Database,
  writes: D1PreparedStatement[],
  outcome: Outcome = {},
  following: D1PreparedStatement[] = [],
) {
  const publish = yield* Publication;

  if (!publish) return yield* database(() => db.batch([...writes, ...following]));

  const receipt = publish.prepare({
    sql: `SELECT ${outcome.data ?? acknowledged.sql} AS data WHERE ${outcome.when ?? affected.sql}`,
    bindings: outcome.bindings ?? [],
  });

  const snapshots = outcome.snapshots?.(publish.receipt) ?? [];
  publish.settle("unresolved");
  const results = yield* database(() => db.batch([...writes, ...receipt, ...snapshots, ...following]));
  const [claim] = results.splice(writes.length, receipt.length);
  publish.settle(claim.meta.changes ? "committed" : "refused");

  return results;
});

/** Builds a decoder for stored values; a mismatch fails with StoredDataError, kept apart from database I/O failures. */
export const decodeStored = <S extends Schema.Constraint>(
  schema: S,
  options?: Parameters<typeof Schema.decodeUnknownEffect>[1],
) => {
  const decode = Schema.decodeUnknownEffect(schema, options);

  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- This is the stored-data decoding boundary.
  return (value: unknown) =>
    decode(value).pipe(
      Effect.mapError((cause) => new StoredDataError({ cause })),
      Effect.withSpan("storage.decode", {}, { captureStackTrace: false }),
    );
};
