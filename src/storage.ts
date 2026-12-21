import { Context, Effect, Option, Schema } from "effect";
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

/** Deletes exactly the observed version; never treats a missing target as success. */
export const deleteVersion = Effect.fn("storage.deleteVersion")(function* (
  db: D1Database,
  table: "meals" | "shopping_lists" | "collections",
  id: string,
  revision: string | null,
) {
  const [result] = yield* commit(db, [
    db.prepare(`DELETE FROM ${table} WHERE id=? AND revision=?`).bind(id, revision),
  ]);

  if (!result.meta.changes) return yield* staleWrite();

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

/** SQL evidence for a successful write. By default the preceding statement must have changed a row. */
export type Outcome = {
  readonly when?: string;
  readonly data?: string;
  readonly bindings?: readonly (string | number)[];
  readonly snapshots?: (receipt: string) => D1PreparedStatement[];
};

/** The first statement claims the key. Only its acknowledged insert proves publication. */
export type Publication = {
  readonly prepare: (outcome: Outcome) => {
    receipt: D1PreparedStatement[];
    snapshots: D1PreparedStatement[];
  };
  readonly settle: (outcome: "committed" | "refused" | "unresolved") => void;
};

/** Only ticket-authorized calls attach a durable receipt to the household transaction. */
export const Publication = Context.Reference<Publication | undefined>("hearth/Publication", {
  defaultValue: () => undefined,
});

/** Publish immediately after the guarded statement, before any other writes can replace changes(). */
export const commit = Effect.fn("storage.commit")(function* (
  db: D1Database,
  writes: D1PreparedStatement[],
  outcome: Outcome = {},
  following: D1PreparedStatement[] = [],
) {
  const publish = yield* Publication;

  if (!publish) return yield* database(() => db.batch([...writes, ...following]));

  const { receipt, snapshots } = publish.prepare(outcome);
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
