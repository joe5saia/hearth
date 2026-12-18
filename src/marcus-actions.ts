import { Option, Schema } from "effect";

/** Household tools that never change data; calls to them need no idempotency key and leave no record. */
export const readOnlyTools = new Set([
  "list_collections",
  "search_recipes",
  "get_recipes",
  "list_groceries",
  "list_meals",
  "list_shopping_lists",
  "get_shopping_list",
  "get_cooking_day",
  "propose_cooking_day",
  "support_messages",
]);

/** A household member's message a support call acts through. */
export type TicketMessage = { ticketId: string; messageId: string; authorId: string; authorName: string };

const decodeMessageRow = Schema.decodeUnknownOption(
  Schema.Struct({ ticket_id: Schema.String, author_id: Schema.String, author_name: Schema.String }),
);

/** The message a support call acts through, if a household member wrote it in the last 24 hours. */
export async function ticketMessage(db: D1Database, messageId: string): Promise<TicketMessage | undefined> {
  const row = decodeMessageRow(
    await db
      .prepare(
        `SELECT ticket_id, author_id, author_name FROM marcus_messages
         WHERE id=? AND author_id IS NOT NULL
           AND created_at > strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day')`,
      )
      .bind(messageId)
      .first(),
  );

  if (Option.isNone(row)) return undefined;

  return {
    ticketId: row.value.ticket_id,
    messageId,
    authorId: row.value.author_id,
    authorName: row.value.author_name,
  };
}

const decodeToolCall = Schema.decodeUnknownOption(
  Schema.Struct({
    jsonrpc: Schema.Literal("2.0"),
    id: Schema.Union([Schema.String, Schema.Number]),
    method: Schema.Literal("tools/call"),
    params: Schema.Struct({ name: Schema.String, arguments: Schema.optional(Schema.Json) }),
  }),
);

// Checked with Schema.is, never decoded: the stored replay keeps every field of the tool result.
const isToolResponse = Schema.is(
  Schema.Struct({ result: Schema.optional(Schema.Struct({ isError: Schema.optional(Schema.Boolean) })) }),
);

// A malformed stored claim throws, as a corrupt idempotency row cannot be replayed safely.
const decodeClaim = Schema.decodeUnknownSync(
  Schema.Struct({ request_hash: Schema.String, result: Schema.NullOr(Schema.String) }),
);

// A claim with no stored result after this long belongs to a call that crashed; a retry may run again.
const abandonedClaimMs = 60_000;

const weekMs = 7 * 86_400_000;

const refuse = (error: string, status: number) =>
  Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });

/**
 * Runs a household write from Marcus at most once per `Idempotency-Key`: a repeated key returns the first
 * result, and a key reused with different arguments is refused. A successful write is recorded against
 * the ticket and the household member whose message it acted on. Reads and other methods pass through.
 */
export async function actOnce(
  request: Request,
  db: D1Database,
  principal: string,
  message: TicketMessage,
  serve: (request: Request) => Promise<Response>,
) {
  const parsed = decodeToolCall(
    await request
      .clone()
      .json()
      .catch(() => null),
  );

  if (Option.isNone(parsed) || readOnlyTools.has(parsed.value.params.name)) return serve(request);
  const call = parsed.value;
  const key = request.headers.get("Idempotency-Key");

  if (!key || key.length > 200)
    return refuse("Household changes need an Idempotency-Key of up to 200 characters.", 400);

  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify([call.params.name, call.params.arguments ?? null])),
  );

  const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  const now = Date.now();

  const [, claimed] = await db.batch([
    db
      .prepare(
        `DELETE FROM mcp_idempotency WHERE created_at < ?3
           OR (principal=?1 AND key=?2 AND result IS NULL AND created_at < ?4)`,
      )
      .bind(principal, key, now - weekMs, now - abandonedClaimMs),
    db
      .prepare("INSERT OR IGNORE INTO mcp_idempotency(principal,key,request_hash,created_at) VALUES(?,?,?,?)")
      .bind(principal, key, hash, now),
  ]);

  if (!claimed.meta.changes) {
    const stored = decodeClaim(
      await db
        .prepare("SELECT request_hash,result FROM mcp_idempotency WHERE principal=? AND key=?")
        .bind(principal, key)
        .first(),
    );

    if (stored.request_hash !== hash)
      return refuse("This Idempotency-Key was already used for a different change.", 422);

    if (stored.result === null)
      return refuse("This change is still running. Retry with the same key shortly.", 409);

    return Response.json(
      { jsonrpc: "2.0", id: call.id, result: JSON.parse(stored.result) },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  const release = () =>
    db
      .prepare("DELETE FROM mcp_idempotency WHERE principal=? AND key=? AND result IS NULL")
      .bind(principal, key)
      .run();

  let response: Response;

  try {
    response = await serve(request);
  } catch (error) {
    await release();
    throw error;
  }

  const body = await response.text();
  const outcome: unknown = response.ok ? JSON.parse(body) : null;

  // Only a tool result is replayable; transport and protocol failures leave the key free to retry.
  if (!isToolResponse(outcome) || !outcome.result) await release();
  else
    await db.batch([
      db
        .prepare("UPDATE mcp_idempotency SET result=? WHERE principal=? AND key=?")
        .bind(JSON.stringify(outcome.result), principal, key),
      ...(outcome.result.isError
        ? []
        : [
            db
              .prepare(
                `INSERT INTO marcus_actions(ticket_id,message_id,author_id,author_name,tool,arguments)
                 VALUES(?,?,?,?,?,?)`,
              )
              .bind(
                message.ticketId,
                message.messageId,
                message.authorId,
                message.authorName,
                call.params.name,
                JSON.stringify(call.params.arguments ?? null),
              ),
          ]),
    ]);

  return new Response(body, response);
}
