import { expect } from "vitest";

/** Intercept the batch that actually contains the target mutation, not an earlier read or key lookup. */
export function interceptWrite(
  db: D1Database,
  table: string,
  hooks: { before?: () => Promise<void>; after?: () => Promise<void> },
) {
  const target = new RegExp(`\\b(?:INSERT(?: OR \\w+)? INTO|UPDATE|DELETE FROM)\\s+${table}\\b`, "i");
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const trace: string[] = [];

  function mark(statement: D1PreparedStatement): D1PreparedStatement {
    const marked: D1PreparedStatement = {
      bind: (...args) => mark(statement.bind(...args)),
      all: statement.all.bind(statement),
      first: statement.first.bind(statement),
      raw: statement.raw.bind(statement),
      run: statement.run.bind(statement),
    };

    originals.set(marked, statement);

    return marked;
  }

  const racingDb: D1Database = {
    prepare(sql) {
      return target.test(sql) ? mark(db.prepare(sql)) : db.prepare(sql);
    },
    exec: db.exec.bind(db),
    dump: db.dump.bind(db),
    withSession: db.withSession.bind(db),
    async batch<T>(statements: D1PreparedStatement[]) {
      const batch = statements.map((statement) => originals.get(statement) ?? statement);

      if (trace.length || !statements.some((statement) => originals.has(statement)))
        return db.batch<T>(batch);
      trace.push("before");
      await hooks.before?.();
      const results = await db.batch<T>(batch);
      trace.push("committed");
      await hooks.after?.();
      trace.push("answered");

      return results;
    },
  };

  return { racingDb, trace };
}

/** Freeze the exact transport input. Inspect durable effects before releasing a late or lost answer. */
export async function writeRace<A, State>(
  db: D1Database,
  test: {
    table: string;
    request: Request;
    send: (connection: D1Database, request: Request) => Promise<A>;
    before: () => Promise<void>;
    committed: () => Promise<void>;
    later: () => Promise<void>;
    snapshot: () => Promise<State>;
    answer: "refused" | "late" | "lost";
  },
) {
  const { url, method, headers } = test.request;
  const body = await test.request.text();
  const run = (connection: D1Database) => test.send(connection, new Request(url, { method, headers, body }));
  let state: State | undefined;
  let assertion: unknown;

  // The Worker translates exceptions into public storage failures. Preserve the original fixture diff.
  const check = async (inspect: () => Promise<void>) => {
    try {
      await inspect();
    } catch (error) {
      assertion = error;
      throw error;
    }
  };

  const advance = async () => {
    await test.later();
    state = await test.snapshot();
  };

  const { racingDb, trace } = interceptWrite(db, test.table, {
    before: () => check(test.before),
    async after() {
      await check(test.committed);

      if (test.answer === "refused") return;
      await check(advance);

      if (test.answer === "lost") throw new Error("D1 acknowledgement lost");
    },
  });

  const first = await run(racingDb);

  if (assertion) throw assertion;
  expect(trace).toEqual(
    test.answer === "lost" ? ["before", "committed"] : ["before", "committed", "answered"],
  );

  if (test.answer === "refused") await advance();
  expect(await test.snapshot()).toEqual(state);
  expect(await run(db)).toEqual(first);
  expect(await test.snapshot()).toEqual(state);

  return first;
}
