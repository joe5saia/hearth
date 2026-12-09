import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

/** Extension identifier advertised on `server/discover` (SEP-3415). */
export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";

const SUPPORT_MESSAGE = "support.message";

// SEP-3415 error codes; numbers are the provisional allocations in the accepted SEP.
const NotFoundCode = -32023;

const ForbiddenCode = -32024;

const DAY = 86_400_000;

/** Delivery and subscription settings bound at the MCP Worker's composition root. */
export type EventsEnv = {
  DB: D1Database;
  /** Comma-separated callback URLs that count as verified endpoints; no other URL can subscribe. */
  EVENTS_WEBHOOK_URLS?: string;
  /** Cloudflare Access service token presented to the callback host's Access application. */
  MARCUS_HOOKS_ACCESS_CLIENT_ID?: SecretsStoreSecret;
  MARCUS_HOOKS_ACCESS_CLIENT_SECRET?: SecretsStoreSecret;
};

/** Reads a Secrets Store binding; a missing or unreadable secret reads as empty. */
const secretValue = async (binding: SecretsStoreSecret | undefined) =>
  (await binding?.get().catch(() => "")) ?? "";

const Subscribe = z.object({
  name: z.string(),
  // support.message takes no arguments; anything else fails validation as InvalidParams.
  arguments: z.strictObject({}).optional(),
  delivery: z.object({ mode: z.literal("webhook"), url: z.string(), secret: z.string() }),
  cursor: z.string().nullable().optional(),
  maxAgeMs: z.number().int().nonnegative().optional(),
  ttlMs: z.number().int().nullable().optional(),
});

const Unsubscribe = z.object({
  name: z.string(),
  // support.message takes no arguments; anything else fails validation as InvalidParams.
  arguments: z.strictObject({}).optional(),
  delivery: z.object({ url: z.string() }),
});

const invalid = (message: string) => new ProtocolError(ProtocolErrorCode.InvalidParams, message);

/** Returns the secret's key bytes, or undefined unless it is `whsec_` plus base64 of 24–64 bytes. */
function secretBytes(secret: string) {
  if (!secret.startsWith("whsec_")) return undefined;

  try {
    const bytes = Uint8Array.from(atob(secret.slice(6)), (c) => c.charCodeAt(0));

    return bytes.length >= 24 && bytes.length <= 64 ? bytes : undefined;
  } catch {
    return undefined;
  }
}

