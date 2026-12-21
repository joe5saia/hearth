import { Effect, Layer, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiHttpApi, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { explained, failureText, HouseholdClient } from "../../api";
import { HouseholdApi } from "../../household-api";
import { icon } from "../../icons";
import { TicketDetailSchema, type TicketStatus } from "../../tickets-contract";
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

// Marcus answers on his own time, so both queries reread while the page shows them.
const poll = "5 seconds";

/** Every conversation, most recently active first. */
class ListTickets extends UiHttpApi.QueryService<ListTickets>()("Marcus/ListTickets", {
  api: HouseholdApi,
  client: HouseholdClient,
  group: "marcus",
  endpoint: "listTickets",
  staleTime: 0,
  refetchInterval: poll,
}) {}

/** One conversation with its messages and Marcus's changes. */
class GetTicket extends UiHttpApi.QueryService<GetTicket>()("Marcus/GetTicket", {
  api: HouseholdApi,
  client: HouseholdClient,
  group: "marcus",
  endpoint: "getTicket",
  args: { ticketId: Schema.String },
  request: ({ ticketId }) => ({ params: { ticketId } }),
  staleTime: 0,
  refetchInterval: poll,
}) {}

const composerField = Html.ref("Marcus.composer", "textarea");

const selected = Schema.NullOr(Schema.String);

const outgoing = Schema.Struct({
  ticketId: selected,
  messageId: Schema.String,
  newTicketId: Schema.String,
  text: Schema.String,
});

// The conversations themselves live in the query cache; the Model holds only what the person is doing.
const Model = Schema.Struct({
  selected,
  reading: Schema.Boolean,
  draft: Schema.String,
  pending: Schema.NullOr(Schema.Literals(["submitted", "edited"])),
  retry: Schema.NullOr(outgoing),
  error: Schema.String,
  generation: Schema.Number,
});

const Message = UiSchema.TaggedEnum({
  Opened: { ticketId: selected },
  ReturnedToList: {},
  Edited: { draft: Schema.String },
  PressedSendShortcut: {},
  Submitted: {},
  Sent: { generation: Schema.Number, detail: TicketDetailSchema },
  Failed: { generation: Schema.Number, retry: outgoing, error: Schema.String },
});

/** Only an unconfirmed send of the same text to the same ticket may reuse IDs. */
export class Send extends Command.Service<Send>()("Marcus/Send", {
  args: {
    ticketId: selected,
    text: Schema.String,
    retry: Schema.NullOr(outgoing),
    generation: Schema.Number,
  },
  success: Message,
  // A send may have landed even when it wasn't confirmed, so the list and every open conversation reread.
  invalidates: () => [ListTickets, GetTicket],
}) {
  /** Posts through the signed-in household client and returns the conversation generation. */
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { marcus } = yield* HouseholdClient;

      return ({ ticketId, text, retry, generation }) => {
        // An unconfirmed POST may already have succeeded. Only a different draft gets fresh IDs.
        const message =
          retry?.text === text && retry.ticketId === ticketId
            ? retry
            : { ticketId, text, messageId: crypto.randomUUID(), newTicketId: crypto.randomUUID() };

        const { messageId, newTicketId } = message;

        return explained(
          ticketId
            ? marcus.addTicketMessage({ params: { ticketId }, payload: { messageId, text } })
            : marcus.openTicket({ payload: { ticketId: newTicketId, messageId, text } }),
        ).pipe(
          Effect.match({
            onSuccess: (detail) => Message.Sent({ generation, detail }),
            onFailure: (failure) =>
              Message.Failed({
                generation,
                retry: message,
                error: failureText(
                  failure,
                  "Your message couldn’t be confirmed. Send it again; Marcus won’t get it twice.",
                ),
              }),
          }),
        );
      };
    }),
  );
}

/** Desktop and touch share one composer for the selected conversation. */
export const Conversations = Html.component({
  name: "Conversations",
  props: Schema.Struct({ touch: Schema.Boolean }),
  model: Model,
  message: Message,
  restore: false,
  queries: {
    tickets: { query: ListTickets, args: () => ({}), restore: false },
    // A conversation never shows under another's title while its own loads.
    detail: {
      query: GetTicket,
      args: ({ model }) => (model.selected === null ? undefined : { ticketId: model.selected }),
      dropPrevious: true,
      restore: false,
    },
  },
})
  .make({
    init: () => ({
      selected: null,
      reading: false,
      draft: "",
      pending: null,
      retry: null,
      error: "",
      generation: 0,
    }),
    update: {
      Opened: ($, { ticketId }) =>
        ticketId === $.model.selected
          ? $.evolve({ reading: true })
          : $.evolve({
              selected: ticketId,
              reading: true,
              draft: "",
              retry: null,
              error: "",
              generation: (n) => n + 1,
            }),
      ReturnedToList: ($) => $.evolve({ reading: false }),
      // Even retyping identical text starts a new draft once the previous one is on its way.
      Edited: ($, { draft }) => $.evolve({ draft, pending: $.model.pending ? "edited" : null }),
      PressedSendShortcut: ($) => $.run(HtmlCommand.requestSubmit(composerField, () => Component.noop)),
      Submitted: ($) => {
        const { selected, draft, pending, retry, generation } = $.model;
        const text = draft.trim();

        if (!text || pending) return $.model;

        // The result waits for the reread it triggers, so the sent message shows as the composer clears.
        return $.evolve({ pending: "submitted", error: "" }).run(
          Send.make({ ticketId: selected, text, retry, generation }).pipe(Command.afterRefetch(poll)),
        );
      },
      Sent: ($, { generation, detail }) => {
        // A send answered after the person moved to another conversation leaves that one alone.
        if (generation !== $.model.generation) return $.evolve({ pending: null });

        return $.evolve({
          pending: null,
          selected: detail.ticketId,
          draft: $.model.pending === "submitted" ? "" : $.model.draft,
          retry: null,
          generation: generation + 1,
        });
      },
      Failed: ($, { generation, retry, error }) =>
        generation !== $.model.generation
          ? $.evolve({ pending: null })
          : $.evolve({ pending: null, retry, error }),
    },
    view: (h, { selected, reading, draft, pending, error }) => {
      const sending = pending !== null;
      const { touch } = h.props;
      // A failed reread keeps the last copy on screen; the next poll tries again.
      const tickets = AsyncResult.getOrElse(h.queries.tickets, () => []);
      const detail = AsyncResult.getOrElse(h.queries.detail, () => null);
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
  .pipe(
    Component.provide(
      Layer.mergeAll(ListTickets.layer, GetTicket.layer, Send.layer).pipe(
        Layer.provide(HouseholdClient.layer),
      ),
    ),
  );

/** The polling conversation and its draft live only while the Marcus page is mounted. */
export function MessagesPage(h: Builder, state: State) {
  return Conversations(h, { props: { touch: state.device === "touch" } });
}
