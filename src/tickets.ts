import type { Storage } from "./storage";
import { Effect, Schema } from "effect";
import { acknowledged, chain, execute, database, decodeStored, NotFound, Conflict } from "./storage";
import {
  TicketStatusSchema,
  TicketResourceSchema,
  TicketDetailSchema,
  TicketSummarySchema,
  type NewTicketSchema,
  type NewTicketMessageSchema,
  type TicketStatus,
} from "./tickets-contract";

/** A household member verified at a transport boundary; tickets never take authors from request bodies. */
export type TicketAuthor = { id: string; name: string };

const TicketRow = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  opened_by: Schema.String,
  opened_by_name: Schema.String,
  status: TicketStatusSchema,
  status_line: Schema.String,
  updated_at: Schema.String,
});

const MessageRow = Schema.Struct({
  id: Schema.String,
  author_id: Schema.NullOr(Schema.String),
  author_name: Schema.NullOr(Schema.String),
  text: Schema.String,
  created_at: Schema.String,
});

const ChangeRow = Schema.Struct({
  tool: Schema.String,
  author_id: Schema.String,
  author_name: Schema.String,
  created_at: Schema.String,
});

const decodeTicket = decodeStored(TicketRow);

const decodeTickets = decodeStored(Schema.Array(TicketRow));

const decodeMessages = decodeStored(Schema.Array(MessageRow));

const decodeMessageOwner = decodeStored(
  Schema.Struct({
    ticket_id: Schema.String,
    author_id: Schema.String,
    text: Schema.String,
    opening: Schema.Number,
    resource: Schema.NullOr(Schema.fromJsonString(TicketResourceSchema)),
  }),
);

const sameResource = Schema.toEquivalence(Schema.NullOr(TicketResourceSchema));

const decodeChanges = decodeStored(Schema.Array(ChangeRow));

const decodeSummaries = decodeStored(Schema.Array(TicketSummarySchema));

const decodeDetail = decodeStored(TicketDetailSchema);

const summary = (row: typeof TicketRow.Type) => ({
  ticketId: row.id,
  title: row.title,
  openedBy: { id: row.opened_by, name: row.opened_by_name },
  status: row.status,
  statusLine: row.status_line,
  updatedAt: row.updated_at,
});

const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

/** Title shown in the household list: the first line of the opening message, shortened. */
const titleOf = (text: string) => {
  const line = text.trim().split("\n")[0].trim();

  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};

