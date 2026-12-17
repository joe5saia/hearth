import { Effect, Option, Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { browserEvent, browserResponse } from "../../browser-observability";
import { FeedbackDraftSchema, FeedbackInputSchema, type FeedbackDraft } from "../../feedback-contract";
import { icon } from "../../icons";
import { Action, type Builder, type State } from "../State";

const draftKey = "hearth-feedback-draft";

const attemptKey = "hearth-feedback-attempt";

const field = Html.ref("Feedback.request", "textarea");

const context = FeedbackDraftSchema.fields.context;

// Unlike a restored or submitted ticket, the field being edited can be empty.
const draft = Schema.Struct({ ...FeedbackDraftSchema.fields, request: Schema.String });

const Model = Schema.Struct({
  ticket: Schema.NullOr(draft),
  attempted: Schema.Boolean,
  busy: Schema.Boolean,
  sent: Schema.Boolean,
  error: Schema.String,
});

const Message = UiSchema.TaggedEnum({
  Loaded: { ticket: draft, attempted: Schema.Boolean },
  Edited: { request: Schema.String },
  PressedEnter: {},
  Submitted: {},
  Failed: { ticket: FeedbackInputSchema, error: Schema.String },
  Sent: {},
  StartedNew: {},
  Closed: {},
});

function stored<A>(operation: (storage: Storage) => A) {
  try {
    return operation(sessionStorage);
  } catch {
    // Private browsing may disallow storage. Keep the draft in the mounted form.
    return undefined;
  }
}

const readDraft = Schema.decodeUnknownOption(Schema.fromJsonString(FeedbackDraftSchema));

function persist(ticket: FeedbackDraft) {
  stored((storage) => storage.setItem(draftKey, JSON.stringify(ticket)));
}

const Load = Command.make(
  "Feedback/Load",
  { args: { context, fresh: Schema.Boolean } },
  ({ context, fresh }) =>
    Effect.sync(() => {
      if (!fresh) {
        const saved = readDraft(stored((storage) => storage.getItem(draftKey)));

        if (Option.isSome(saved))
          return Message.Loaded({
            ticket: saved.value,
            attempted: stored((storage) => storage.getItem(attemptKey)) === saved.value.id,
          });
      }

      const ticket: FeedbackDraft = { schemaVersion: 2, id: crypto.randomUUID(), request: "", context };

      if (fresh) {
        persist(ticket);
        stored((storage) => storage.removeItem(attemptKey));
      }

      return Message.Loaded({ ticket, attempted: false });
    }),
);

const Save = Command.make("Feedback/Save", { args: { ticket: draft } }, ({ ticket }) =>
  Effect.sync(() => persist(ticket)).pipe(Effect.as(Component.noop)),
);

class Submit extends Command.Service<Submit>()("Feedback/Submit", {
  args: { ticket: draft },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ ticket }) =>
      Effect.gen(function* () {
        const submission = {
          ...ticket,
          clientSubmittedAt: ticket.clientSubmittedAt ?? new Date().toISOString(),
        };

        persist(submission);
        stored((storage) => storage.setItem(attemptKey, ticket.id));

        const started = performance.now();
        const request = { operation: "feedback", method: "POST", relatedOperationId: ticket.id } as const;
        let received: Response | undefined;

        return yield* Effect.tryPromise(async () => {
          const response = await fetch("/api/feedback", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Hearth-Operation-Id": ticket.id },
            body: JSON.stringify(submission),
            signal: AbortSignal.timeout(15000),
          });

          received = response;
          browserEvent("browser_request", {
            ...request,
            ...browserResponse(response.headers, ticket.id),
            status: response.status,
            outcome: response.ok ? "success" : "error",
            durationMs: performance.now() - started,
          });

          const body: unknown = await response.json();

          if (!response.ok) {
            const failure = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.String }))(body);

            if (Option.isSome(failure))
              return Message.Failed({ ticket: submission, error: failure.value.error });
          } else if (
            Schema.is(Schema.Struct({ id: Schema.Literal(ticket.id), status: Schema.Literal("queued") }))(
              body,
            )
          ) {
            stored((storage) => {
              storage.removeItem(draftKey);
              storage.removeItem(attemptKey);
            });

            return Message.Sent();
          }

          return unconfirmed(submission);
        }).pipe(
          Effect.orElseSucceed(() => {
            if (!received)
              browserEvent("browser_request", {
                ...request,
                outcome: "network_error",
                durationMs: performance.now() - started,
              });

            return unconfirmed(submission);
          }),
        );
      }),
    ),
  );
}

function unconfirmed(ticket: typeof FeedbackInputSchema.Type) {
  return Message.Failed({ ticket, error: "We couldn’t confirm delivery. Retry safely with this draft." });
}

