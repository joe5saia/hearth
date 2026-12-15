import { Effect, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { api, ApiError } from "../../api";
import { icon } from "../../icons";
import { TicketDetailSchema, TicketSummarySchema, type TicketStatus } from "../../tickets-contract";
import type { Builder, State } from "../State";

const statusLabel: Record<TicketStatus, string> = {
  sent: "Sent",
  working: "Marcus is working",
  waiting_on_you: "Waiting on you",
  done: "Done",
  failed: "Couldn’t finish",
};

function changeLabel(tool: string) {
  const [verb, ...rest] = tool.split("_");

  return [verb.endsWith("e") ? `${verb}d` : `${verb}ed`, ...rest].join(" ");
}

const messageTime = (at: string) =>
  new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

const tickets = Schema.Array(TicketSummarySchema);

const composerField = Html.ref("Marcus.composer", "textarea");

const selected = Schema.NullOr(Schema.String);

const outgoing = Schema.Struct({
  ticketId: selected,
  messageId: Schema.String,
  newTicketId: Schema.String,
  text: Schema.String,
});

const Model = Schema.Struct({
  tickets,
  selected,
  detail: Schema.NullOr(TicketDetailSchema),
  reading: Schema.Boolean,
  draft: Schema.String,
  sending: Schema.Boolean,
  retry: Schema.NullOr(outgoing),
  error: Schema.String,
  generation: Schema.Number,
});

const Message = UiSchema.TaggedEnum({
  ReceivedList: { tickets },
  ReceivedDetail: { detail: TicketDetailSchema },
  Opened: { ticketId: selected },
  ReturnedToList: {},
  Edited: { draft: Schema.String },
  PressedSendShortcut: {},
  Submitted: {},
  Sent: { generation: Schema.Number, detail: TicketDetailSchema },
  Failed: { generation: Schema.Number, retry: outgoing, error: Schema.String },
});

const list = Effect.tryPromise(async () => (await api("marcus/tickets")).json()).pipe(
  Effect.flatMap(Schema.decodeUnknownEffect(tickets)),
  Effect.map((tickets) => Message.ReceivedList({ tickets })),
);

const RefreshList = Command.make("Marcus/RefreshList", { args: {} }, () =>
  list.pipe(Effect.orElseSucceed(() => Component.noop)),
);

function conversations(ticketId: string | null) {
  const refresh = Stream.fromEffect(list);

  if (!ticketId) return refresh;

  const detail = Effect.tryPromise(async () => (await api(`marcus/tickets/${ticketId}`)).json()).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(TicketDetailSchema)),
    Effect.map((detail) => Message.ReceivedDetail({ detail })),
  );

  return Stream.concat(refresh, Stream.fromEffect(detail));
}

class Send extends Command.Service<Send>()("Marcus/Send", {
  args: {
    ticketId: selected,
    text: Schema.String,
    retry: Schema.NullOr(outgoing),
    generation: Schema.Number,
  },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ ticketId, text, retry, generation }) =>
      Effect.gen(function* () {
        // An unconfirmed POST may already have succeeded. Only a different draft gets fresh IDs.
        const message =
          retry?.text === text && retry.ticketId === ticketId
            ? retry
            : { ticketId, text, messageId: crypto.randomUUID(), newTicketId: crypto.randomUUID() };

        const { messageId, newTicketId } = message;

        return yield* Effect.tryPromise({
          try: async () => {
            const response = ticketId
              ? await api(`marcus/tickets/${ticketId}/messages`, "POST", { messageId, text })
              : await api("marcus/tickets", "POST", { ticketId: newTicketId, messageId, text });

            return response.json();
          },
          catch: (failure) => failure,
        }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(TicketDetailSchema)),
          Effect.match({
            onSuccess: (detail) => Message.Sent({ generation, detail }),
            onFailure: (failure) =>
              Message.Failed({
                generation,
                retry: message,
                error:
                  failure instanceof ApiError
                    ? failure.message
                    : "Your message couldn’t be confirmed. Send it again; Marcus won’t get it twice.",
              }),
          }),
        );
      }),
    ),
  );
}

