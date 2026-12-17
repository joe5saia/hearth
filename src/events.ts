import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import { Effect, Option, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { privateHttp, record } from "./observability";
import { database, decodeStored } from "./storage";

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

// support.message takes no arguments; any key fails validation as InvalidParams.
const NoArguments = Schema.optional(Schema.Record(Schema.String, Schema.Never));

const Subscribe = Schema.toStandardSchemaV1(
  Schema.Struct({
    name: Schema.String,
    arguments: NoArguments,
    delivery: Schema.Struct({ mode: Schema.Literal("webhook"), url: Schema.String, secret: Schema.String }),
    cursor: Schema.optional(Schema.NullOr(Schema.String)),
    maxAgeMs: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    ttlMs: Schema.optional(Schema.NullOr(Schema.Int)),
  }),
);

const Unsubscribe = Schema.toStandardSchemaV1(
  Schema.Struct({
    name: Schema.String,
    arguments: NoArguments,
    delivery: Schema.Struct({ url: Schema.String }),
  }),
);

const ListParams = Schema.toStandardSchemaV1(
  Schema.UndefinedOr(Schema.Struct({ cursor: Schema.optional(Schema.String) })),
);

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

const decodeCursor = decodeStored(Schema.Struct({ cursor: Schema.Number }));

/**
 * The safe-to-persist cursor for a subscription: every human message at or before it was delivered or
 * abandoned. With nothing pending, it is the newest human message.
 */
const watermark = Effect.fn("events.watermark")(function* (db: D1Database, id: string) {
  const row = yield* database(() =>
    db
      .prepare(
        `SELECT COALESCE((SELECT MIN(seq)-1 FROM event_outbox WHERE subscription_id=? AND state='pending'),
                         (SELECT MAX(seq) FROM marcus_messages), 0) AS cursor`,
      )
      .bind(id)
      .first(),
  );

  return String((yield* decodeCursor(row)).cursor);
});

// A subscription row that does not read as one throws: its delivery status cannot be reported truthfully.
const decodeSubscription = Schema.decodeUnknownSync(
  Schema.NullOr(
    Schema.Struct({
      active: Schema.Number,
      expires_at: Schema.Number,
      last_delivery_at: Schema.NullOr(Schema.Number),
      last_error: Schema.NullOr(Schema.String),
      failed_since: Schema.NullOr(Schema.Number),
    }),
  ),
);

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

  server.setRequestHandler("events/list", { params: ListParams }, () => ({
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
  }));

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

    const previous = decodeSubscription(
      await db
        .prepare(
          "SELECT active,expires_at,last_delivery_at,last_error,failed_since FROM event_subscriptions WHERE id=?",
        )
        .bind(id)
        .first(),
    );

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
      cursor: await Effect.runPromise(watermark(db, id)),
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
    mcp.server.setRequestHandler(method, { params: Schema.toStandardSchemaV1(Schema.Unknown) }, () => {
      throw new ProtocolError(ForbiddenCode, "Events need the support scope.");
    });
}

// Five attempts over about 15 minutes, then the subscription is suspended until the client refreshes.
const backoffMs = [30_000, 60_000, 180_000, 300_000, 360_000];

const decodeClaims = decodeStored(
  Schema.Array(Schema.Struct({ subscription_id: Schema.String, seq: Schema.Number })),
);

const decodeDueRow = Schema.decodeUnknownOption(
  Schema.Struct({
    subscription_id: Schema.String,
    seq: Schema.Number,
    webhook_id: Schema.String,
    attempts: Schema.Number,
    url: Schema.String,
    secret: Schema.String,
    ticket_id: Schema.String,
    message_id: Schema.String,
    created_at: Schema.String,
  }),
);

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

type Delivery = { outcome: "delivered" | "abandoned" | "retry"; error: string | null };

const retry = (error: string): Delivery => ({ outcome: "retry", error });

/**
 * Signs and POSTs due outbox rows (Standard Webhooks), leasing each row so overlapping runs never send it
 * twice at once. Each retry keeps its `webhook-id` and signs a fresh timestamp. Never fails; the D1 outbox
 * owns retries across invocations.
 */