const Feedback = Html.component({
  name: "Feedback",
  props: Schema.Struct({ context }),
  model: Model,
  message: Message,
  events: Action.cases.Closed,
  restore: false,
})
  .make({
    init: ($) =>
      $.set({ ticket: null, attempted: false, busy: false, sent: false, error: "" }).run(
        Load.make({ context: $.props.context, fresh: false }),
      ),
    update: {
      Loaded: ($, { ticket, attempted }) => {
        const next = $.evolve({ ticket, attempted, error: "" });

        return $.model.ticket ? next : next.run(HtmlCommand.focus(field, () => Component.noop));
      },
      Edited: ($, { request }) => {
        if (!$.model.ticket || $.model.attempted) return $.model;
        const ticket = { ...$.model.ticket, request };

        return $.evolve({ ticket }).run(Save.make({ ticket }));
      },
      PressedEnter: ($) => $.run(HtmlCommand.requestSubmit(field, () => Component.noop)),
      Submitted: ($) => {
        const { ticket, busy, sent } = $.model;

        if (!ticket?.request.trim() || busy || sent) return $.model;

        return $.evolve({ attempted: true, busy: true, error: "" }).run(Submit.make({ ticket }));
      },
      Failed: ($, { ticket, error }) => $.evolve({ ticket, error, busy: false }),
      Sent: ($) => $.evolve({ sent: true, busy: false }),
      StartedNew: ($) => $.run(Load.make({ context: $.props.context, fresh: true })),
      Closed: ($) => $.emit(Action.Closed()),
    },
    view: (h, { ticket, attempted, busy, sent, error }) => {
      if (!ticket) return h.text("");

      if (sent)
        return h.div
          .class("feedback-success")
          .attr("role", "status")
          .children(
            h.span.class("feedback-check").children(icon(h, "Check", 24)),
            h.h3("On its way to Amp"),
            h.p(
              "Your ticket is queued. Amp will work on a separate demo for you to review. Nothing ships automatically.",
            ),
            h.p.class("muted").children(`Ticket ${ticket.id.slice(0, 8)}`),
            h.button.class("primary").on("click", Message.Closed()).children("Done"),
          );

      return h.form
        .class("modal-form feedback-form")
        .on("submit", Message.Submitted())
        .children(
          h.p.class("muted").children("A small fix or a fresh idea. What would make Hearth better?"),
          h.label.attr("for", "feedback-request").children("Your request"),
          h.textarea
            .ref(field)
            .attrs({
              id: "feedback-request",
              autofocus: "",
              required: "",
              rows: "4",
              maxlength: "4000",
              placeholder: "What would you like to change?",
              enterkeyhint: "send",
              "aria-describedby": "feedback-context feedback-hint",
              readonly: busy || attempted ? "" : undefined,
            })
            .value(ticket.request)
            .on("input", ({ value }) => Message.Edited({ request: value }))
            .on(
              "keydown",
              ({ key, shift, composing }) =>
                key === "Enter" && !shift && !composing ? Message.PressedEnter() : undefined,
              { preventDefault: true },
            ),
          h.p
            .class("feedback-context")
            .attr("id", "feedback-context")
            .children(
              icon(h, "MapPin", 15),
              ticket.context.page.detail || ticket.context.page.name,
              " · page context included",
            ),
          error && h.p.class("error").attr("role", "alert").children(error),
          // Inserting the alert must not remount the button and lose the touch hover state.
          h.div
            .key("footer")
            .class("feedback-footer")
            .children(
              h.p
                .class("muted")
                .attr("id", "feedback-hint")
                .children("Enter to send · Shift + Enter for a new line"),
              h.button
                .class("primary")
                .attr("type", "submit")
                .disabled(busy || !ticket.request.trim())
                .children(
                  busy ? "Sending…" : attempted ? "Retry ticket" : "Send ticket",
                  icon(h, "ArrowRight", 16),
                ),
            ),
          h.p
            .class("feedback-privacy muted")
            .children(
              "Sent to Amp for a tested demo, not an automatic release. Don’t include passwords or private household details.",
            ),
          attempted &&
            !busy &&
            h.p
              .class("feedback-privacy muted")
              .children(
                "Retrying sends the same ticket, never a second one. Need to write something else? ",
                h.button
                  .attr("type", "button")
                  .class("feedback-new")
                  .on("click", Message.StartedNew())
                  .children("Start a new ticket"),
                ". The previous ticket may still arrive.",
              ),
        );
    },
  })
  .pipe(Component.provide(Submit.layer));

/** Restores the tab's draft before rendering; the enclosing dialog handles dismissal. */
export function FeedbackForm(h: Builder, state: State) {
  return (
    state.modal?.kind === "feedback" &&
    Feedback(h, { props: { context: state.modal.context }, onEmit: (action) => action })
  );
}