/** Only a newly inserted household message can hand a ticket to Marcus or queue notifications. */
export const writeTicketMessage = Effect.fn("tickets.writeTicketMessage")(function* (
  db: Storage,
  author: TicketAuthor,
  input:
    | ({ kind: "open" } & typeof NewTicketSchema.Type)
    | ({ kind: "reply"; ticketId: string } & typeof NewTicketMessageSchema.Type),
) {
  const { ticketId, messageId, text } = input;

  const message = (when: string) =>
    db
      .prepare(`INSERT INTO marcus_messages(id,ticket_id,seq,author_id,author_name,text)
         SELECT ?,id,(SELECT COALESCE(MAX(seq),0)+1 FROM marcus_messages),?,?,?
         FROM marcus_tickets WHERE id=? AND ${when} ON CONFLICT(id) DO NOTHING`)
      .bind(messageId, author.id, author.name, text, ticketId);

  const notify = (when: string) =>
    db
      .prepare(`INSERT INTO event_outbox(subscription_id,seq,webhook_id)
         SELECT s.id, m.seq, 'msg_' || lower(hex(randomblob(16)))
         FROM event_subscriptions s JOIN marcus_messages m ON m.id=?
         WHERE ${when} AND s.name='support.message' AND s.expires_at > ?`)
      .bind(messageId, Date.now());

  // Only a fresh opening can create its message; only a fresh reply can reset the status.
  const writes =
    input.kind === "open"
      ? chain(
          db
            .prepare(
              `INSERT INTO marcus_tickets(id,title,opened_by,opened_by_name,resource)
           SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM marcus_messages WHERE id=?)
           ON CONFLICT(id) DO NOTHING`,
            )
            .bind(
              ticketId,
              titleOf(text),
              author.id,
              author.name,
              input.resource ? JSON.stringify(input.resource) : null,
              messageId,
            ),
          message,
          notify,
        )
      : chain(
          message("1"),
          (when) =>
            db
              .prepare(`UPDATE marcus_tickets SET status='sent', status_line='', updated_at=${now}
                  WHERE id=? AND ${when}`)
              .bind(ticketId),
          notify,
        );

  const reads = ticketReads(db, ticketId);

  const { data, result } = yield* execute(db, { messageId, writes }, ({ messageId, writes }) => ({
    replay: "identity",
    admission: {
      kind: "predicate",
      statements: writes.statements,
      test: { sql: "EXISTS (SELECT 1 FROM marcus_messages WHERE id=?)", bindings: [messageId] },
    },
    evidence: {
      sql: `(SELECT json_object('ticket_id',m.ticket_id,'author_id',m.author_id,'text',m.text,'resource',t.resource,
      'opening',m.seq=(SELECT MIN(seq) FROM marcus_messages WHERE ticket_id=m.ticket_id))
      FROM marcus_messages m JOIN marcus_tickets t ON t.id=m.ticket_id WHERE m.id=?)`,
      bindings: [messageId],
    },
    after: reads,
    miss: () =>
      input.kind === "open"
        ? new Conflict({
            message: "This conversation already has an opening message. Open it to send a reply.",
          })
        : new NotFound({ message: "That conversation couldn’t be found." }),
  }));

  const saved = yield* decodeMessageOwner(data);

  if (
    saved.ticket_id !== ticketId ||
    saved.author_id !== author.id ||
    saved.text !== text ||
    (input.kind === "open"
      ? saved.opening !== 1 || !sameResource(saved.resource, input.resource ?? null)
      : saved.opening !== 0)
  )
    return yield* new Conflict({
      message:
        "This message ID was already used for a different message. Review the conversation before sending another.",
    });

  return {
    ticket: yield* ticketDetail(reads.map(result)),
    queued: result(writes.last).meta.changes > 0,
  };
});

/** Lists every household ticket, most recently active first. */
export const listTickets = Effect.fn("tickets.listTickets")(function* (db: Storage) {
  const rows = yield* database(() =>
    db.prepare("SELECT * FROM marcus_tickets ORDER BY updated_at DESC, id").all(),
  );

  return yield* decodeSummaries((yield* decodeTickets(rows.results)).map(summary));
});

/** Reads one ticket and its whole conversation, oldest message first. */
export const getTicket = Effect.fn("tickets.getTicket")(function* (db: Storage, ticketId: string) {
  return yield* ticketDetail(yield* database(() => db.read(ticketReads(db, ticketId))));
});

const ticketReads = (db: Storage, ticketId: string) => [
  db.prepare("SELECT * FROM marcus_tickets WHERE id=?").bind(ticketId),
  db.prepare("SELECT * FROM marcus_messages WHERE ticket_id=? ORDER BY created_at, rowid").bind(ticketId),
  db
    .prepare("SELECT tool,author_id,author_name,created_at FROM marcus_actions WHERE ticket_id=? ORDER BY id")
    .bind(ticketId),
];

const ticketDetail = Effect.fnUntraced(function* ([ticket, messages, changes]: D1Result[]) {
  if (!ticket.results[0]) return yield* new NotFound({ message: "That conversation couldn’t be found." });

  return yield* decodeDetail({
    ...summary(yield* decodeTicket(ticket.results[0])),
    messages: (yield* decodeMessages(messages.results)).map((row) => ({
      id: row.id,
      author: row.author_id === null ? "marcus" : { id: row.author_id, name: row.author_name ?? "" },
      text: row.text,
      at: row.created_at,
    })),
    changes: (yield* decodeChanges(changes.results)).map((row) => ({
      tool: row.tool,
      for: { id: row.author_id, name: row.author_name },
      at: row.created_at,
    })),
  });
});

const SupportMessageRow = Schema.Struct({
  seq: Schema.Number,
  ticket_id: Schema.String,
  id: Schema.String,
  text: Schema.String,
  author_id: Schema.String,
  author_name: Schema.String,
  title: Schema.String,
  opened_by: Schema.String,
  opened_by_name: Schema.String,
  resource: Schema.NullOr(Schema.fromJsonString(TicketResourceSchema)),
});

const decodeSupportMessages = decodeStored(Schema.Array(SupportMessageRow));