export const deliverEvents = Effect.fn("events.deliver")(function* (env: EventsEnv, limit = 25) {
  const db = env.DB;
  const now = Date.now();
  const accessId = yield* Effect.promise(() => secretValue(env.MARCUS_HOOKS_ACCESS_CLIENT_ID));
  const accessSecret = yield* Effect.promise(() => secretValue(env.MARCUS_HOOKS_ACCESS_CLIENT_SECRET));
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.withScope);

  const claimed = yield* database(() =>
    db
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
      .all(),
  ).pipe(
    Effect.flatMap((rows) => decodeClaims(rows.results)),
    // Nothing was claimed that this run can deliver; rows it did lease are retried once the lease expires.
    Effect.catch((error) =>
      record("delivery_failed", { reason: error._tag, outcome: "error" }, error).pipe(Effect.as([])),
    ),
  );

  yield* Effect.forEach(
    claimed,
    (claim) =>
      Effect.gen(function* () {
        const value = yield* database(() =>
          db
            .prepare(
              `SELECT o.subscription_id,o.seq,o.webhook_id,o.attempts,s.url,s.secret,
                  m.ticket_id,m.id AS message_id,m.created_at
           FROM event_outbox o JOIN event_subscriptions s ON s.id=o.subscription_id
           JOIN marcus_messages m ON m.seq=o.seq
           WHERE o.subscription_id=? AND o.seq=?`,
            )
            .bind(claim.subscription_id, claim.seq)
            .first(),
        );

        const row = decodeDueRow(value);

        if (Option.isNone(row)) return;
        const due = row.value;

        const body = JSON.stringify({
          eventId: due.message_id,
          name: SUPPORT_MESSAGE,
          timestamp: due.created_at,
          data: { ticketId: due.ticket_id, messageId: due.message_id, seq: due.seq },
          cursor: yield* watermark(db, due.subscription_id),
        });

        const timestamp = String(Math.floor(Date.now() / 1000));

        const { outcome, error } = yield* Effect.gen(function* () {
          const signature = yield* Effect.tryPromise(() =>
            sign(due.secret, `${due.webhook_id}.${timestamp}.${body}`),
          );

          const response = yield* client.execute(
            HttpClientRequest.post(due.url).pipe(
              HttpClientRequest.setHeaders({
                "webhook-id": due.webhook_id,
                "webhook-timestamp": timestamp,
                "webhook-signature": `v1,${signature}`,
                "X-MCP-Subscription-Id": due.subscription_id,
                ...(accessId &&
                  accessSecret && {
                    "CF-Access-Client-Id": accessId,
                    "CF-Access-Client-Secret": accessSecret,
                  }),
              }),
              HttpClientRequest.bodyText(body, "application/json"),
            ),
          );

          if (response.status >= 200 && response.status < 300)
            return { outcome: "delivered", error: null } satisfies Delivery;

          if (response.status === 410 || response.status === 413)
            return { outcome: "abandoned", error: null } satisfies Delivery;

          return retry(response.status >= 500 ? "http_5xx" : "http_4xx");
        }).pipe(
          Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.succeed(retry("timeout")) }),
          Effect.catch(() => Effect.succeed(retry("connection_refused"))),
          // Closing the scope cancels the unread response body.
          Effect.scoped,
        );

        const attempts = due.attempts + 1;
        const exhausted = outcome === "retry" && attempts >= backoffMs.length;
        yield* record(exhausted || outcome === "abandoned" ? "delivery_failed" : "delivery", {
          attempts,
          outcome: exhausted ? "exhausted" : outcome,
          reason: error ?? outcome,
        });

        yield* database(() =>
          db.batch([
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
          ]),
        );
      }).pipe(
        // A row that fails here keeps its lease until it expires, then a later run retries it.
        Effect.catch((error) => record("delivery_failed", { reason: error._tag, outcome: "error" }, error)),
      ),
    { concurrency: "unbounded", discard: true },
  );
}, privateHttp);
