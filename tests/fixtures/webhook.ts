import { expect } from "vitest";
import type { TestWorker } from "./test-worker";

/** The receiver sees the request before the Worker records the failure. Wait before advancing its retry. */
export async function waitForRetry(
  db: D1Database,
  table: "cooking_event_outbox" | "event_outbox",
  webhookId: string,
) {
  const row = db
    .prepare(`SELECT state, attempts, leased_until FROM ${table} WHERE webhook_id=?`)
    .bind(webhookId);

  await expect.poll(() => row.first()).toEqual({ state: "pending", attempts: 1, leased_until: 0 });
}

/** Hold the last attempt across a replay or a lease takeover, then observe both the row and its grant. */
export async function lateAnswer(
  worker: TestWorker,
  table: "cooking_event_outbox" | "event_outbox",
  scenario: string,
  receiver: {
    hold: (status: number, gate: Promise<void>) => void;
    receive: (count: number) => Promise<string>;
    replace: () => Promise<void>;
  },
) {
  const db = await worker.getD1Database("DB", "mcp");
  const sweep = async () => (await worker.getWorker("mcp")).scheduled({ cron: "* * * * *" });
  const original = await receiver.receive(1);
  await waitForRetry(db, table, original);
  await db.prepare(`UPDATE ${table} SET attempts=4,next_attempt_at=0`).run();
  const takeover = scenario === "lease takeover";
  let release = () => {};

  receiver.hold(
    scenario === "exhausted failure" ? 503 : 200,
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  const sending = sweep();

  const read = () =>
    db
      .prepare(`SELECT webhook_id,leased_until,state,attempts,active,last_delivery_at,last_error,failed_since
    FROM ${table} JOIN event_subscriptions ON subscription_id=id`)
      .first();

  try {
    expect(await receiver.receive(2)).toBe(original);
    const lease = await db.prepare(`SELECT leased_until FROM ${table}`).first<number>("leased_until");

    if (!lease) throw new Error("Missing lease");

    if (takeover) {
      // The same webhook can be taken up by another run after the original lease expires.
      await db.prepare(`UPDATE ${table} SET leased_until=leased_until+60000`).run();
    } else {
      // Hold the new delivery even across the registration sweep. Equal deadlines alone cannot prove ownership.
      await db
        .prepare(`CREATE TRIGGER hold_replay AFTER INSERT ON ${table} BEGIN
        UPDATE ${table} SET leased_until=${lease} WHERE webhook_id=NEW.webhook_id; END`)
        .run();
      await receiver.replace();
    }
  } finally {
    release();
  }

  await sending;
  const row = await read();
  expect(row).toMatchObject({
    state: "pending",
    attempts: takeover ? 4 : 0,
    active: 1,
    last_delivery_at: null,
    last_error: takeover ? "http_5xx" : null,
    ...(!takeover && { failed_since: null }),
  });

  if (!takeover) expect(row?.webhook_id).not.toBe(original);
  receiver.hold(200, Promise.resolve());
  await db.prepare(`UPDATE ${table} SET leased_until=0`).run();
  await sweep();
  expect(await receiver.receive(3)).toBe(row?.webhook_id);
  expect(await read()).toMatchObject({ state: "delivered", attempts: takeover ? 5 : 1, active: 1 });
}

/** Four real changes, the first two old. Compare a new grant, a live refresh and a lapse with mixed history. */
export async function checkReplay(
  db: D1Database,
  table: "cooking_event_outbox" | "event_outbox",
  subscribe: (maxAgeMs?: number) => Promise<{ result?: object; error?: object }>,
) {
  const ids = async () =>
    (await db.prepare(`SELECT seq,webhook_id FROM ${table} ORDER BY seq`).all()).results;

  expect(await subscribe(60_000)).toMatchObject({ result: { cursor: "2" } });
  await expect
    .poll(() => db.prepare(`SELECT count(*) AS n FROM ${table} WHERE state='delivered'`).first("n"))
    .toBe(2);
  const fresh = await ids();
  expect(fresh.map((row) => row.seq)).toEqual([3, 4]);
  expect(await subscribe()).toMatchObject({ result: { cursor: "4" } });
  expect(await ids()).toEqual(fresh);

  // A delivered old change, an old pending retry, a recent delivered change and a missed one.
  const day = table === "event_outbox" ? "" : ",day_id";
  await db.batch([
    db.prepare("UPDATE event_subscriptions SET expires_at=0"),
    db.prepare(
      `INSERT INTO ${table}(subscription_id,seq,webhook_id,state${day}) SELECT subscription_id,1,'old','delivered'${day} FROM ${table} WHERE seq=3`,
    ),
    db
      .prepare(
        `INSERT INTO ${table}(subscription_id,seq,webhook_id,attempts,leased_until${day}) SELECT subscription_id,2,'retry',2,?${day} FROM ${table} WHERE seq=3`,
      )
      .bind(Date.now() + 60_000),
    db.prepare(`DELETE FROM ${table} WHERE seq=4`),
  ]);
  expect(await subscribe(60_000)).toMatchObject({ result: { cursor: "1" } });
  expect(
    await db
      .prepare(`SELECT seq,webhook_id,state,attempts FROM ${table} WHERE seq<=2 ORDER BY seq`)
      .all()
      .then((rows) => rows.results),
  ).toEqual([
    { seq: 1, webhook_id: "old", state: "delivered", attempts: 0 },
    { seq: 2, webhook_id: "retry", state: "pending", attempts: 2 },
  ]);
  const replay = (await ids()).slice(2);
  expect(replay.map((row) => row.seq)).toEqual([3, 4]);
  expect(replay[0].webhook_id).not.toBe(fresh[0].webhook_id);

  // Widening the window on another lapse must still leave the retry alone.
  await db.prepare("UPDATE event_subscriptions SET expires_at=0").run();
  expect(await subscribe()).toMatchObject({ result: { cursor: "0" } });
  expect(await db.prepare(`SELECT webhook_id,attempts FROM ${table} WHERE seq=2`).first()).toEqual({
    webhook_id: "retry",
    attempts: 2,
  });
}