const Conversations = Html.component({
  name: "Conversations",
  props: Schema.Struct({ touch: Schema.Boolean }),
  model: Model,
  message: Message,
  restore: false,
})
  .make({
    init: () => ({
      tickets: [],
      selected: null,
      detail: null,
      reading: false,
      draft: "",
      sending: false,
      retry: null,
      error: "",
      generation: 0,
    }),
    update: {
      ReceivedList: ($, { tickets }) => $.evolve({ tickets }),
      ReceivedDetail: ($, { detail }) =>
        detail.ticketId === $.model.selected ? $.evolve({ detail }) : $.model,
      Opened: ($, { ticketId }) =>
        ticketId === $.model.selected
          ? $.evolve({ reading: true })
          : $.evolve({
              selected: ticketId,
              reading: true,
              detail: null,
              draft: "",
              retry: null,
              error: "",
              generation: (n) => n + 1,
            }),
      ReturnedToList: ($) => $.evolve({ reading: false }),
      Edited: ($, { draft }) => $.evolve({ draft }),
      PressedSendShortcut: ($) => $.run(HtmlCommand.requestSubmit(composerField, () => Component.noop)),
      Submitted: ($) => {
        const { selected, draft, sending, retry, generation } = $.model;
        const text = draft.trim();

        if (!text || sending) return $.model;

        return $.evolve({ sending: true, error: "" }).run(
          Send.make({ ticketId: selected, text, retry, generation }),
        );
      },
      Sent: ($, { generation, detail }) => {
        if (generation !== $.model.generation) return $.evolve({ sending: false });

        const next = $.evolve({
          sending: false,
          selected: detail.ticketId,
          detail,
          draft: "",
          retry: null,
          generation: generation + 1,
        });

        // Creating a conversation refreshes the list independently of opening the new thread.
        return $.model.selected === null ? next.run(RefreshList.make({})) : next;
      },
      Failed: ($, { generation, retry, error }) =>
        generation !== $.model.generation
          ? $.evolve({ sending: false })
          : $.evolve({ sending: false, retry, error }),
    },
    // Opening a conversation or confirming a send replaces the poll, including any outstanding read.
    subscriptions: ({ model }) => [
      Subscription.make("conversations", [model.selected, model.generation], ([ticketId]) =>
        Stream.tick("5 seconds").pipe(
          Stream.flatMap(() => conversations(ticketId).pipe(Stream.catch(() => Stream.empty))),
        ),
      ),
    ],
    view: (h, { tickets, selected, detail, reading, draft, sending, error }) => {
      const { touch } = h.props;
      const prefix = touch ? "touch-messages" : "messages";

      const timeline = detail
        ? [
            ...detail.messages.map((message) => ({ at: message.at, message })),
            ...detail.changes.map((change, index) => ({ at: change.at, change, index })),
          ].sort((a, b) => a.at.localeCompare(b.at))
        : [];

      const sendLabel = sending ? "Sending…" : error ? "Send again" : "Send";

      const composer = h.textarea
        .ref(composerField)
        .attrs({
          "aria-label": "Message to Marcus",
          placeholder: selected ? "Reply to Marcus" : "What should Marcus do?",
          maxlength: "4000",
          rows: touch ? "2" : "3",
        })
        .value(draft)
        .on("input", ({ value }) => Message.Edited({ draft: value }));

      return h.div.class(touch ? `touch-messages${reading ? " reading" : ""}` : "messages-page").children(
        h.aside
          .class(`${prefix}-list`)
          .attr("aria-label", "Conversations")
          .children(
            h.button
              .class(touch ? "primary" : "primary messages-new")
              .attr("aria-pressed", `${selected === null}`)
              .on("click", Message.Opened({ ticketId: null }))
              .children(icon(h, "Plus", 17), " New message"),
            tickets.length === 0 && h.p.class(`${prefix}-hint`).children("No conversations yet."),
            h.ul(
              tickets.map((ticket) =>
                h.li.key(ticket.ticketId).children(
                  h.button
                    .class(ticket.ticketId === selected ? "active" : "")
                    .attr("aria-current", ticket.ticketId === selected ? "true" : undefined)
                    .on("click", Message.Opened({ ticketId: ticket.ticketId }))
                    .children(
                      h.strong(ticket.title),
                      h.span
                        .class(`${prefix}-status status-${ticket.status}`)
                        .children(statusLabel[ticket.status]),
                      h.small(`${ticket.openedBy.name} · ${messageTime(ticket.updatedAt)}`),
                    ),
                ),
              ),
            ),
          ),
        h.section
          .class(`${prefix}-thread`)
          .attr("aria-label", detail ? detail.title : "New message")
          .children(
            touch &&
              h.button
                .class("text-button touch-messages-back")
                .on("click", Message.ReturnedToList())
                .children(icon(h, "ChevronLeft", 18), " Conversations"),
            selected === null
              ? h.div
                  .class("empty-state")
                  .children(
                    icon(h, "MessagesSquare", touch ? 36 : 40),
                    h.h2("Ask Marcus"),
                    h.p(
                      "Ask for a change to a recipe, your meal plan or the shopping list. Marcus replies here.",
                    ),
                  )
              : !detail
                ? h.p.class(`${prefix}-hint`).children("Loading conversation…")
                : [
                    h.header(
                      h.h2(detail.title),
                      h.span
                        .class(`${prefix}-status status-${detail.status}`)
                        .children(statusLabel[detail.status], detail.statusLine && ` · ${detail.statusLine}`),
                    ),
                    h.ol.class(`${prefix}-bubbles`).children(
                      timeline.map((entry) =>
                        "message" in entry
                          ? h.li
                              .key(entry.message.id)
                              .class(entry.message.author === "marcus" ? "from-marcus" : "from-person")
                              .children(
                                h.span
                                  .class(`${prefix}-author`)
                                  .children(
                                    `${entry.message.author === "marcus" ? "Marcus" : entry.message.author.name} · ${messageTime(entry.at)}`,
                                  ),
                                h.p(entry.message.text),
                              )
                          : h.li
                              .key(`change-${entry.index}`)
                              .class(`${prefix}-change`)
                              .children(
                                icon(h, "PencilLine", 14),
                                ` Marcus ${changeLabel(entry.change.tool)} for ${entry.change.for.name} · ${messageTime(entry.at)}`,
                              ),
                      ),
                    ),
                  ],
            h.form
              .class(`${prefix}-composer`)
              .on("submit", Message.Submitted())
              .children(
                error && h.p.class("error").attr("role", "alert").children(error),
                touch
                  ? composer
                  : composer.on("keydown", ({ key, meta, ctrl }) =>
                      key === "Enter" && (meta || ctrl) ? Message.PressedSendShortcut() : undefined,
                    ),
                h.button
                  .class("primary")
                  .attr("aria-label", touch ? "Send" : undefined)
                  .disabled(sending || !draft.trim())
                  .children(icon(h, "Send", touch ? 18 : 16), " ", touch ? h.span(sendLabel) : sendLabel),
              ),
          ),
      );
    },
  })
  .pipe(Component.provide(Send.layer));

/** The polling conversation and its draft live only while the Marcus page is mounted. */
export function MessagesPage(h: Builder, state: State) {
  return Conversations(h, { props: { touch: state.device === "touch" } });
}
