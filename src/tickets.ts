import { Effect, Schema } from "effect";
import { database, stored, NotFound, Conflict } from "./storage";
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

const summary = (row: typeof TicketRow.Type) => ({
  ticketId: row.id,
  title: row.title,
  openedBy: { id: row.opened_by, name: row.opened_by_name },
  status: row.status,
  statusLine: row.status_line,
  updatedAt: row.updated_at,
});

const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

/**
 * Inserts one human message with the next household-wide seq, and one outbox row for every unexpired
 * webhook subscription, in the caller's batch. A repeated message ID inserts nothing.
 */
const humanMessage = (
  db: D1Database,
  ticketId: string,
  messageId: string,
  author: TicketAuthor,
  text: string,
) => [
  db
    .prepare(
      `INSERT INTO marcus_messages(id,ticket_id,seq,author_id,author_name,text)
       SELECT ?1,?2,(SELECT COALESCE(MAX(seq),0)+1 FROM marcus_messages),?3,?4,?5
       WHERE NOT EXISTS (SELECT 1 FROM marcus_messages WHERE id=?1)`,
    )
    .bind(messageId, ticketId, author.id, author.name, text),
  // Only the row inserted by this batch matches seq=MAX(seq) with this ID; a repeat finds its old seq
  // already behind other subscribers' rows and INSERT OR IGNORE keeps the original outbox state.
  db
    .prepare(
      `INSERT OR IGNORE INTO event_outbox(subscription_id,seq,webhook_id)
       SELECT s.id, m.seq, 'msg_' || lower(hex(randomblob(16)))
       FROM event_subscriptions s JOIN marcus_messages m ON m.id=?1
       WHERE s.name='support.message' AND s.expires_at > ?2`,
    )
    .bind(messageId, Date.now()),
];

/** Title shown in the household list: the first line of the opening message, shortened. */
const titleOf = (text: string) => {
  const line = text.trim().split("\n")[0].trim();

  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};

/** Opens a ticket with its first message; resending the same IDs returns the stored ticket unchanged. */
export const openTicket = (db: D1Database, author: TicketAuthor, input: typeof NewTicketSchema.Type) =>
  Effect.gen(function* () {
    const existing = yield* database(() =>
      db.prepare("SELECT ticket_id FROM marcus_messages WHERE id=?").bind(input.messageId).first(),
    );

    if (existing && existing.ticket_id !== input.ticketId)
      return yield* new Conflict({ message: "This message already belongs to another conversation." });

    yield* database(() =>
      db.batch([
        db
          .prepare(
            `INSERT OR IGNORE INTO marcus_tickets(id,title,opened_by,opened_by_name,resource) VALUES(?,?,?,?,?)`,
          )
          .bind(
            input.ticketId,
            titleOf(input.text),
            author.id,
            author.name,
            input.resource ? JSON.stringify(input.resource) : null,
          ),
        ...humanMessage(db, input.ticketId, input.messageId, author, input.text),
      ]),
    );

    return yield* getTicket(db, input.ticketId);
  });

/** Adds a household member's message and hands the ticket back to Marcus; a repeated message ID changes nothing. */
export const addTicketMessage = (
  db: D1Database,
  author: TicketAuthor,
  ticketId: string,
  input: typeof NewTicketMessageSchema.Type,
) =>
  Effect.gen(function* () {
    const existing = yield* database(() =>
      db.prepare("SELECT ticket_id FROM marcus_messages WHERE id=?").bind(input.messageId).first(),
    );

    if (existing) {
      if (existing.ticket_id !== ticketId)
        return yield* new Conflict({ message: "This message already belongs to another conversation." });

      return yield* getTicket(db, ticketId);
    }

    const ticket = yield* database(() =>
      db.prepare("SELECT 1 FROM marcus_tickets WHERE id=?").bind(ticketId).first(),
    );

    if (!ticket) return yield* new NotFound({ message: "That conversation couldn’t be found." });

    yield* database(() =>
      db.batch([
        ...humanMessage(db, ticketId, input.messageId, author, input.text),
        db
          .prepare(`UPDATE marcus_tickets SET status='sent', status_line='', updated_at=${now} WHERE id=?`)
          .bind(ticketId),
      ]),
    );

    return yield* getTicket(db, ticketId);
  });

