import { Context, Effect, Option, Predicate, Schema } from "effect";
import { SavedMealSchema, SavedGrocerySchema, SavedCollectionSchema, ShoppingListSchema } from "./domain";
import { record } from "./observability";

// Only this module can unwrap a statement or submit a mutating batch.
const raw = Symbol("D1");

const select = Symbol("SELECT");

// Telemetry needs every D1 result, even when the caller consumes only the named decision.
const batchResults = Symbol("batchResults");

/** Statements are inert outside storage. The read surface deliberately excludes CTEs and multiple statements. */
export class Statement {
  readonly [raw]: D1PreparedStatement;
  readonly sql: string;
  constructor(statement: D1PreparedStatement, sql: string) {
    this[raw] = statement;
    this.sql = sql;
  }

  bind(...args: Parameters<D1PreparedStatement["bind"]>) {
    return new Statement(this[raw].bind(...args), this.sql);
  }

  [select]() {
    if (!/^\s*SELECT\b[^;]*$/i.test(this.sql)) throw new Error("A mutation needs a write plan");

    return this[raw];
  }

  first() {
    return this[select]().first();
  }
  all() {
    return this[select]().all();
  }
}

/** Per-request capability passed to handlers instead of the Worker binding. */
export class Storage {
  readonly [raw]: D1Database;
  constructor(db: D1Database) {
    this[raw] = db;
  }
  prepare(sql: string) {
    return new Statement(this[raw].prepare(sql), sql);
  }
  read(statements: readonly Statement[]) {
    return this[raw].batch(statements.map((s) => s[select]()));
  }
}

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
  db: Storage,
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
  } & (K extends "meals"
    ? { readonly capture: boolean }
    : K extends "recipes"
      ? { readonly generated: boolean }
      : {});
}[Table];

/** Creates only on null, replaces only a live version. Additional domain checks share the same statement. */
export function versionStatement(db: Storage, target: Version) {
  const { table, id, revision, values } = target;
  const fields: readonly string[] = columns[table];
  const value: Readonly<Record<string, string | number | null>> = values;

  // A collision on any generated ID must roll back the entire multi-recipe batch.
  if (table === "recipes" && target.generated)
    return db
      .prepare(`INSERT INTO recipes(id,${fields.join(",")}) VALUES(?,${fields.map(() => "?").join(",")})`)
      .bind(id, ...fields.map((field) => value[field]));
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
  db: Storage,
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
    Predicate.hasProperty(result, batchResults) ? result[batchResults] : result,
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

/** A single SQL expression with its bound values, never interpolated request data. */
export type Expression = { readonly sql: string; readonly bindings: readonly (string | number | null)[] };

/** Only an admitted transaction can publish its evidence under the ticket's key. */
export type Publication = {
  readonly receipt: string;
  readonly prepare: (decision: Expression) => readonly [Statement, ...Statement[]];
  readonly settle: (outcome: "committed" | "refused" | "miss" | "unresolved") => void;
};

/** Only ticket-authorized calls attach a durable receipt to the household transaction. */
export const Publication = Context.Reference<Publication | undefined>("hearth/Publication", {
  defaultValue: () => undefined,
});

/** The guard is the last mutation before the decision. SELECTs and triggers cannot replace its count. */
const affected = { sql: "changes()>0", bindings: [] };

/** A dependent effect consumes the immediately preceding mutation, never a count from another plan. */
export function chain(first: Statement, ...effects: readonly ((when: string) => Statement)[]) {
  const statements = [first];
  let last = first;

  for (const effect of effects) {
    last = effect(affected.sql);
    statements.push(last);
  }

  return { statements, last };
}

/** Evidence for operations whose public result is just an acknowledgement. */
export const acknowledged = { sql: `json_object('ok',json('true'))`, bindings: [] };

/** A mixed success can include several independent guard misses. Preserve only their evidence, not the inputs. */
function recordMiss(
  db: Storage,
  publication: Publication | undefined,
  item: { readonly statement: Statement; readonly conflict: Schema.Json },
) {
  const data = JSON.stringify(item.conflict);

  const miss = publication
    ? db
        .prepare(`UPDATE mcp_idempotency SET result=json_insert(result,'$.data.misses[#]',json(?1))
    WHERE NOT (${affected.sql}) AND json_extract(result,'$.receipt')=?2 RETURNING ?1 AS miss`)
        .bind(data, publication.receipt)
    : db.prepare(`SELECT ? AS miss WHERE NOT (${affected.sql})`).bind(data);

  return { statements: [item.statement, miss], miss };
}

type Changed = { readonly kind: "changed"; readonly statement: Statement };

type Admission =
  | Changed
  | { readonly kind: "predicate"; readonly test: Expression; readonly statements: readonly Statement[] }
  | { readonly kind: "atomic"; readonly statements: readonly Statement[] }
  | {
      readonly kind: "mixed";
      readonly items: readonly { readonly statement: Statement; readonly conflict: Schema.Json }[];
    };

/** The decision can precede a guarded merge or follow a conditional write. */
export type WritePlan<E> = (
  | { readonly replay: "ticket" | "identity"; readonly admission: Admission }
  | {
      readonly replay: "local";
      readonly admission: Changed;
      /** The answer is a SELECT, so this effect can still consume the guard's change count. */
      readonly onChange?: (when: string) => Statement;
    }
) & {
  readonly evidence: Expression;
  readonly after?: readonly Statement[];
  readonly miss: (result: ResultOf) => E;
};

/** A domain loop can re-read its original target. This is never a public refusal or a storage failure. */
export class RetryMiss extends Schema.TaggedError<RetryMiss>()("RetryMiss", {}) {}

type ResultOf = (statement: Statement) => D1Result;

const decision = (test: Expression, data: Expression): Expression => ({
  sql: `SELECT ${data.sql} AS data WHERE ${test.sql}`,
  bindings: [...data.bindings, ...test.bindings],
});

function compile(guard: Admission, evidence: Expression) {
  const always = { sql: "1", bindings: [] };

  switch (guard.kind) {
    case "changed":
      return { statements: [guard.statement], proof: decision(affected, evidence) };
    case "predicate":
      return { statements: guard.statements, proof: decision(guard.test, evidence) };
    case "atomic":
      return { statements: guard.statements, proof: decision(always, evidence) };
    case "mixed":
      return {
        statements: [],
        proof: decision(always, {
          sql: `json_set(${evidence.sql},'$.misses',json_array())`,
          bindings: evidence.bindings,
        }),
      };
  }
}

/** Bind one immutable observation. The returned row is also the receipt; no row means no success audit. */
export const execute = Effect.fn("storage.execute")(function* <
  T extends object,
  E extends HouseholdError | RetryMiss,
>(db: Storage, target: Readonly<T>, build: (target: Readonly<T>) => WritePlan<E>) {
  const plan = build(target);
  const publish = plan.replay === "ticket" ? yield* Publication : undefined;
  const guard = plan.admission;
  const items = guard.kind === "mixed" ? guard.items.map((item) => recordMiss(db, publish, item)) : [];
  const { statements, proof } = compile(guard, plan.evidence);

  const [answer, ...audit] = publish
    ? publish.prepare(proof)
    : [db.prepare(proof.sql).bind(...proof.bindings)];

  const batch = [
    ...statements,
    answer,
    ...audit,
    ...items.flatMap((item) => item.statements),
    ...(plan.replay === "local" && plan.onChange ? [plan.onChange(affected.sql)] : []),
    ...(plan.after ?? []),
  ];

  publish?.settle("unresolved");
  const { result } = yield* database(() => transact(db, batch));
  const row = result(answer).results[0];

  if (!row) {
    const failure = plan.miss(result);
    publish?.settle(failure._tag === "RetryMiss" ? "miss" : "refused");

    return yield* Effect.fail(failure);
  }

  publish?.settle("committed");

  const { data } = yield* decodeStored(
    Schema.Struct({ data: Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)) }),
  )(row);

  if (guard.kind === "mixed") {
    const conflicts = yield* decodeStored(
      Schema.Array(Schema.Struct({ miss: Schema.fromJsonString(Schema.Json) })),
    )(items.flatMap((item) => result(item.miss).results));

    return { data: { ...data, misses: conflicts.map((row) => row.miss) }, result };
  }

  return { data, result };
});

