import { Effect, Layer, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiHttpApi, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { explained, failureText, HouseholdClient, writeUnconfirmed } from "../../api";
import { HouseholdApi } from "../../household-api";
import { icon } from "../../icons";
import type { TicketStatus } from "../../tickets-contract";
import { finish, FormAnswer, formJob, savingForm, submit, work } from "../Settlement";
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
  ...formJob(
    Schema.Number,
    Schema.Struct({ ticketId: selected, text: Schema.String }),
    Schema.Struct({ messageId: Schema.String, newTicketId: Schema.String }),
  ).fields,
  edit: Schema.Number,
});

// The conversations themselves live in the query cache; the Model holds only what the person is doing.
const Model = Schema.Struct({
  selected,
  reading: Schema.Boolean,
  draft: Schema.String,
  pending: Schema.NullOr(work(outgoing, FormAnswer)),
  error: Schema.String,
  visit: Schema.Number,
  edit: Schema.Number,
});

const Message = UiSchema.TaggedEnum({
  Opened: { ticketId: selected },
  ReturnedToList: {},
  Edited: { draft: Schema.String },
  PressedSendShortcut: {},
  Submitted: {},
  Answered: FormAnswer.fields,
});

/** Only an unconfirmed send of the same text to the same ticket may reuse IDs. */
export class Send extends Command.Service<Send>()("Marcus/Send", {
  args: outgoing,
  success: Message,
  // A send may have landed even when it wasn't confirmed, so the list and every open conversation reread.
  invalidates: () => [ListTickets, GetTicket],
}) {
  /** The opening ticket and message IDs are fixed before the Command runs. */
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { marcus } = yield* HouseholdClient;

      return ({ operationId, proposal: { ticketId, text }, identity: { messageId, newTicketId } }) =>
        explained(
          ticketId
            ? marcus.addTicketMessage({ params: { ticketId }, payload: { messageId, text } })
            : marcus.openTicket({ payload: { ticketId: newTicketId, messageId, text } }),
        ).pipe(
          Effect.match({
            onSuccess: () => Message.Answered({ operationId, outcome: "accepted", error: "" }),
            onFailure: (failure) =>
              Message.Answered({
                operationId,
                outcome: writeUnconfirmed(failure) ? "unknown" : "rejected",
                error: failureText(
                  failure,
                  "Your message couldn’t be confirmed. Send it again; Marcus won’t get it twice.",
                ),
              }),
          }),
        );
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
      error: "",
      visit: 0,
      edit: 0,
    }),
    update: {
      Opened: ($, { ticketId }) =>
        ticketId === $.model.selected
          ? $.evolve({ reading: true })
          : $.evolve({
              selected: ticketId,
              reading: true,
              draft: "",
              error: "",
              visit: (n) => n + 1,
            }),
      ReturnedToList: ($) => $.evolve({ reading: false }),
      // Even retyping identical text starts a new draft once the previous one is on its way.
      Edited: ($, { draft }) => $.evolve({ draft, edit: (n) => n + 1 }),
      PressedSendShortcut: ($) => $.run(HtmlCommand.requestSubmit(composerField, () => Component.noop)),
      Submitted: ($) => {
        const { selected, draft, pending, visit, edit } = $.model;
        const text = draft.trim();

        if (!text) return $.model;

        const attempt = submit(
          pending,
          visit,
          { ticketId: selected, text },
          { messageId: crypto.randomUUID(), newTicketId: crypto.randomUUID() },
        );

        if (!attempt) return $.model;
        const job = { ...attempt, edit };

        // The result waits for the reread it triggers, so the sent message shows as the composer clears.
        return $.evolve({ pending: { job }, error: "" }).run(Send.make(job).pipe(Command.afterRefetch(poll)));
      },
      Answered: ($, answer) => {
        const result = finish($.model.pending, answer, $.model.visit);

        if (!result) return $.model;
        const { job, owns, pending } = result;

        if (!owns) return $.evolve({ pending });

        if (answer.outcome !== "accepted") return $.evolve({ pending, error: answer.error });

        return $.evolve({
          pending,
          selected: job.proposal.ticketId ?? job.identity.newTicketId,
          draft: job.edit === $.model.edit ? "" : $.model.draft,
        });
      },
    },
    view: (h, { selected, reading, draft, pending, error }) => {
      const sending = savingForm(pending);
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