/** Lists every household ticket, most recently active first. */
export const listTickets = (db: D1Database) =>
  Effect.gen(function* () {
    const rows = yield* database(() =>
      db.prepare("SELECT * FROM marcus_tickets ORDER BY updated_at DESC, id").all(),
    );

    return yield* stored(() =>
      Schema.decodeUnknownSync(Schema.Array(TicketSummarySchema))(
        rows.results.map((row) => summary(Schema.decodeUnknownSync(TicketRow)(row))),
      ),
    );
  });

/** Reads one ticket and its whole conversation, oldest message first. */
export const getTicket = (db: D1Database, ticketId: string) =>
  Effect.gen(function* () {
    const [ticket, messages, changes] = yield* database(() =>
      db.batch([
        db.prepare("SELECT * FROM marcus_tickets WHERE id=?").bind(ticketId),
        db
          .prepare("SELECT * FROM marcus_messages WHERE ticket_id=? ORDER BY created_at, rowid")
          .bind(ticketId),
        db
          .prepare(
            "SELECT tool,author_id,author_name,created_at FROM marcus_actions WHERE ticket_id=? ORDER BY id",
          )
          .bind(ticketId),
      ]),
    );

    if (!ticket.results[0]) return yield* new NotFound({ message: "That conversation couldn’t be found." });

    return yield* stored(() =>
      Schema.decodeUnknownSync(TicketDetailSchema)({
        ...summary(Schema.decodeUnknownSync(TicketRow)(ticket.results[0])),
        messages: messages.results.map((value) => {
          const row = Schema.decodeUnknownSync(MessageRow)(value);

          return {
            id: row.id,
            author: row.author_id === null ? "marcus" : { id: row.author_id, name: row.author_name ?? "" },
            text: row.text,
            at: row.created_at,
          };
        }),
        changes: changes.results.map((value) => {
          const row = Schema.decodeUnknownSync(ChangeRow)(value);

          return { tool: row.tool, for: { id: row.author_id, name: row.author_name }, at: row.created_at };
        }),
      }),
    );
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

/** Human messages after `after`, across every ticket, in seq order; Marcus's replies are never included. */
export const supportMessages = (db: D1Database, after: number, limit: number) =>
  Effect.gen(function* () {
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

    return yield* stored(() =>
      rows.results.map((value) => {
        const row = Schema.decodeUnknownSync(SupportMessageRow)(value);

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
      }),
    );
  });

/**
 * Records Marcus's reply once per `updateId` and moves the status only when `statusSeq` is newer than
 * the stored one, so a delayed `working` never overwrites `done`.
 */
export const supportUpdate = (
  db: D1Database,
  update: {
    ticketId: string;
    updateId: string;
    statusSeq: number;
    status: Exclude<TicketStatus, "sent">;
    text?: string;
    statusLine?: string;
  },
) =>
  Effect.gen(function* () {
    const ticket = yield* database(() =>
      db.prepare("SELECT 1 FROM marcus_tickets WHERE id=?").bind(update.ticketId).first(),
    );

    if (!ticket) return yield* new NotFound({ message: `No ticket ${update.ticketId} exists.` });

    yield* database(() =>
      db.batch([
        ...(update.text === undefined
          ? []
          : [
              db
                .prepare(
                  `INSERT OR IGNORE INTO marcus_messages(id,ticket_id,update_id,text) VALUES(lower(hex(randomblob(16))),?,?,?)`,
                )
                .bind(update.ticketId, update.updateId, update.text),
            ]),
        db
          .prepare(
            `UPDATE marcus_tickets SET status=?, status_line=?, status_seq=?, updated_at=${now}
             WHERE id=? AND status_seq < ?`,
          )
          .bind(update.status, update.statusLine ?? "", update.statusSeq, update.ticketId, update.statusSeq),
      ]),
    );

    return { ok: true as const };
  });