async function transact(db: Storage, statements: readonly Statement[]) {
  const results = await db[raw].batch(statements.map((statement) => statement[raw]));
  const rows = new Map(statements.map((statement, i) => [statement, results[i]] as const));

  const result: ResultOf = (statement) => {
    const row = rows.get(statement);

    if (!row) throw new Error("Statement not in this transaction");

    return row;
  };

  return { result, [batchResults]: results };
}

// A maintenance policy cannot be used to bypass a household admission or publish a different operation.
const destinations = {
  cache: ["ingredient_match_cache"],
  delivery: ["event_outbox", "cooking_event_outbox", "event_subscriptions"],
  subscription: ["event_subscriptions", "event_outbox", "cooking_event_outbox"],
  claim: ["mcp_idempotency", "marcus_actions", "marcus_action_arguments"],
  intake: ["feedback"],
};

/** Bookkeeping operations return their own changed rows and never inherit ticket publication. */
export async function bookkeeping(
  db: Storage,
  plan: {
    readonly replay: keyof typeof destinations;
    readonly statement: Statement | ReturnType<typeof chain>;
    readonly before?: readonly Statement[];
    readonly onChange?: (when: string) => Statement;
    readonly after?: readonly Statement[];
  },
) {
  const write = plan.statement instanceof Statement ? chain(plan.statement) : plan.statement;

  const batch = [
    ...(plan.before ?? []),
    ...write.statements,
    ...(plan.onChange ? [plan.onChange(affected.sql)] : []),
    ...(plan.after ?? []),
  ];

  for (const statement of batch) {
    const mutation = /^\s*(?:INSERT INTO|UPDATE|DELETE FROM)\s+(\w+)\b[^;]*$/i.exec(statement.sql);

    if (!mutation) statement[select]();
    else if (!destinations[plan.replay].includes(mutation[1])) throw new Error("Wrong bookkeeping policy");
  }

  const transaction = await transact(db, batch);

  return { ...transaction.result(write.last), ...transaction };
}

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
