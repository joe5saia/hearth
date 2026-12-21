import { Option, Schema } from "effect";
import type { Outcome, Publication } from "./storage";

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
  Schema.fromJsonString(
    Schema.Struct({
      jsonrpc: Schema.Literal("2.0"),
      id: Schema.Union([Schema.String, Schema.Number]),
      method: Schema.Literal("tools/call"),
      params: Schema.Struct({ name: Schema.String, arguments: Schema.optional(Schema.Json) }),
    }),
  ),
);

// Checked with Schema.is, never decoded: the stored replay keeps every field of the tool result.
const isToolResponse = Schema.is(
  Schema.Struct({
    result: Schema.optional(
      Schema.Struct({
        isError: Schema.optional(Schema.Boolean),
        structuredContent: Schema.optional(Schema.Json),
      }),
    ),
  }),
);

// A malformed stored claim throws, as a corrupt idempotency row cannot be replayed safely.
const decodeClaim = Schema.decodeUnknownSync(
  Schema.Struct({ request_hash: Schema.String, result: Schema.NullOr(Schema.String) }),
);

const Receipt = Schema.Struct({ receipt: Schema.String, data: Schema.Record(Schema.String, Schema.Json) });

/** A committed action's identity and the values needed to reconstruct its response. */
export type Receipt = typeof Receipt.Type;

/** A replay supplies only the committed evidence, never permission to execute the mutation again. */
export type Action = { readonly publish: Publication } | { readonly replay: typeof Receipt.Type };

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
  serve: (request: Request, action?: Action) => Promise<Response>,
) {
  const body = await request.clone().text();
  const parsed = decodeToolCall(body);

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

  const lookup = db
    .prepare("SELECT request_hash,result FROM mcp_idempotency WHERE principal=? AND key=?")
    .bind(principal, key);

  const [, existing] = await db.batch([
    db.prepare("DELETE FROM mcp_idempotency WHERE created_at < ?").bind(now - weekMs),
    lookup,
  ]);

  const replay = (stored: ReturnType<typeof decodeClaim>, request: Request) => {
    if (stored.request_hash !== hash)
      return refuse("This Idempotency-Key was already used for a different change.", 422);

    // A pending claim from an older Worker may already have changed the household.
    if (stored.result === null)
      return refuse("This change is still running. Retry with the same key shortly.", 409);

    const result: unknown = JSON.parse(stored.result);

    if (Schema.is(Receipt)(result)) return serve(request, { replay: result });

    // Legacy claims and refusals hold the complete tool envelope.
    return Response.json(
      { jsonrpc: "2.0", id: call.id, result },
      { headers: { "Cache-Control": "no-store" } },
    );
  };

  if (existing.results.length) return replay(decodeClaim(existing.results[0]), request);

  const receipt = crypto.randomUUID();
  const args = JSON.stringify(call.params.arguments ?? null);
  const parts: D1PreparedStatement[] = [];

  // Each recipe can fit D1 independently while the combined audit exceeds its 2 MB row limit.
  // A UTF-16 code unit costs at most three UTF-8 bytes. Keep surrogate pairs together.
  if (new TextEncoder().encode(args).length > 1_900_000) {
    for (let start = 0; start < args.length;) {
      let end = Math.min(start + 600_000, args.length);

      if (/[\uD800-\uDBFF]/.test(args[end - 1])) end--;
      parts.push(
        db
          .prepare(`INSERT INTO marcus_action_arguments(receipt,position,part)
        SELECT receipt,?,? FROM marcus_actions WHERE receipt=?`)
          .bind(parts.length, args.slice(start, end), receipt),
      );
      start = end;
    }
  }

  let state: Parameters<Publication["settle"]>[0] | undefined;

  // A plain INSERT is the fence: a concurrent winner rolls back this entire batch, including
  // statements preceding the claim. No pending key is visible between transactions.
  const prepare = ({
    when = "changes()>0",
    data = `json_object('ok',json('true'))`,
    bindings = [],
    snapshots,
  }: Outcome) => {
    return {
      receipt: [
        db
          .prepare(`INSERT INTO mcp_idempotency(principal,key,request_hash,created_at,result)
        SELECT ?,?,?,?,json_object('receipt',?,'data',json(${data})) WHERE ${when}`)
          .bind(principal, key, hash, now, receipt, ...bindings),
        db
          .prepare(`INSERT INTO marcus_actions(ticket_id,message_id,author_id,author_name,tool,arguments,receipt)
        SELECT ?,?,?,?,?,?,? WHERE changes()=1`)
          .bind(
            message.ticketId,
            message.messageId,
            message.authorId,
            message.authorName,
            call.params.name,
            parts.length ? JSON.stringify({ argumentParts: parts.length }) : args,
            receipt,
          ),
        ...parts,
      ],
      snapshots: snapshots?.(receipt) ?? [],
    };
  };

  const response = await serve(request, {
    publish: {
      prepare,
      settle(outcome) {
        // A later read or external delivery failure cannot undo an acknowledged commit.
        if (state !== "committed") state = outcome;
      },
    },
  });

  if (!response.ok) return response;
  const outcome: unknown = await response.clone().json();

  if (!isToolResponse(outcome) || !outcome.result) return response;

  if (state === "committed" && !outcome.result.isError) return response;

  // SDK validation can refuse before the handler runs. A guard miss is terminal only once
  // the operation returns a refusal (cooking can retry an intermediate miss in the same call).
  if (state === undefined || state === "refused") {
    if (outcome.result.isError) {
      const claimed = await db
        .prepare(`INSERT INTO mcp_idempotency(principal,key,request_hash,created_at,result)
        VALUES(?,?,?,?,?) ON CONFLICT(principal,key) DO NOTHING`)
        .bind(principal, key, hash, now, JSON.stringify(outcome.result))
        .run();

      if (claimed.meta.changes) return response;
    } else {
      // A successful no-op still needs a receipt so a retry cannot become a new edit.
      try {
        await db.batch(
          prepare({ when: "1", data: "?", bindings: [JSON.stringify(outcome.result.structuredContent)] })
            .receipt,
        );

        return response;
      } catch (error) {
        if (!(await lookup.first())) throw error;
      }
    }
  }

  // A rejected D1 call may be a lost acknowledgement or a competing claim. Never cache a
  // storage failure over a committed result, and never rerun a write to resolve ambiguity.
  const winner = await lookup.first();

  if (!winner) return response;
  const claim = decodeClaim(winner);

  // This request already tried delivering its own feedback. Only an explicit retry may
  // resume an unconfirmed delivery, using the same intake ID and signed envelope.
  if (call.params.name === "feedback" && claim.result !== null) {
    const saved: unknown = JSON.parse(claim.result);

    if (Schema.is(Receipt)(saved) && saved.receipt === receipt) return response;
  }

  const retry = new Request(request.url, { method: request.method, headers: request.headers, body });

  return replay(claim, retry);
}