/** Human messages after `after`, across every ticket, in seq order; Marcus's replies are never included. */
export const supportMessages = Effect.fn("tickets.supportMessages")(function* (
  db: Storage,
  after: number,
  limit: number,
) {
  const rows = yield* database(() =>
    db
      .prepare(
        `SELECT m.seq,m.ticket_id,m.id,m.text,m.author_id,m.author_name,t.title,t.opened_by,t.opened_by_name,t.resource
           FROM marcus_messages m JOIN marcus_tickets t ON t.id=m.ticket_id
           WHERE m.seq > ? ORDER BY m.seq LIMIT ?`,
      )
      .bind(after, limit)
      .all(),
  );

  return (yield* decodeSupportMessages(rows.results)).map((row) => {
    const base = { title: row.title, openedBy: { id: row.opened_by, name: row.opened_by_name } };
    // Omit the key entirely for tickets that are not about a household record.
    const ticket = row.resource ? { ...base, resource: row.resource } : base;

    return {
      seq: row.seq,
      ticketId: row.ticket_id,
      messageId: row.id,
      text: row.text,
      author: { id: row.author_id, name: row.author_name },
      ticket,
    };
  });
});

/** Claims one immutable update, including status-only updates. Only a fresh claim can advance the status. */
export const supportUpdate = Effect.fn("tickets.supportUpdate")(function* (
  db: Storage,
  update: {
    ticketId: string;
    updateId: string;
    statusSeq: number;
    status: Exclude<TicketStatus, "sent">;
    text?: string;
    statusLine?: string;
  },
) {
  const { ticketId, updateId, statusSeq, status, statusLine = "", text } = update;

  // Older Workers recorded only a reply. Its ticket and text can prove a duplicate, never a new status.
  const writes = chain(
    db
      .prepare(`INSERT INTO marcus_updates(update_id,ticket_id,status_seq,status,status_line)
       SELECT ?1,id,?3,?4,?5 FROM marcus_tickets WHERE id=?2
         AND NOT EXISTS (SELECT 1 FROM marcus_messages WHERE update_id=?1)
       ON CONFLICT(update_id) DO NOTHING`)
      .bind(updateId, ticketId, statusSeq, status, statusLine),
    ...(text === undefined
      ? []
      : [
          (when: string) =>
            db
              .prepare(`INSERT INTO marcus_messages(id,ticket_id,update_id,text)
                SELECT lower(hex(randomblob(16))),?,?,? WHERE ${when}`)
              .bind(ticketId, updateId, text),
        ]),
    (when) =>
      db
        .prepare(`UPDATE marcus_tickets SET status=?, status_line=?, status_seq=?, updated_at=${now}
             WHERE id=? AND status_seq < ? AND ${when}`)
        .bind(status, statusLine, statusSeq, ticketId, statusSeq),
  );

  // Use the same evidence for the tool result and any ticket-authorized success audit. Empty text is
  // not a valid reply, so it represents an update with no message.
  const accepted = `SELECT 1 FROM marcus_tickets t
    LEFT JOIN marcus_updates u ON u.update_id=?
    LEFT JOIN marcus_messages m ON m.update_id=?
    WHERE t.id=? AND COALESCE(m.text,'')=? AND (
      (u.ticket_id=t.id AND u.status_seq=? AND u.status=? AND u.status_line=?)
      OR (u.update_id IS NULL AND m.ticket_id=t.id AND t.status_seq>=?))`;

  const bindings = [updateId, updateId, ticketId, text ?? "", statusSeq, status, statusLine, statusSeq];

  const ticket = db.prepare("SELECT 1 FROM marcus_tickets WHERE id=?").bind(ticketId);
  yield* execute(db, { writes, bindings }, ({ writes, bindings }) => ({
    replay: "ticket",
    admission: {
      kind: "predicate",
      statements: writes.statements,
      test: { sql: `EXISTS (${accepted})`, bindings },
    },
    evidence: acknowledged,
    after: [ticket],
    miss: (result) =>
      !result(ticket).results.length
        ? new NotFound({ message: `No ticket ${ticketId} exists.` })
        : new Conflict({
            message:
              "This update ID was already used for a different update. Use a new ID for a new reply or status.",
          }),
  }));

  return { ok: true as const };
});
