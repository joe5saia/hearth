import { Schema } from "effect";

const uuid = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
);

/** Where Marcus is in a ticket; only Marcus moves it past `sent`. */
export const TicketStatusSchema = Schema.Literals(["sent", "working", "waiting_on_you", "done", "failed"]);

/** Ticket statuses, in the order the UI explains them. */
export type TicketStatus = typeof TicketStatusSchema.Type;

/** A household record a ticket is about, pinned to the revision the person was looking at. */
export const TicketResourceSchema = Schema.Struct({
  kind: Schema.Literal("recipe"),
  id: Schema.String.check(Schema.isBetweenLength(1, 200)),
  revision: Schema.String.check(Schema.isBetweenLength(1, 200)),
});

/** One message's text: 1–4,000 characters with something besides whitespace. */
export const TicketTextSchema = Schema.String.check(Schema.isBetweenLength(1, 4000), Schema.isPattern(/\S/));

/** Opens a ticket. The browser creates both IDs once per draft and resends them unchanged until a 2xx. */
export const NewTicketSchema = Schema.Struct({
  ticketId: uuid,
  messageId: uuid,
  text: TicketTextSchema,
  resource: Schema.optionalKey(TicketResourceSchema),
});

/** Adds a message to a ticket; a repeated `messageId` returns the stored ticket without a second message. */
export const NewTicketMessageSchema = Schema.Struct({ messageId: uuid, text: TicketTextSchema });

/** A household member as Cloudflare Access verified them; never taken from a request body. */
export const TicketPersonSchema = Schema.Struct({ id: Schema.String, name: Schema.String });

/** One row of the household's ticket list. */
export const TicketSummarySchema = Schema.Struct({
  ticketId: Schema.String,
  title: Schema.String,
  openedBy: TicketPersonSchema,
  status: TicketStatusSchema,
  statusLine: Schema.String,
  updatedAt: Schema.String,
});

/** A message in a ticket: a household member's, or Marcus's reply. */
export const TicketMessageSchema = Schema.Struct({
  id: Schema.String,
  author: Schema.Union([TicketPersonSchema, Schema.Literal("marcus")]),
  text: Schema.String,
  at: Schema.String,
});

/** A household change Marcus made in a ticket, and the member whose message it acted on. */
export const TicketChangeSchema = Schema.Struct({
  tool: Schema.String,
  for: TicketPersonSchema,
  at: Schema.String,
});

/** A ticket with its whole conversation and Marcus's changes, oldest first. */
export const TicketDetailSchema = Schema.Struct({
  ...TicketSummarySchema.fields,
  messages: Schema.Array(TicketMessageSchema),
  changes: Schema.Array(TicketChangeSchema),
});

/** A ticket with its conversation, as the website API returns it. */
export type TicketDetail = typeof TicketDetailSchema.Type;

/** A ticket list row, as the website API returns it. */
export type TicketSummary = typeof TicketSummarySchema.Type;
