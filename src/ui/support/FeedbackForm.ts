import { Effect, Option, Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { ApiError, writeUnconfirmed } from "../../api";
import { browserEvent, browserResponse } from "../../browser-observability";
import { FeedbackDraftSchema, FeedbackInputSchema, type FeedbackDraft } from "../../feedback-contract";
import { icon } from "../../icons";
import { Action, type Builder, type State } from "../State";
import { finish, FormAnswer, formJob, savingForm, submit, work } from "../Settlement";

const draftKey = "hearth-feedback-draft";

const field = Html.ref("Feedback.request", "textarea");

const context = FeedbackDraftSchema.fields.context;

// Unlike a restored or submitted ticket, the field being edited can be empty.
const draft = Schema.Struct({ ...FeedbackDraftSchema.fields, request: Schema.String });

const { id, clientSubmittedAt, ...content } = FeedbackInputSchema.fields;

const submission = formJob(id, Schema.Struct(content), Schema.Struct({ id, clientSubmittedAt }));

const Model = Schema.Struct({
  ticket: Schema.NullOr(draft),
  pending: Schema.NullOr(work(submission, FormAnswer)),
  sent: Schema.Boolean,
  error: Schema.String,
});

const Message = UiSchema.TaggedEnum({
  Loaded: { ticket: draft },
  Edited: { request: Schema.String },
  PressedEnter: {},
  Submitted: {},
  Answered: FormAnswer.fields,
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

/** Restore a tab's ticket or explicitly start another one. */
export const Load = Command.make(
  "Feedback/Load",
  { args: { context, fresh: Schema.Boolean } },
  ({ context, fresh }) =>
    Effect.sync(() => {
      if (!fresh) {
        const saved = readDraft(stored((storage) => storage.getItem(draftKey)));

        if (Option.isSome(saved)) return Message.Loaded({ ticket: saved.value });
      }

      const ticket: FeedbackDraft = { schemaVersion: 2, id: crypto.randomUUID(), request: "", context };

      if (fresh) persist(ticket);

      return Message.Loaded({ ticket });
    }),
);

/** Keep an editable draft across dismissal. */
export const Save = Command.make("Feedback/Save", { args: { ticket: draft } }, ({ ticket }) =>
  Effect.sync(() => persist(ticket)).pipe(Effect.as(Component.noop)),
);

/** A retry carries the same ticket ID, original timestamp and page context. */
export class Submit extends Command.Service<Submit>()("Feedback/Submit", {
  args: submission,
  success: Message,
}) {
  /** Only a matching queue receipt releases the persisted draft. */
  static readonly layer = this.toLayer(
    Effect.succeed(({ operationId, proposal, identity }) =>
      Effect.gen(function* () {
        const ticket = { ...proposal, ...identity };

        // A single tab-local write freezes both the content and the first attempt across reload.
        persist(ticket);

        const started = performance.now();
        const request = { operation: "feedback", method: "POST", relatedOperationId: ticket.id } as const;
        let received: Response | undefined;

        return yield* Effect.tryPromise(async () => {
          const response = await fetch("/api/feedback", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Hearth-Operation-Id": ticket.id },
            body: JSON.stringify(ticket),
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

            if (Option.isSome(failure)) {
              const error = new ApiError({ status: response.status, message: failure.value.error });

              return Message.Answered({
                operationId,
                outcome: writeUnconfirmed(error) ? "unknown" : "rejected",
                error: error.message,
              });
            }
          } else if (
            Schema.is(Schema.Struct({ id: Schema.Literal(ticket.id), status: Schema.Literal("queued") }))(
              body,
            )
          ) {
            stored((storage) => {
              const current = readDraft(storage.getItem(draftKey));

              if (Option.isNone(current) || current.value.id !== ticket.id) return;
              storage.removeItem(draftKey);
            });

            return Message.Answered({ operationId, outcome: "accepted", error: "" });
          }

          return unconfirmed(operationId);
        }).pipe(
          Effect.orElseSucceed(() => {
            if (!received)
              browserEvent("browser_request", {
                ...request,
                outcome: "network_error",
                durationMs: performance.now() - started,
              });

            return unconfirmed(operationId);
          }),
        );
      }),
    ),
  );
}

function unconfirmed(operationId: string) {
  return Message.Answered({
    operationId,
    outcome: "unknown",
    error: "We couldn’t confirm delivery. Retry safely with this draft.",
  });
}

/** The mounted ticket owns its draft even when a previous request is still in flight. */
export const Feedback = Html.component({
  name: "Feedback",
  props: Schema.Struct({ context }),
  model: Model,
  message: Message,
  events: Action.cases.Closed,
  restore: false,
})
  .make({
    init: ($) =>
      $.set({ ticket: null, pending: null, sent: false, error: "" }).run(
        Load.make({ context: $.props.context, fresh: false }),
      ),
    update: {
      Loaded: ($, { ticket }) => {
        const next = $.evolve({ ticket, pending: null, sent: false, error: "" });

        return $.model.ticket ? next : next.run(HtmlCommand.focus(field, () => Component.noop));
      },
      Edited: ($, { request }) => {
        if (!$.model.ticket || $.model.ticket.clientSubmittedAt) return $.model;
        const ticket = { ...$.model.ticket, request };

        return $.evolve({ ticket }).run(Save.make({ ticket }));
      },
      PressedEnter: ($) => $.run(HtmlCommand.requestSubmit(field, () => Component.noop)),
      Submitted: ($) => {
        const { ticket, pending, sent } = $.model;

        if (!ticket?.request.trim() || sent) return $.model;
        const { id, clientSubmittedAt, ...proposal } = ticket;

        const job = submit(pending, id, proposal, {
          id,
          clientSubmittedAt: clientSubmittedAt ?? new Date().toISOString(),
        });

        if (!job) return $.model;

        return $.evolve({
          ticket: { ...job.proposal, ...job.identity },
          pending: { job },
          error: "",
        }).run(Submit.make(job));
      },
      Answered: ($, answer) => {
        if (!$.model.ticket) return $.model;
        const result = finish($.model.pending, answer, $.model.ticket.id);

        if (!result || !result.owns) return $.model;

        return $.evolve({
          pending: result.pending,
          error: answer.error,
          sent: answer.outcome === "accepted",
        });
      },
      StartedNew: ($) => $.run(Load.make({ context: $.props.context, fresh: true })),
      Closed: ($) => $.emit(Action.Closed()),
    },
    view: (h, { ticket, pending, sent, error }) => {
      if (!ticket) return h.text("");
      const busy = savingForm(pending);
      const attempted = !!ticket.clientSubmittedAt;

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
