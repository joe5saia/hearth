import { expect } from "vitest";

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