async function subscriptionId(principal: string, url: string, name: string) {
  const key = JSON.stringify([principal, url, name, {}]);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));

  return `sub_${Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * The safe-to-persist cursor for a subscription: every human message at or before it was delivered or
 * abandoned. With nothing pending, it is the newest human message.
 */
async function watermark(db: D1Database, id: string) {
  const row = await db
    .prepare(
      `SELECT COALESCE((SELECT MIN(seq)-1 FROM event_outbox WHERE subscription_id=? AND state='pending'),
                       (SELECT MAX(seq) FROM marcus_messages), 0) AS cursor`,
    )
    .bind(id)
    .first<{ cursor: number }>();

  return String(row?.cursor ?? 0);
}

const cursorSeq = (cursor: string) => {
  if (!/^\d{1,15}$/.test(cursor)) throw invalid("cursor is not one this server issued.");

  return Number(cursor);
};

/**
 * Serves `support.message` over webhook delivery for one authenticated principal. Attach only for
 * modern (2026-07-28) requests: the extension relies on `server/discover`, which 2025-era clients lack.
 * `onChange` runs after a subscribe that may have made deliveries due.
 */
export function attachEvents(mcp: McpServer, env: EventsEnv, principal: string, onChange: () => void) {
  const server = mcp.server;
  const db = env.DB;

  const allowed = (env.EVENTS_WEBHOOK_URLS ?? "")
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean);

  const key = async (name: string, url: string) => {
    if (name !== SUPPORT_MESSAGE)
      throw new ProtocolError(NotFoundCode, `No event type named ${name}.`, { kind: "event" });

    return subscriptionId(principal, url, name);
  };

  server.setRequestHandler(
    "events/list",
    { params: z.object({ cursor: z.string().optional() }).optional() },
    () => ({
      events: [
        {
          name: SUPPORT_MESSAGE,
          description:
            "Fires when a household member writes a message to Marcus in Hearth. The payload names the message only; read it with support_messages({after}).",
          delivery: ["webhook"],
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          payloadSchema: {
            type: "object",
            properties: {
              ticketId: { type: "string" },
              messageId: { type: "string" },
              seq: { type: "integer", description: "Household-wide position of this human message." },
            },
            required: ["ticketId", "messageId", "seq"],
          },
        },
      ],
    }),
  );

  server.setRequestHandler("events/subscribe", { params: Subscribe }, async (params) => {
    const { url, secret } = params.delivery;
    const id = await key(params.name, url);

    if (!url.startsWith("https://")) throw invalid("delivery.url must use https.");

    if (!allowed.includes(url)) throw invalid("delivery.url is not an endpoint this server delivers to.");

    if (!secretBytes(secret))
      throw invalid("delivery.secret must be whsec_ followed by base64 of 24 to 64 bytes.");

    const now = Date.now();
    // Grants are capped at a day; a request for no expiry also gets a day, which the spec allows.
    const ttl = Math.min(Math.max(params.ttlMs ?? DAY, 60_000), DAY);
    const expiresAt = now + ttl;

    const previous = await db
      .prepare(
        "SELECT active,expires_at,last_delivery_at,last_error,failed_since FROM event_subscriptions WHERE id=?",
      )
      .bind(id)
      .first<{
        active: number;
        expires_at: number;
        last_delivery_at: number | null;
        last_error: string | null;
        failed_since: number | null;
      }>();

    const live = previous !== null && previous.active === 1 && previous.expires_at > now;
    const replayFrom = params.cursor == null ? undefined : cursorSeq(params.cursor);

    const statements = [
      db
        .prepare(
          `INSERT INTO event_subscriptions(id,principal,name,arguments,url,secret,expires_at,active)
           VALUES(?,?,?,'{}',?,?,?,1)
           ON CONFLICT(id) DO UPDATE SET secret=excluded.secret, expires_at=excluded.expires_at, active=1,
             failed_since=NULL`,
        )
        .bind(id, principal, SUPPORT_MESSAGE, url, secret, expiresAt),
      // A refresh restarts suspended retries immediately.
      db
        .prepare("UPDATE event_outbox SET next_attempt_at=0 WHERE subscription_id=? AND state='pending'")
        .bind(id),
    ];

    // A new, lapsed or suspended subscription replays everything after the client's cursor. Hearth keeps
    // every message, so replay never truncates; a live subscription treats the cursor as a no-op.
    if (!live && replayFrom !== undefined) {
      const floor = params.maxAgeMs === undefined ? undefined : new Date(now - params.maxAgeMs).toISOString();
      statements.push(
        db
          .prepare(
            `UPDATE event_outbox SET state='pending', attempts=0, next_attempt_at=0,
               webhook_id='msg_' || lower(hex(randomblob(16)))
             WHERE subscription_id=? AND state<>'pending' AND seq > ?`,
          )
          .bind(id, replayFrom),
        db
          .prepare(
            `INSERT OR IGNORE INTO event_outbox(subscription_id,seq,webhook_id)
             SELECT ?, seq, 'msg_' || lower(hex(randomblob(16))) FROM marcus_messages
             WHERE seq > ? AND (? IS NULL OR created_at >= ?)`,
          )
          .bind(id, replayFrom, floor ?? null, floor ?? null),
      );
    }

    await db.batch(statements);
    onChange();

    return {
      id,
      refreshBefore: new Date(expiresAt).toISOString(),
      cursor: await watermark(db, id),
      truncated: false,
      ...(previous && {
        deliveryStatus: {
          active: previous.active === 1,
          lastDeliveryAt: previous.last_delivery_at
            ? new Date(previous.last_delivery_at).toISOString()
            : null,
          lastError: previous.last_error,
          ...(previous.failed_since && { failedSince: new Date(previous.failed_since).toISOString() }),
        },
      }),
    };
  });

  server.setRequestHandler("events/unsubscribe", { params: Unsubscribe }, async (params) => {
    const id = await key(params.name, params.delivery.url);

    const result = await db
      .prepare("DELETE FROM event_subscriptions WHERE id=? AND principal=?")
      .bind(id, principal)
      .run();

    if (!result.meta.changes)
      throw new ProtocolError(NotFoundCode, "No matching subscription.", { kind: "subscription" });

    return {};
  });

  server.registerCapabilities({ extensions: { [EVENTS_EXTENSION_ID]: {} } });
}

/** Rejects Events requests from principals without the support scope, as the spec requires. */
export function forbidEvents(mcp: McpServer) {
  for (const method of ["events/list", "events/subscribe", "events/unsubscribe"])
    mcp.server.setRequestHandler(method, { params: z.unknown() }, () => {
      throw new ProtocolError(ForbiddenCode, "Events need the support scope.");
    });
}

// Five attempts over about 15 minutes, then the subscription is suspended until the client refreshes.
const backoffMs = [30_000, 60_000, 180_000, 300_000, 360_000];

const DueRow = z.object({
  subscription_id: z.string(),
  seq: z.number(),
  webhook_id: z.string(),
  attempts: z.number(),
  url: z.string(),
  secret: z.string(),
  ticket_id: z.string(),
  message_id: z.string(),
  created_at: z.string(),
});

async function sign(secret: string, payload: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    secretBytes(secret) ?? new Uint8Array(),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  return btoa(
    String.fromCharCode(
      ...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload))),
    ),
  );
}

/**
 * Signs and POSTs due outbox rows (Standard Webhooks), leasing each row so overlapping runs never send it
 * twice at once. Each retry keeps its `webhook-id` and signs a fresh timestamp. Never throws.
 */
export async function deliverEvents(env: EventsEnv, limit = 25) {
  const db = env.DB;
  const now = Date.now();
  const accessId = await secretValue(env.MARCUS_HOOKS_ACCESS_CLIENT_ID);
  const accessSecret = await secretValue(env.MARCUS_HOOKS_ACCESS_CLIENT_SECRET);

  const claimed = await db
    .prepare(
      `UPDATE event_outbox SET leased_until=?1 + 60000
       WHERE rowid IN (
         SELECT o.rowid FROM event_outbox o JOIN event_subscriptions s ON s.id=o.subscription_id
         WHERE o.state='pending' AND o.next_attempt_at <= ?1 AND o.leased_until <= ?1
           AND s.active=1 AND s.expires_at > ?1
         ORDER BY o.seq LIMIT ?2)
       RETURNING subscription_id, seq`,
    )
    .bind(now, limit)
    .all<{ subscription_id: string; seq: number }>()
    .catch(() => ({ results: [] }));

  await Promise.all(
    claimed.results.map(async (claim) => {
      const value = await db
        .prepare(
          `SELECT o.subscription_id,o.seq,o.webhook_id,o.attempts,s.url,s.secret,
                  m.ticket_id,m.id AS message_id,m.created_at
           FROM event_outbox o JOIN event_subscriptions s ON s.id=o.subscription_id
           JOIN marcus_messages m ON m.seq=o.seq
           WHERE o.subscription_id=? AND o.seq=?`,
        )
        .bind(claim.subscription_id, claim.seq)
        .first();

      const row = DueRow.safeParse(value);

      if (!row.success) return;
      const due = row.data;

      const body = JSON.stringify({
        eventId: due.message_id,
        name: SUPPORT_MESSAGE,
        timestamp: due.created_at,
        data: { ticketId: due.ticket_id, messageId: due.message_id, seq: due.seq },
        cursor: await watermark(db, due.subscription_id),
      });

      const timestamp = String(Math.floor(Date.now() / 1000));
      let outcome: "delivered" | "abandoned" | "retry" = "retry";
      let error: string | null = null;

      try {
        const response = await fetch(due.url, {
          method: "POST",
          redirect: "manual",
          signal: AbortSignal.timeout(5000),
          headers: {
            "Content-Type": "application/json",
            "webhook-id": due.webhook_id,
            "webhook-timestamp": timestamp,
            "webhook-signature": `v1,${await sign(due.secret, `${due.webhook_id}.${timestamp}.${body}`)}`,
            "X-MCP-Subscription-Id": due.subscription_id,
            ...(accessId &&
              accessSecret && { "CF-Access-Client-Id": accessId, "CF-Access-Client-Secret": accessSecret }),
          },
          body,
        });

        if (response.ok) outcome = "delivered";
        else if (response.status === 410 || response.status === 413) outcome = "abandoned";
        else error = response.status >= 500 ? "http_5xx" : "http_4xx";

        await response.body?.cancel();
      } catch (cause) {
        error =
          cause instanceof DOMException && cause.name === "TimeoutError" ? "timeout" : "connection_refused";
      }

      const attempts = due.attempts + 1;
      const exhausted = outcome === "retry" && attempts >= backoffMs.length;

      await db
        .batch([
          db
            .prepare(
              `UPDATE event_outbox SET state=?, attempts=?, next_attempt_at=?, leased_until=0
               WHERE subscription_id=? AND seq=?`,
            )
            .bind(
              outcome === "delivered"
                ? "delivered"
                : outcome === "abandoned" || exhausted
                  ? "abandoned"
                  : "pending",
              attempts,
              Date.now() + (backoffMs[attempts - 1] ?? 0),
              due.subscription_id,
              due.seq,
            ),
          outcome === "delivered"
            ? db
                .prepare("UPDATE event_subscriptions SET last_delivery_at=?, last_error=NULL WHERE id=?")
                .bind(Date.now(), due.subscription_id)
            : db
                .prepare(
                  `UPDATE event_subscriptions SET last_error=COALESCE(?, last_error),
                     failed_since=COALESCE(failed_since, ?), active=CASE WHEN ? THEN 0 ELSE active END
                   WHERE id=?`,
                )
                .bind(error, Date.now(), exhausted ? 1 : 0, due.subscription_id),
        ])
        .catch(() => undefined);
    }),
  );
}
