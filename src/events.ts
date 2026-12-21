import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import { Effect, Option, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { cookingEventTypes } from "./cooking-contract";
import { validDate } from "./domain";
import { privateHttp, record } from "./observability";
import { database, decodeStored } from "./storage";

/** Extension identifier advertised on `server/discover` (SEP-3415). */
export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";

/** Event type for a household member's message to Marcus; only a support grant may subscribe. */
export const SUPPORT_MESSAGE = "support.message";

/** Event type for changes to one household cooking day; its subscription names the day's date. */
export const COOKING_DAY_CHANGED = "cooking_day.changed";

// SEP-3415 error codes; numbers are the provisional allocations in the accepted SEP.
const NotFoundCode = -32023;

const ForbiddenCode = -32024;

const DAY = 86_400_000;

/** How many callbacks one grant may subscribe to the same cooking day, so one change cannot fan out without end. */
const COOKING_SUBSCRIPTIONS_PER_DAY = 5;

/** Delivery and subscription settings bound at the MCP Worker's composition root. */
export type EventsEnv = {
  DB: D1Database;
  /** Comma-separated callback URLs that count as verified endpoints; no other URL can subscribe. */
  EVENTS_WEBHOOK_URLS?: string;
  /**
   * Comma-separated https URL prefixes, such as an agent harness's webhook route. A `cooking_day.changed`
   * callback counts as verified only on a prefix's own host and under its path. Unset, household grants are
   * refused Events as before.
   */
  COOKING_WEBHOOK_PREFIXES?: string;
  /** Cloudflare Access service token presented to the callback host's Access application. */
  MARCUS_HOOKS_ACCESS_CLIENT_ID?: SecretsStoreSecret;
  MARCUS_HOOKS_ACCESS_CLIENT_SECRET?: SecretsStoreSecret;
};

/** Reads a Secrets Store binding; a missing or unreadable secret reads as empty. */
const secretValue = async (binding: SecretsStoreSecret | undefined) =>
  (await binding?.get().catch(() => "")) ?? "";

// support.message takes no arguments and cooking_day.changed takes the day's date; each handler checks its own.
const Arguments = Schema.optional(Schema.Record(Schema.String, Schema.String));

const Subscribe = Schema.toStandardSchemaV1(
  Schema.Struct({
    name: Schema.String,
    arguments: Arguments,
    delivery: Schema.Struct({ mode: Schema.Literal("webhook"), url: Schema.String, secret: Schema.String }),
    cursor: Schema.optional(Schema.NullOr(Schema.String)),
    maxAgeMs: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    ttlMs: Schema.optional(Schema.NullOr(Schema.Int)),
  }),
);

const Unsubscribe = Schema.toStandardSchemaV1(
  Schema.Struct({
    name: Schema.String,
    arguments: Arguments,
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

async function subscriptionId(principal: string, url: string, name: string, args: { date?: string } = {}) {
  const key = JSON.stringify([principal, url, name, args]);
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

/**
 * The same for a cooking day, whose cursor is a position in that day's own change sequence: every change at
 * or before it was delivered or abandoned. Zero before the day has an agenda.
 */
const cookingWatermark = Effect.fn("events.cookingWatermark")(function* (
  db: D1Database,
  id: string,
  date: string,
) {
  const row = yield* database(() =>
    db
      .prepare(
        `SELECT COALESCE(
           (SELECT MIN(seq)-1 FROM cooking_event_outbox WHERE subscription_id=? AND state='pending'),
           (SELECT seq FROM cooking_days WHERE date=?), 0) AS cursor`,
      )
      .bind(id, date)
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

const decodeOthers = Schema.decodeUnknownSync(Schema.Struct({ others: Schema.Number }));

const cursorSeq = (cursor: string) => {
  if (!/^\d{1,15}$/.test(cursor)) throw invalid("cursor is not one this server issued.");

  return Number(cursor);
};

const listed = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean);

/**
 * A callback address as Hearth would fetch it: the URL parser resolves `..`, encoded dots and backslashes, so
 * what is checked is what is called. A fragment is never sent, so it is dropped and two spellings of one
 * address are one subscription. Undefined unless it is https without a user name, password or query, and
 * without an encoded slash or backslash, which a receiver might read as a path separator.
 */
function callback(value: string) {
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);

  url.hash = "";

  return url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !/%2f|%5c/i.test(url.pathname)
    ? url
    : undefined;
}

const cookingPrefixes = (env: Pick<EventsEnv, "COOKING_WEBHOOK_PREFIXES">) =>
  listed(env.COOKING_WEBHOOK_PREFIXES).flatMap((prefix) => callback(prefix) ?? []);

/** Whether a callback is on a prefix's own host and under its path, compared by whole path segments. */
const under = (url: URL, prefix: URL) =>
  url.origin === prefix.origin &&
  (url.pathname === prefix.pathname ||
    url.pathname.startsWith(prefix.pathname.endsWith("/") ? prefix.pathname : `${prefix.pathname}/`));

// Registrations can outlive a destination's authorization. Apply the same policy at POST time.
function destinations(env: EventsEnv) {
  const support = listed(env.EVENTS_WEBHOOK_URLS);
  const prefixes = cookingPrefixes(env);

  return {
    support: (url: string) => url.startsWith("https://") && support.includes(url),
    cooking: (address: string) => {
      const target = callback(address);

      return {
        url: target?.href ?? address,
        verified: target !== undefined && prefixes.some((prefix) => under(target, prefix)),
      };
    },
  };
}

/** Whether this environment names a callback host for cooking events; without one they are not served. */
export const cookingEventsEnabled = (env: Pick<EventsEnv, "COOKING_WEBHOOK_PREFIXES">) =>
  cookingPrefixes(env).length > 0;

const eventTypes = {
  [SUPPORT_MESSAGE]: {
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
  [COOKING_DAY_CHANGED]: {
    name: COOKING_DAY_CHANGED,
    description:
      "Fires when one cooking day changes: a task is checked or unchecked, a linked timer starts, is extended, ends, is canceled or is dismissed, or the schedule is saved or moved. Countdown ticks are never sent. The payload names the change only; read the day with get_cooking_day. Subscribe before reading the day, deduplicate by eventId, and read the day again when sequence skips or arrives out of order. A timer.ended whose timerVersion is older than the day's is void. A change your own grant made through MCP carries own: true, so you need not react to it. Nothing fires when a step is simply not started: wake at get_cooking_day's checkpoints for that.",
    delivery: ["webhook"],
    inputSchema: {
      type: "object",
      properties: { date: { type: "string", description: "The cooking date, YYYY-MM-DD." } },
      required: ["date"],
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      properties: {
        type: { type: "string", enum: [...cookingEventTypes] },
        dayId: { type: "string" },
        date: { type: "string" },
        revision: { type: "string", description: "The day's revision after this change." },
        sequence: { type: "integer", description: "Position of this change in the day's own sequence." },
        taskId: { type: ["string", "null"] },
        timerId: { type: "string" },
        timerVersion: { type: "integer", description: "Rises with every extension." },
        endsAt: { type: "string", description: "The timer's deadline after this change, ISO 8601." },
        previousEndsAt: { type: "string", description: "On timer.extended, the deadline it replaced." },
        own: {
          type: "boolean",
          description:
            "True when the grant that holds this subscription made the change itself through MCP. Absent for the cook's changes, other grants' and timers that ran out.",
        },
      },
      required: ["type", "dayId", "date", "revision", "sequence", "taskId"],
    },
  },
};

/**
 * Serves webhook-delivered Events for one authenticated principal: `support.message` for a support grant
 * and `cooking_day.changed` for a household grant, each only when `serves` says so. Attach only for
 * modern (2026-07-28) requests: the extension relies on `server/discover`, which 2025-era clients lack.
 * `onChange` runs after a subscribe that may have made deliveries due.
 */
export function attachEvents(
  mcp: McpServer,
  env: EventsEnv,
  principal: string,
  onChange: () => void,
  serves: { readonly support: boolean; readonly cooking: boolean } = { support: true, cooking: false },
) {
  const server = mcp.server;
  const db = env.DB;
  const allowed = destinations(env);

  /**
   * The subscription a request names, refusing a type this grant is not served and arguments it does not
   * take. `url` is the address deliveries go to: a cooking callback is kept as the parser reads it, and
   * `verified` says whether this server delivers that event type there.
   */
  const key = async (name: string, address: string, args: typeof Arguments.Type = {}) => {
    if (name === SUPPORT_MESSAGE) {
      if (!serves.support) throw new ProtocolError(ForbiddenCode, `${name} needs the support scope.`);

      if (Object.keys(args).length) throw invalid(`${name} takes no arguments.`);

      // Support messages go only to the exact endpoints the owner listed.
      return {
        id: await subscriptionId(principal, address, name),
        name,
        date: undefined,
        url: address,
        verified: allowed.support(address),
      };
    }

    if (name === COOKING_DAY_CHANGED) {
      if (!serves.cooking) throw new ProtocolError(ForbiddenCode, `${name} needs the recipes scope.`);

      const { date, ...rest } = args;

      if (date === undefined || !validDate(date) || Object.keys(rest).length)
        throw invalid(`${name} takes one argument: date, as YYYY-MM-DD.`);

      // Cooking changes go only to the harness routes the owner named, never to a support endpoint.
      const { url, verified } = allowed.cooking(address);

      return {
        id: await subscriptionId(principal, url, name, { date }),
        name,
        date,
        url,
        verified,
      };
    }

    throw new ProtocolError(NotFoundCode, `No event type named ${name}.`, { kind: "event" });
  };

  server.setRequestHandler("events/list", { params: ListParams }, () => ({
    events: [
      ...(serves.support ? [eventTypes[SUPPORT_MESSAGE]] : []),
      ...(serves.cooking ? [eventTypes[COOKING_DAY_CHANGED]] : []),
    ],
  }));

  server.setRequestHandler("events/subscribe", { params: Subscribe }, async (params) => {
    const { secret } = params.delivery;
    const { id, name, date, url, verified } = await key(params.name, params.delivery.url, params.arguments);

    if (!url.startsWith("https://")) throw invalid("delivery.url must use https.");

    if (!verified) throw invalid("delivery.url is not an endpoint this server delivers to.");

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

    if (date !== undefined) {
      const { others } = decodeOthers(
        await db
          .prepare(
            `SELECT COUNT(*) AS others FROM event_subscriptions
             WHERE principal=? AND name=? AND json_extract(arguments,'$.date')=? AND expires_at > ? AND id<>?`,
          )
          .bind(principal, name, date, now, id)
          .first(),
      );

      if (others >= COOKING_SUBSCRIPTIONS_PER_DAY)
        throw invalid(
          `This grant already has ${COOKING_SUBSCRIPTIONS_PER_DAY} subscriptions to that cooking day. Unsubscribe one before adding another.`,
        );
    }

    const replayFrom = params.cursor == null ? undefined : cursorSeq(params.cursor);

    const statements = [
      db
        .prepare(
          `INSERT INTO event_subscriptions(id,principal,name,arguments,url,secret,expires_at,active)
           VALUES(?,?,?,?,?,?,?,1)
           ON CONFLICT(id) DO UPDATE SET secret=excluded.secret, expires_at=excluded.expires_at, active=1,
             failed_since=NULL`,
        )
        .bind(
          id,
          principal,
          name,
          JSON.stringify(date === undefined ? {} : { date }),
          url,
          secret,
          expiresAt,
        ),
      // A refresh restarts suspended retries immediately.
      db
        .prepare(
          `UPDATE ${date === undefined ? "event_outbox" : "cooking_event_outbox"} SET next_attempt_at=0
           WHERE subscription_id=? AND state='pending'`,
        )
        .bind(id),
    ];

    // A new, lapsed or suspended subscription replays everything after the client's cursor. Hearth keeps
    // every message, so replay never truncates; a live subscription treats the cursor as a no-op.
    if (!live && replayFrom !== undefined && date !== undefined) {
      // The same for a cooking day, whose change log is kept whole and whose cursor counts its changes.
      const floor = params.maxAgeMs === undefined ? null : now - params.maxAgeMs;
      statements.push(
        db
          .prepare(
            `UPDATE cooking_event_outbox SET state='pending', attempts=0, next_attempt_at=0,
               webhook_id='msg_' || lower(hex(randomblob(16)))
             WHERE subscription_id=? AND state<>'pending' AND seq > ?`,
          )
          .bind(id, replayFrom),
        db
          .prepare(
            `INSERT OR IGNORE INTO cooking_event_outbox(subscription_id,day_id,seq,webhook_id)
             SELECT ?, e.day_id, e.seq, 'msg_' || lower(hex(randomblob(16)))
             FROM cooking_events e JOIN cooking_days d ON d.id=e.day_id
             WHERE d.date=? AND e.seq > ? AND (? IS NULL OR e.occurred_at >= ?)`,
          )
          .bind(id, date, replayFrom, floor, floor),
      );
    } else if (!live && replayFrom !== undefined) {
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
      cursor: await Effect.runPromise(
        date === undefined ? watermark(db, id) : cookingWatermark(db, id, date),
      ),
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
    const { id } = await key(params.name, params.delivery.url, params.arguments);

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

/** Rejects Events requests from principals this environment serves no event type, as the spec requires. */
export function forbidEvents(mcp: McpServer) {
  for (const method of ["events/list", "events/subscribe", "events/unsubscribe"])
    mcp.server.setRequestHandler(method, { params: Schema.toStandardSchemaV1(Schema.Unknown) }, () => {
      throw new ProtocolError(ForbiddenCode, "Events need the support scope.");
    });
}

/**
 * Removes cooking-day subscriptions whose grant lapsed more than a week ago, and their outbox rows with them.
 * Nothing is lost: a later subscribe with a cursor replays from the day's own change log.
 */
export const pruneCookingSubscriptions = Effect.fn("events.pruneCooking")(function* (
  db: D1Database,
  now = Date.now(),
) {
  yield* database(() =>
    db
      .prepare("DELETE FROM event_subscriptions WHERE name=? AND expires_at < ?")
      .bind(COOKING_DAY_CHANGED, now - 7 * DAY)
      .run(),
  );
});

// Five attempts over about 15 minutes, then the subscription is suspended until the client refreshes.
const backoffMs = [30_000, 60_000, 180_000, 300_000, 360_000];

// Replay replaces the webhook ID. A retry retains it, but can only reclaim an expired lease with a later deadline.
const Claim = Schema.Struct({
  subscription_id: Schema.String,
  seq: Schema.Number,
  webhook_id: Schema.String,
  leased_until: Schema.Number,
});

const decodeClaims = decodeStored(Schema.Array(Claim));

const held = `o.subscription_id=? AND o.seq=? AND o.webhook_id=? AND o.leased_until=? AND o.state='pending'`;

const identity = (row: typeof Claim.Type) => [row.subscription_id, row.seq, row.webhook_id, row.leased_until];

const due = {
  ...Claim.fields,
  attempts: Schema.Number,
  url: Schema.String,
  secret: Schema.String,
};

const decodeDueRow = Schema.decodeUnknownOption(
  Schema.Struct({ ...due, ticket_id: Schema.String, message_id: Schema.String, created_at: Schema.String }),
);

const decodeCookingRow = Schema.decodeUnknownOption(
  Schema.Struct({
    ...due,
    event_id: Schema.String,
    type: Schema.Literals(cookingEventTypes),
    day_id: Schema.String,
    date: Schema.String,
    revision: Schema.String,
    task_id: Schema.NullOr(Schema.String),
    timer_id: Schema.NullOr(Schema.String),
    timer_version: Schema.NullOr(Schema.Number),
    ends_at: Schema.NullOr(Schema.Number),
    previous_ends_at: Schema.NullOr(Schema.Number),
    occurred_at: Schema.Number,
    own: Schema.Number,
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

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Signs and POSTs due outbox rows (Standard Webhooks) for support messages and cooking days, leasing each
 * row so overlapping runs never send it twice at once. Each retry keeps its `webhook-id` and signs a fresh
 * timestamp. A cooking subscription's changes are sent one at a time in sequence order, and a change that
 * was not accepted is retried before any later one is sent; a receiver can still see a repeat when its
 * answer was lost. Never fails; the D1 outboxes own retries across invocations.
 */
export const deliverEvents = Effect.fn("events.deliver")(function* (env: EventsEnv, limit = 25) {
  const db = env.DB;
  const now = Date.now();
  // A run takes up nothing new after 20 seconds: a request gives its background work 30, and one send may
  // wait 5. What is left goes out with the next run.
  const until = now + 20_000;
  const accessId = yield* Effect.promise(() => secretValue(env.MARCUS_HOOKS_ACCESS_CLIENT_ID));
  const accessSecret = yield* Effect.promise(() => secretValue(env.MARCUS_HOOKS_ACCESS_CLIENT_SECRET));
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.withScope);
  const allowed = destinations(env);

  // A cooking change is claimed only when every earlier one for its subscription is claimed with it, so a
  // change that is being sent or is waiting to be retried holds back the ones after it.
  const inOrder = `AND NOT EXISTS (SELECT 1 FROM cooking_event_outbox b
           WHERE b.subscription_id=o.subscription_id AND b.seq < o.seq AND b.state='pending'
             AND (b.next_attempt_at > ?1 OR b.leased_until > ?1))`;

  /** Leases the due rows of an outbox until a minute after `at`, and returns them. */
  const claim = (table: "event_outbox" | "cooking_event_outbox", at = now) =>
    database(() =>
      db
        .prepare(
          `UPDATE ${table} SET leased_until=?3
       WHERE rowid IN (
         SELECT o.rowid FROM ${table} o JOIN event_subscriptions s ON s.id=o.subscription_id
         WHERE o.state='pending' AND o.next_attempt_at <= ?1 AND o.leased_until <= ?1
           AND s.active=1 AND s.expires_at > ?1 ${table === "cooking_event_outbox" ? inOrder : ""}
         ORDER BY o.seq LIMIT ?2)
       RETURNING subscription_id, seq, webhook_id, leased_until`,
        )
        .bind(at, limit, at + 60_000)
        .all(),
    ).pipe(
      Effect.flatMap((rows) => decodeClaims(rows.results)),
      // Nothing was claimed that this run can deliver; rows it did lease are retried once the lease expires.
      Effect.catch((error) =>
        record("delivery_failed", { reason: error._tag, outcome: "error" }, error).pipe(Effect.as([])),
      ),
    );

  /** Sends one claimed row, records how it went on the row and its subscription, and says whether it arrived. */
  const send = Effect.fn("events.send")(function* (
    table: "event_outbox" | "cooking_event_outbox",
    row: Schema.Schema.Type<Schema.Struct<typeof due>>,
    body: string,
  ) {
    if (row.leased_until <= Date.now()) return false;
    const timestamp = String(Math.floor(Date.now() / 1000));

    const { outcome, error } = yield* Effect.gen(function* () {
      const verified =
        table === "event_outbox" ? allowed.support(row.url) : allowed.cooking(row.url).verified;

      if (!verified) return { outcome: "abandoned", error: "unverified_destination" } satisfies Delivery;

      const signature = yield* Effect.tryPromise(() =>
        sign(row.secret, `${row.webhook_id}.${timestamp}.${body}`),
      );

      const response = yield* client.execute(
        HttpClientRequest.post(row.url).pipe(
          HttpClientRequest.setHeaders({
            "webhook-id": row.webhook_id,
            "webhook-timestamp": timestamp,
            "webhook-signature": `v1,${signature}`,
            "X-MCP-Subscription-Id": row.subscription_id,
            ...(accessId &&
              accessSecret &&
              table === "event_outbox" && {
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

    const attempts = row.attempts + 1;
    const exhausted = outcome === "retry" && attempts >= backoffMs.length;

    // Only the immediately preceding claim settlement can authorize a change to subscription health.
    const [settled] = yield* database(() =>
      db.batch([
        db
          .prepare(
            `UPDATE ${table} AS o SET state=?, attempts=?, next_attempt_at=?, leased_until=0
               WHERE ${held} AND o.leased_until>?`,
          )
          .bind(
            outcome === "delivered"
              ? "delivered"
              : outcome === "abandoned" || exhausted
                ? "abandoned"
                : "pending",
            attempts,
            Date.now() + (backoffMs[attempts - 1] ?? 0),
            ...identity(row),
            Date.now(),
          ),
        outcome === "delivered"
          ? db
              .prepare(
                "UPDATE event_subscriptions SET last_delivery_at=?, last_error=NULL WHERE id=? AND changes()=1",
              )
              .bind(Date.now(), row.subscription_id)
          : db
              .prepare(
                `UPDATE event_subscriptions SET last_error=COALESCE(?, last_error),
                     failed_since=COALESCE(failed_since, ?), active=CASE WHEN ? THEN 0 ELSE active END
                   WHERE id=? AND changes()=1`,
              )
              .bind(error, Date.now(), exhausted ? 1 : 0, row.subscription_id),
      ]),
    );

    if (!settled.meta.changes) return false;
    yield* record(exhausted || outcome === "abandoned" ? "delivery_failed" : "delivery", {
      attempts,
      outcome: exhausted ? "exhausted" : outcome,
      reason: error ?? outcome,
    });

    return outcome !== "retry";
  });

  // A row that fails keeps its lease until it expires, then a later run retries it.
  const guarded = <E extends Error & { readonly _tag: string }>(delivery: Effect.Effect<void, E>) =>
    delivery.pipe(
      Effect.catch((error) => record("delivery_failed", { reason: error._tag, outcome: "error" }, error)),
    );

  yield* Effect.forEach(
    yield* claim("event_outbox"),
    (claimed) =>
      Effect.gen(function* () {
        const value = yield* database(() =>
          db
            .prepare(
              `SELECT o.subscription_id,o.seq,o.webhook_id,o.leased_until,o.attempts,s.url,s.secret,
                  m.ticket_id,m.id AS message_id,m.created_at
           FROM event_outbox o JOIN event_subscriptions s ON s.id=o.subscription_id
           JOIN marcus_messages m ON m.seq=o.seq
           WHERE ${held}`,
            )
            .bind(...identity(claimed))
            .first(),
        );

        const row = decodeDueRow(value);

        if (Option.isNone(row)) return;
        const message = row.value;

        yield* send(
          "event_outbox",
          message,
          JSON.stringify({
            eventId: message.message_id,
            name: SUPPORT_MESSAGE,
            timestamp: message.created_at,
            data: { ticketId: message.ticket_id, messageId: message.message_id, seq: message.seq },
            cursor: yield* watermark(db, message.subscription_id),
          }),
        );
      }).pipe(guarded),
    { concurrency: "unbounded", discard: true },
  );

  const sendCooking = Effect.fn("events.sendCooking")(function* (claimed: typeof Claim.Type) {
    const value = yield* database(() =>
      db
        .prepare(
          `SELECT o.subscription_id,o.seq,o.webhook_id,o.leased_until,o.attempts,s.url,s.secret,
             e.id AS event_id,e.type,e.day_id,d.date,e.revision,e.task_id,e.timer_id,e.timer_version,
             e.ends_at,e.previous_ends_at,e.occurred_at,
             (e.actor IS NOT NULL AND e.actor=s.principal) AS own
           FROM cooking_event_outbox o JOIN event_subscriptions s ON s.id=o.subscription_id
           JOIN cooking_events e ON e.day_id=o.day_id AND e.seq=o.seq
           JOIN cooking_days d ON d.id=e.day_id
           WHERE ${held}`,
        )
        .bind(...identity(claimed))
        .first(),
    );

    const row = decodeCookingRow(value);

    // Its day is gone or it does not read as a change, so it can never be sent. It is given up, not left
    // pending, where it would hold the subscription's cursor and every later change behind it.
    if (Option.isNone(row)) {
      const abandoned = yield* database(() =>
        db
          .prepare(
            `UPDATE cooking_event_outbox AS o SET state='abandoned', leased_until=0
             WHERE ${held} AND o.leased_until>?`,
          )
          .bind(...identity(claimed), Date.now())
          .run(),
      );

      if (!abandoned.meta.changes) return false;
      yield* record("delivery_failed", { reason: "unreadable_change", outcome: "abandoned" });

      return true;
    }

    const event = row.value;

    return yield* send(
      "cooking_event_outbox",
      event,
      JSON.stringify({
        eventId: event.event_id,
        name: COOKING_DAY_CHANGED,
        timestamp: iso(event.occurred_at),
        data: {
          type: event.type,
          dayId: event.day_id,
          date: event.date,
          revision: event.revision,
          sequence: event.seq,
          taskId: event.task_id,
          ...(event.timer_id !== null && { timerId: event.timer_id }),
          ...(event.timer_version !== null && { timerVersion: event.timer_version }),
          ...(event.ends_at !== null && { endsAt: iso(event.ends_at) }),
          ...(event.previous_ends_at !== null && { previousEndsAt: iso(event.previous_ends_at) }),
          ...(event.own === 1 && { own: true }),
        },
        cursor: yield* cookingWatermark(db, event.subscription_id, event.date),
      }),
    );
  });

  /**
   * One round of cooking deliveries, and how many changes it took up. One subscription's changes go out one
   * at a time, oldest first. A change that is not accepted stops the ones after it: they are handed back and
   * wait until it has been retried.
   */
  const round = Effect.fn("events.cookingRound")(function* () {
    const claims = yield* claim("cooking_event_outbox", Date.now());
    const cooking = new Map<string, (typeof Claim.Type)[]>();

    for (const claimed of claims)
      cooking.set(claimed.subscription_id, [...(cooking.get(claimed.subscription_id) ?? []), claimed]);

    yield* Effect.forEach(
      cooking.values(),
      (rows) =>
        Effect.gen(function* () {
          const ordered = rows.toSorted((a, b) => a.seq - b.seq);

          for (const [index, claimed] of ordered.entries()) {
            if (Date.now() < until && (yield* sendCooking(claimed))) continue;

            // Hand back what this run still holds, so the next run takes it up in order: the changes behind
            // one that was not accepted, or this one too when the run is out of time. A change that was
            // tried no longer carries this lease, so naming it here changes nothing.
            yield* database(() =>
              db
                .prepare(
                  `UPDATE cooking_event_outbox SET leased_until=0
                   WHERE subscription_id=?1 AND state='pending' AND leased_until=?2
                     AND (seq,webhook_id) IN (SELECT value->>'$.seq',value->>'$.webhook_id' FROM json_each(?3))`,
                )
                .bind(claimed.subscription_id, claimed.leased_until, JSON.stringify(ordered.slice(index)))
                .run(),
            );

            return;
          }
        }).pipe(guarded),
      { concurrency: "unbounded", discard: true },
    );

    return claims.length;
  });

  // A change that was written while an earlier one was still being sent could not be taken up by its own
  // run, which found the earlier one leased. The run that sent the earlier one takes it up here, so it does
  // not wait for the next minute. A change that failed is not due again, so the rounds end; they also end
  // with the run's time, and after about a hundred changes, which keeps a run inside a Worker's limit on
  // D1 queries. The next minute's run carries on from there.
  for (let taken = 0; taken < 100 && Date.now() < until;) {
    const claimed = yield* round();

    if (!claimed) break;
    taken += claimed;
  }
}, privateHttp);
