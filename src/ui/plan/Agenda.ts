import { Effect, Layer, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Mount, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  type ApiError,
  type ApiUnavailable,
  explained,
  failureText,
  HouseholdClient,
  writeUnconfirmed,
} from "../../api";
import {
  agendaLines,
  basicDraft,
  blockersOf,
  clock,
  CookingActionSchema,
  CookingAdjustmentsSchema,
  CookingDayDraftSchema,
  CookingDaySchema,
  dishTitle,
  prepDate,
  prepOf,
  prepWindow,
  draftOf,
  progressOf,
  reconcileDraft,
  resolveDay,
  slotTargets,
  stepsOf,
  type AgendaLine,
  type CookingDay,
  type CookingGroup,
  type CookingTask,
  type FitResult,
  type StepTask,
} from "../../cooking-contract";
import { lineKey, moveStep, previewDay, putServing, putTask, removeTask } from "../../cooking-edits";
import { DateSchema, SavedMealSchema as MealSchema } from "../../domain";
import { readableDate } from "../../format";
import { icon } from "../../icons";
import { Dialog } from "../Dialog";
import { Reorder, ReorderList } from "../Reorder";
import { ServingEditor, ServingEvents, TaskEditor, TaskEvents } from "./AgendaEditor";
import {
  agendaWork,
  CookAction,
  Cooking,
  dispatchCooking,
  GetCookingDay,
  snapshotOf,
  WorkSnapshot,
  type LinkedTimer,
} from "../cooking";
import { Action, type Builder, type State } from "../State";
import { finish, FormAnswer, formJob, owns, reconcile, savingForm, submit, work } from "../Settlement";
import { dispatchTimer, TimerAction, Timers } from "../timers/provider";

const slots = MealSchema.fields.slot.literals;

// Paired with the dish's name wherever it appears; never the only way to tell dishes apart.
const dishColors = ["#c49233", "#b75c35", "#704c65", "#427481", "#738539", "#c66647"];

const apply = formJob(
  Schema.Number,
  Schema.Struct({
    date: DateSchema,
    expectedRevision: Schema.NullOr(Schema.String),
    draft: CookingDayDraftSchema,
  }),
  Schema.String,
);

const adjustDay = formJob(
  Schema.Number,
  Schema.Struct({
    date: DateSchema,
    expectedRevision: Schema.String,
    adjustments: CookingAdjustmentsSchema,
  }),
  Schema.String,
);

const answer = Schema.Struct({ ...FormAnswer.fields, day: Schema.NullOr(CookingDaySchema) });

const Model = Schema.Struct({
  tab: Schema.String,
  /** Null follows the day: prep is open until cooking starts. */
  prepOpen: Schema.NullOr(Schema.Boolean),
  earlier: Schema.Boolean,
  /** The agenda's rows open for changes instead of for cooking. */
  editing: Schema.Boolean,
  dialog: Schema.NullOr(
    Schema.Union([
      Schema.Struct({ kind: Schema.Literal("step"), taskId: Schema.String }),
      Schema.Struct({
        kind: Schema.Literal("serve"),
        groupId: Schema.String,
        serveAt: Schema.Number,
        /** The schedule this dialog opened on; a save is refused once the agenda's times differ from it. */
        schedule: Schema.String,
      }),
      /** Changes a task, or adds one when `taskId` is null. */
      Schema.Struct({
        kind: Schema.Literal("task"),
        taskId: Schema.NullOr(Schema.String),
        prep: Schema.Boolean,
      }),
      Schema.Struct({ kind: Schema.Literal("serving"), groupId: Schema.String }),
    ]),
  ),
  /** The edit being saved: the row that takes focus after it, and whether a drag made it, which the list shows. */
  edit: Schema.NullOr(Schema.Struct({ focus: Schema.NullOr(Schema.String), dropped: Schema.Boolean })),
  /** Setup choices: meals left out, and serving targets by slot where they differ from the usual ones. */
  excluded: Schema.Array(Schema.String),
  serveAt: Schema.Record(Schema.String, Schema.Number),
  editor: Schema.Number,
  pending: Schema.NullOr(work(Schema.Union([apply, adjustDay]), answer)),
  error: Schema.String,
});

const press = {
  taskId: Schema.String,
  mealId: Schema.String,
  requestId: Schema.String,
  now: Schema.Number,
  close: Schema.Boolean,
};

const Message = UiSchema.TaggedEnum({
  ToggledEditing: {},
  OpenedTask: { taskId: Schema.NullOr(Schema.String), prep: Schema.Boolean },
  OpenedServing: { groupId: Schema.String },
  Edited: {
    edit: Schema.Union([
      TaskEvents.cases.PutTask,
      TaskEvents.cases.RemovedTask,
      ServingEvents.cases.PutServing,
    ]),
    requestId: Schema.String,
    now: Schema.Number,
  },
  MovedStep: {
    source: Schema.String,
    target: Schema.String,
    groupId: Schema.NullOr(Schema.String),
    requestId: Schema.String,
  },
  DayLoaded: { snapshot: WorkSnapshot },
  SelectedTab: { tab: Schema.String },
  ToggledPrep: { open: Schema.Boolean },
  ToggledEarlier: {},
  OpenedStep: { taskId: Schema.String },
  OpenedServe: { groupId: Schema.String, serveAt: Schema.Number, schedule: Schema.String },
  NudgedServe: { by: Schema.Number },
  ClosedDialog: {},
  Checked: { ...press, done: Schema.Boolean },
  PressedTimer: { ...press, action: CookingActionSchema },
  SubmittedServe: { requestId: Schema.String },
  ToggledDish: { mealId: Schema.String },
  NudgedSetup: { slot: Schema.String, by: Schema.Number },
  SubmittedSetup: { requestId: Schema.String, timeZone: Schema.String },
  Reconciled: { requestId: Schema.String },
  Answered: answer.fields,
  DismissedError: {},
  Requested: { action: Action },
});

/** The countdown a control was drawn for, as its extension or stop names it. */
const aimed = (timer: LinkedTimer) => ({ timerId: timer.id, timerVersion: timer.version });

/** A day's serving times and step starts: what a serving-time edit is decided against. */
const scheduleOf = (day: CookingDay) =>
  JSON.stringify([day.groups, stepsOf(day).map((step) => [step.id, step.startAt])]);

const unconfirmed =
  "The agenda couldn’t be reached, so this may or may not have been saved. Try again; it won’t be applied twice.";

const response = <R>(
  operationId: string,
  call: Effect.Effect<{ readonly day: CookingDay | null }, ApiError | ApiUnavailable, R>,
) =>
  call.pipe(
    Effect.match({
      onSuccess: ({ day }) => Message.Answered({ operationId, outcome: "accepted", day, error: "" }),
      onFailure: (failure) =>
        Message.Answered({
          operationId,
          day: null,
          error: failureText(failure, unconfirmed),
          outcome: writeUnconfirmed(failure) ? "unknown" : "rejected",
        }),
    }),
  );

/** Saves a whole agenda: the first setup, or a reconciliation with the meal plan. */
export class ApplyDay extends Command.Service<ApplyDay>()("Cooking/ApplyDay", {
  args: apply,
  success: Message,
  invalidates: () => [GetCookingDay],
}) {
  /** Send the original setup or reconciliation against the reviewed revision. */
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { cooking } = yield* HouseholdClient;

      return ({ operationId, proposal: { date, ...proposal }, identity: requestId }) =>
        response(
          operationId,
          explained(cooking.applyCookingDay({ params: { date }, payload: { ...proposal, requestId } })),
        );
    }),
  );
}

/** Moves a serving time on the saved agenda. */
export class AdjustDay extends Command.Service<AdjustDay>()("Cooking/AdjustDay", {
  args: adjustDay,
  success: Message,
  invalidates: () => [GetCookingDay],
}) {
  /** Send the serving time the cook chose, including its original retry identity. */
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { cooking } = yield* HouseholdClient;

      return ({ operationId, proposal: { date, ...proposal }, identity: requestId }) =>
        response(
          operationId,
          explained(cooking.adjustCookingDay({ params: { date }, payload: { ...proposal, requestId } })),
        );
    }),
  );
}

// Closing a step puts focus back on its row without moving the page. A saved change may have moved the row, so
// that one also comes into view.
const Refocus = Command.make(
  "Agenda/Refocus",
  { args: { taskId: Schema.String, reveal: Schema.Boolean } },
  ({ taskId, reveal }) =>
    Effect.sync(() => {
      requestAnimationFrame(() => {
        for (const row of document.querySelectorAll<HTMLButtonElement>(".agenda-task")) {
          if (row.dataset.task !== taskId) continue;
          row.focus({ preventScroll: true });
          const box = row.getBoundingClientRect();

          if (reveal && (box.top < 190 || box.bottom > innerHeight - 90))
            row.scrollIntoView({ block: "center" });

          return;
        }
      });
    }),
);

// Opens at the top, then brings the next unfinished step into view once the day has loaded or the tab changes.
const Arrive = Mount.makeStream(
  "Agenda/Arrive",
  { args: { key: Schema.String } },
  (root: HTMLDivElement, _initial, changes) => {
    let first = true;

    return changes.pipe(
      Stream.tap(() =>
        Effect.sync(() => {
          if (first) window.scrollTo({ top: 0 });
          first = false;
          requestAnimationFrame(() => {
            const row = root.querySelector(".agenda-row.now");

            if (!row) return;
            const box = row.getBoundingClientRect();

            if (box.top < 130 || box.bottom > innerHeight - 90) row.scrollIntoView({ block: "center" });
          });
        }),
      ),
      Stream.drain,
    );
  },
);

const countdown = (endsAt: number, now: number) => {
  const seconds = Math.ceil((endsAt - now) / 1000);

  return seconds > 0 ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` : "Check now";
};

const sameDraft = Schema.toEquivalence(CookingDayDraftSchema);

const outdatedDish = (title: string) =>
  `“${title}” changed in the meal plan. Choose Update agenda first, then edit the steps.`;

const nudge = (minute: number, by: number) => Math.max(0, Math.min(1425, minute + by));

/** Whether setup can list a meal: a note-only meal, or one whose recipe is at hand. */
const listable = (meal: typeof MealSchema.Type) => meal.recipeId === null || Boolean(meal.recipe);

// After a failed refetch the acknowledged day is still authoritative until the poll catches up.
const savedDay = (
  result: AsyncResult.AsyncResult<{ readonly day: CookingDay | null }, unknown>,
  pending: typeof Model.Type.pending,
) => {
  const read = AsyncResult.getOrElse(result, () => undefined)?.day;
  const saved = pending?.receipt?.day;

  return saved && (!read || saved.sequence > read.sequence) ? saved : read;
};

/** One editor per date, independent of the root's background task writes. */
export const Agenda = Html.component({
  name: "CookingAgenda",
  props: Schema.Struct({ date: DateSchema, meals: Schema.Array(MealSchema) }),
  model: Model,
  message: Message,
  events: Action,
  restore: false,
  // Timers is read only to be sent the tap that enables its chime.
  reads: { cooking: Cooking, timers: Timers },
  queries: {
    day: {
      query: GetCookingDay,
      args: ({ props }) => ({ date: props.date }),
      // Another date's agenda never shows under this date's heading.
      dropPrevious: true,
      restore: false,
      onChange: (result) =>
        AsyncResult.isSuccess(result) && !result.waiting
          ? Message.DayLoaded({ snapshot: snapshotOf(result.value.day) })
          : undefined,
    },
  },
})
  .make({
    init: () => ({
      tab: "all",
      prepOpen: null,
      earlier: false,
      editing: false,
      edit: null,
      dialog: null,
      excluded: [],
      serveAt: {},
      editor: 0,
      pending: null,
      error: "",
    }),
    update: ($, message) => {
      const { date, meals } = $.props;
      const model = $.model;
      const day = savedDay($.queries.day, model.pending);
      const planned = meals.filter((meal) => meal.date === date);

      const { edit } = model;

      // An edit is made against the newest agenda read here, so another cook's checks never refuse it. `focus`
      // names the row to return to, and `dropped` shows a drag's result while it saves.
      const save = (change: FitResult, requestId: string, focus: string | null, dropped = false) => {
        if (!day || savingForm(model.pending)) return model;
        const outdated = day.dishes.find((dish) => dish.status !== "current");

        if (outdated) return $.evolve({ error: outdatedDish(outdated.title) });

        if (!change.ok) return $.evolve({ error: change.problems.join(" ") });

        const job = submit(
          model.pending,
          model.editor,
          { date, expectedRevision: day.revision, draft: change.draft },
          requestId,
        );

        if (!job) return model;

        return $.evolve({ pending: { job }, error: "", edit: { focus, dropped } }).run(
          ApplyDay.make(job).pipe(Command.afterRefetch("5 seconds")),
        );
      };

      const settled = (pending: typeof model.pending) => {
        const next = $.evolve({
          pending,
          // A drag saves while the cook may already have opened the next step.
          dialog: edit?.dropped ? model.dialog : null,
          error: "",
          edit: null,
        });

        return edit?.focus
          ? next.run(Refocus.make({ taskId: edit.focus, reveal: true }).pipe(Command.asNoop))
          : next;
      };

      // The answer to an edit was lost, but a read shows it was saved. A sheet opened since is left alone.
      const landed = () => {
        const job = model.pending?.job;

        return (
          !!day &&
          !!edit &&
          !!job &&
          "draft" in job.proposal &&
          (edit.dropped || owns(job, model.editor)) &&
          sameDraft(draftOf(day), job.proposal.draft)
        );
      };

      switch (message._tag) {
        case "DayLoaded": {
          const slot = model.pending;
          const saved = slot?.receipt?.day;

          const pending =
            slot && saved
              ? (reconcile([slot], () => message.snapshot.sequence >= saved.sequence).pending[0] ?? null)
              : slot;

          return (
            slot?.receipt?.outcome === "unknown" && landed() ? settled(null) : $.evolve({ pending })
          ).send(Cooking, dispatchCooking(CookAction.Synced({ date, snapshot: message.snapshot })));
        }

        case "ToggledEditing": {
          const outdated = !model.editing && day?.dishes.find((dish) => dish.status !== "current");

          return outdated
            ? $.evolve({ error: outdatedDish(outdated.title) })
            : $.evolve({ editing: !model.editing, earlier: false, error: "" });
        }

        case "OpenedTask":
          return $.evolve({
            editor: model.editor + 1,
            dialog: { kind: "task", taskId: message.taskId, prep: message.prep },
            error: "",
          });
        case "OpenedServing":
          return $.evolve({
            editor: model.editor + 1,
            dialog: { kind: "serving", groupId: message.groupId },
            error: "",
          });
        case "Edited": {
          const { edit, requestId, now } = message;

          if (!day) return model;

          if (edit._tag === "RemovedTask") return save(removeTask(day, edit.taskId), requestId, null);

          // The cook edited what the sheet opened on; someone else's change to it is not theirs to undo.
          const current =
            edit._tag === "PutTask"
              ? draftOf(day).tasks.find((task) => task.id === edit.task.id)
              : day.groups.find((group) => group.id === edit.groupId);

          if (edit.opened !== null && JSON.stringify(current) !== edit.opened)
            return $.evolve({
              error: current
                ? "Someone changed this while it was open, so nothing was saved. Close it and open it again to see the change."
                : "Someone removed this while it was open, so nothing was saved.",
            });

          if (edit._tag === "PutServing") return save(putServing(day, edit, now), requestId, null);
          const put = putTask(day, edit.task);

          return save(put, requestId, put.id);
        }

        case "MovedStep":
          return day
            ? save(
                moveStep(day, { ...message, groupId: message.groupId ?? undefined }),
                message.requestId,
                null,
                true,
              )
            : model;
        case "SelectedTab":
          return $.evolve({ tab: message.tab, earlier: false });
        case "ToggledPrep":
          return $.evolve({ prepOpen: message.open });
        case "ToggledEarlier":
          return $.evolve({ earlier: !model.earlier });
        case "OpenedStep":
          return $.evolve({ editor: model.editor + 1, dialog: { kind: "step", taskId: message.taskId } });
        case "OpenedServe":
          return $.evolve({
            editor: model.editor + 1,
            dialog: {
              kind: "serve",
              groupId: message.groupId,
              serveAt: message.serveAt,
              schedule: message.schedule,
            },
            error: "",
          });
        case "NudgedServe":
          return model.dialog?.kind === "serve"
            ? $.evolve({
                editor: model.editor + 1,
                dialog: { ...model.dialog, serveAt: nudge(model.dialog.serveAt, message.by) },
                error: "",
              })
            : model;
        case "ClosedDialog": {
          const closed = $.evolve({ editor: model.editor + 1, dialog: null, error: "" });

          return (model.dialog?.kind === "step" || model.dialog?.kind === "task") && model.dialog.taskId
            ? closed.run(Refocus.make({ taskId: model.dialog.taskId, reveal: false }).pipe(Command.asNoop))
            : closed;
        }

        case "Checked":
        case "PressedTimer": {
          const task = day?.tasks.find((item) => item.id === message.taskId);

          if (!task || task.mealId !== message.mealId) return model;

          const acted = $.evolve(message.close ? { dialog: null } : {}).send(
            Cooking,
            dispatchCooking(
              CookAction.Acted({
                date,
                taskId: task.id,
                mealId: task.mealId,
                name: task.title,
                requestId: message.requestId,
                now: message.now,
                action:
                  message._tag === "PressedTimer"
                    ? message.action
                    : { type: message.done ? "complete" : "uncheck" },
              }),
            ),
          );

          // The tap that starts a countdown is also what lets this device chime when it ends.
          const sounded =
            message._tag === "PressedTimer" && message.action.type !== "stopTimer"
              ? acted.send(Timers, dispatchTimer(TimerAction.Unlocked()))
              : acted;

          return message.close
            ? sounded.run(Refocus.make({ taskId: task.id, reveal: false }).pipe(Command.asNoop))
            : sounded;
        }

        case "SubmittedServe": {
          const dialog = model.dialog;

          if (!day || dialog?.kind !== "serve" || savingForm(model.pending)) return model;

          // The cook chose this time against the schedule the dialog opened on. Someone's check or timer since
          // leaves that choice sound; moved times do not, and the server refuses anything not yet read here.
          if (scheduleOf(day) !== dialog.schedule)
            return $.evolve({
              error:
                "This agenda’s times changed while this was open, so nothing was changed. Close this and open it again to see the current times.",
            });

          const adjustments = [{ kind: "serve" as const, groupId: dialog.groupId, serveAt: dialog.serveAt }];

          const job = submit(
            model.pending,
            model.editor,
            { date, expectedRevision: day.revision, adjustments },
            message.requestId,
          );

          if (!job) return model;

          return $.evolve({ pending: { job }, error: "", edit: null }).run(
            AdjustDay.make(job).pipe(Command.afterRefetch("5 seconds")),
          );
        }

        case "ToggledDish":
          return $.evolve({
            editor: model.editor + 1,
            excluded: model.excluded.includes(message.mealId)
              ? model.excluded.filter((id) => id !== message.mealId)
              : [...model.excluded, message.mealId],
          });
        case "NudgedSetup": {
          const slot = slots.find((item) => item === message.slot);

          return slot
            ? $.evolve({
                editor: model.editor + 1,
                serveAt: {
                  ...model.serveAt,
                  [slot]: nudge(model.serveAt[slot] ?? slotTargets[slot], message.by),
                },
              })
            : model;
        }

        case "SubmittedSetup":
        case "Reconciled": {
          if (day === undefined || (message._tag === "SubmittedSetup" && day)) return model;

          const draft =
            message._tag === "Reconciled"
              ? day && reconcileDraft(day, planned)
              : basicDraft(
                  message.timeZone,
                  // Only meals the setup screen lists: one it cannot show cannot be left out there either.
                  planned.filter((meal) => listable(meal) && !model.excluded.includes(meal.id)),
                  model.serveAt,
                );

          if (!draft) return model;

          if ("error" in draft) return $.evolve({ error: draft.error });
          const expectedRevision = day?.revision ?? null;

          const job = submit(
            model.pending,
            model.editor,
            { date, expectedRevision, draft },
            message.requestId,
          );

          if (!job) return model;

          return $.evolve({ pending: { job }, error: "", edit: null }).run(
            ApplyDay.make(job).pipe(Command.afterRefetch("5 seconds")),
          );
        }

        case "Answered": {
          const result = finish(
            model.pending,
            message,
            model.editor,
            !message.day || (!!day && day.sequence >= message.day.sequence),
          );

          if (!result) return model;

          // A dropped step has no sheet of its own, so its answer counts whichever sheet is open by then.
          if (!result.owns && !edit?.dropped) return $.evolve({ pending: result.pending });

          if (message.outcome === "accepted") return settled(result.pending);

          if (message.outcome === "unknown" && landed()) return settled(null);

          return $.evolve({
            pending: result.pending,
            error: message.error,
            edit: message.outcome === "unknown" && !edit?.dropped ? edit : null,
          });
        }

        case "DismissedError":
          return $.evolve({ error: "" }).send(Cooking, dispatchCooking(CookAction.DismissedError({ date })));
        case "Requested":
          return $.emit(message.action);
      }
    },
    view: (h, model) => {
      const { date, meals } = h.props;
      const { editing } = model;

      const cooking = h.reads.cooking;
      const result = h.queries.day;
      const saved = savedDay(result, model.pending);
      const saving = savingForm(model.pending);

      const planned = meals
        .filter((meal) => meal.date === date && listable(meal))
        .toSorted((a, b) => slots.indexOf(a.slot) - slots.indexOf(b.slot));

      const adjust = (value: number, on: (by: number) => typeof Message.Type, label: string) =>
        h.div
          .class("agenda-adjust")
          .attrs({ role: "group", "aria-label": label })
          .children(
            h.button.attr("aria-label", "15 minutes earlier").on("click", on(-15)).children("−"),
            h.b.attr("aria-live", "polite").children(clock(value)),
            h.button.attr("aria-label", "15 minutes later").on("click", on(15)).children("+"),
          );

      const alert = (text: string) =>
        h.div
          .class("error agenda-error")
          .attr("role", "alert")
          .children(text, " ", h.button.on("click", Message.DismissedError()).children("Dismiss"));

      const bar = (progress?: { done: number; total: number }) =>
        h.div.class("agenda-bar").children(
          h.button
            .class("text-button agenda-back")
            .on("click", Message.Requested({ action: Action.Closed() }))
            .children(icon(h, "ChevronLeft", 17), " Meal plan"),
          h.div
            .class("agenda-heading")
            .children(
              h.div
                .class("agenda-label")
                .children(
                  readableDate(date, { weekday: "long", month: "short", day: "numeric", year: "numeric" }),
                ),
              h.h2(editing ? "Edit agenda" : "Cooking agenda"),
            ),
          !editing &&
            progress &&
            h.div
              .class("agenda-progress")
              .children(
                `${progress.done} of ${progress.total} done`,
                h.div
                  .class("agenda-track")
                  .children(
                    h.i.style({ width: `${progress.total ? (100 * progress.done) / progress.total : 0}%` }),
                  ),
              ),
          progress &&
            h.button
              .class(`agenda-mode ${editing ? "primary" : "secondary"}`)
              .on("click", Message.ToggledEditing())
              .children(editing ? "Done" : [icon(h, "Pencil", 16), "Edit"]),
        );

      if (saved === undefined)
        return h.div
          .class("agenda")
          .onMount(Arrive({ key: `${date}|loading` }))
          .children(
            bar(),
            h.div
              .class("empty-state")
              .children(
                icon(h, "CookingPot", 40),
                h.h2(AsyncResult.isFailure(result) ? "The agenda couldn’t be loaded" : "Opening the agenda…"),
                h.p(
                  AsyncResult.isFailure(result)
                    ? "Hearth keeps trying while this page is open. Check the connection if it stays this way."
                    : "Checks and timers for this day will be right here.",
                ),
              ),
          );

      if (saved === null) {
        const chosen = planned.filter((meal) => !model.excluded.includes(meal.id));

        return h.div
          .class("agenda")
          .onMount(Arrive({ key: `${date}|setup` }))
          .children(
            bar(),
            model.error && alert(model.error),
            planned.length === 0
              ? h.div.class("empty-state").children(
                  icon(h, "CookingPot", 40),
                  h.h2("Nothing is planned for this day"),
                  h.p("Add a meal, then come back to cook from its steps."),
                  h.button
                    .class("primary")
                    .on("click", Message.Requested({ action: Action.StartedMeal({ date }) }))
                    .children(icon(h, "Plus", 17), " Add a meal"),
                )
              : h.section.class("agenda-sheet agenda-setup").children(
                  h.div
                    .class("agenda-summary")
                    .children(h.b("Set up this day"), h.small("Choose the dishes and when to serve them")),
                  slots
                    .filter((slot) => planned.some((meal) => meal.slot === slot))
                    .map((slot) =>
                      h.div
                        .key(slot)
                        .class("agenda-setup-group")
                        .children(
                          h.div.class("agenda-setup-target").children(
                            h.b(`Serve ${slot.toLowerCase()} at`),
                            adjust(
                              model.serveAt[slot] ?? slotTargets[slot],
                              (by) => Message.NudgedSetup({ slot, by }),
                              `${slot} serving time`,
                            ),
                          ),
                          planned
                            .filter((meal) => meal.slot === slot)
                            .map((meal) =>
                              h.label
                                .key(meal.id)
                                .class("agenda-dish")
                                .children(
                                  h.input
                                    .attr("type", "checkbox")
                                    .checked(!model.excluded.includes(meal.id))
                                    .on("change", Message.ToggledDish({ mealId: meal.id })),
                                  h.span(dishTitle(meal)),
                                  !meal.recipe && h.small("Note only · no steps"),
                                ),
                            ),
                        ),
                    ),
                  h.p
                    .class("agenda-muted")
                    .children(
                      "Hearth lists each recipe’s own steps as a checklist. A step stays untimed until its duration is known.",
                    ),
                  h.div.class("agenda-pair").children(
                    h.button
                      .class("primary")
                      .disabled(saving || chosen.length === 0)
                      .on("click", () =>
                        Message.SubmittedSetup({
                          requestId: crypto.randomUUID(),
                          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                        }),
                      )
                      .children(saving ? "Saving…" : "Start cooking agenda"),
                  ),
                ),
          );
      }

      const sent = model.pending?.job.proposal;
      const shown = model.edit?.dropped && sent && "draft" in sent ? previewDay(saved, sent.draft) : saved;
      const { day, timers, error: workError } = agendaWork(cooking, shown);
      const timerOf = new Map(timers.map((timer) => [timer.taskId, timer]));
      const dishOf = new Map(day.dishes.map((dish, index) => [dish.mealId, { ...dish, index }]));

      const dot = (mealId: string) =>
        h.span
          .class("agenda-dot")
          .style({ background: dishColors[(dishOf.get(mealId)?.index ?? 0) % dishColors.length] });

      const tab =
        day.groups.length === 1
          ? day.groups[0].id
          : day.groups.some((g) => g.id === model.tab)
            ? model.tab
            : "all";

      const selected = day.groups.find((group) => group.id === tab);
      const agenda = resolveDay(day);

      if (!agenda.ok)
        return h.div
          .class("agenda")
          .children(bar(), h.p.class("error").attr("role", "alert").children(agenda.problems.join(" ")));

      // One shared order for steps and serving lines, so UP NEXT is never a step that waits on a later row.
      const items = agendaLines(agenda, selected?.id);
      const list = items.flatMap((item) => ("step" in item ? [item.step] : []));
      const next = list.find((step) => !step.done);
      const prep = prepOf(day);
      const prepDone = prep.filter((task) => task.done).length;

      const prepOpen =
        model.prepOpen ?? (prepDone < prep.length && !agenda.steps.some(({ step }) => step.done));

      const act = (task: CookingTask | LinkedTimer, close: boolean) => ({
        taskId: "taskId" in task ? task.taskId : task.id,
        mealId: task.mealId,
        close,
        requestId: crypto.randomUUID(),
        now: Date.now(),
      });

      const timerControls = (task: StepTask, close: boolean) => {
        const timer = timerOf.get(task.id);

        if (timer)
          return h.span
            .class(`agenda-countdown${timer.endsAt <= cooking.now ? " due" : ""}`)
            .children(icon(h, "Timer", 15), " ", countdown(timer.endsAt, cooking.now));

        const minutes = task.timerMinutes;

        return (
          minutes !== null &&
          h.button
            .class("agenda-timer")
            .on("click", () =>
              Message.PressedTimer({ ...act(task, close), action: { type: "startTimer", minutes } }),
            )
            .children(icon(h, "Timer", 16), ` Start ${minutes} min`)
        );
      };

      const row = (
        task: CookingTask,
        when: View.Input<typeof Message.Type, never>,
        options: { now?: boolean; forward?: boolean } = {},
      ) =>
        h.div
          .key(`${options.forward ? "forward" : "task"}:${task.id}`)
          .class(
            `agenda-row${options.now ? " now" : ""}${task.done ? " done" : ""}${options.forward ? " forward" : ""}`,
          )
          .children(
            when,
            h.button
              .class("agenda-check")
              .attrs({
                "aria-label": `${task.done ? "Undo" : "Complete"} ${task.title}`,
                "aria-pressed": `${task.done}`,
              })
              .on("click", () => Message.Checked({ ...act(task, false), done: !task.done }))
              .children(h.i(task.done && icon(h, "Check", 18))),
            h.button
              .class("agenda-task")
              .attr("data-task", task.id)
              .on("click", Message.OpenedStep({ taskId: task.id }))
              .children(
                h.span(h.b(task.title), h.small(dot(task.mealId), dishOf.get(task.mealId)?.title ?? "")),
                icon(h, "ChevronRight", 18),
              ),
            task.kind === "step" && !options.forward && timerControls(task, false),
          );

      const stepRow = (step: StepTask) => [
        // Prep this step needs and nobody has done yet comes forward as the same task, never a copy.
        ...(step === next
          ? blockersOf(agenda, step)
              .filter((task) => task.kind === "prep")
              .map((task) => row(task, h.div.class("agenda-time").children("Prep first"), { forward: true }))
          : []),
        row(
          step,
          h.div
            .class("agenda-time")
            .children(
              step.startAt === null ? "Untimed" : clock(step.startAt),
              step === next && h.small("Up next"),
            ),
          { now: step === next },
        ),
      ];

      const serveRow = (group: CookingGroup) => {
        const later = selected && day.groups[day.groups.indexOf(group) + 1];

        return h.div
          .key(`serve:${group.id}`)
          .class("agenda-serve")
          .children(
            h.b(`${clock(group.serveAt)} · Serve ${group.label.toLowerCase()}`),
            later &&
              h.button
                .class("text-button")
                .on("click", Message.SelectedTab({ tab: later.id }))
                .children(`Next: ${later.label} `, icon(h, "ChevronRight", 16)),
          );
      };

      // Editing keeps the list's shape and swaps what a row is for: the text opens the step's fields, the grip moves it.
      const openTask = (taskId: string | null, prep: boolean) => Message.OpenedTask({ taskId, prep });

      const facts = (task: CookingTask) =>
        (task.kind === "step"
          ? [
              task.minutes !== null && `${task.minutes} min`,
              task.timerMinutes !== null && `${task.timerMinutes} min timer`,
              task.ovenF !== null && `${task.ovenF}°F`,
              task.done && "Done",
            ]
          : [task.done && "Done"]
        ).filter(Boolean);

      const editRow = (task: CookingTask, when: View.Input<typeof Message.Type, never>) =>
        h.div
          .key(`edit:${task.id}`)
          .class(`agenda-row editing${task.done ? " done" : ""}`)
          .attr("data-reorder-row", task.kind === "step" ? "true" : undefined)
          .children(
            when,
            h.button
              .class("agenda-task")
              .attrs({ "data-task": task.id, "aria-label": `Edit ${task.title}` })
              .on("click", openTask(task.id, task.kind === "prep"))
              .children(
                h.span(
                  h.b(task.title),
                  h.small(
                    dot(task.mealId),
                    [dishOf.get(task.mealId)?.title ?? "", ...facts(task)].join(" · "),
                  ),
                ),
                task.kind === "prep" && icon(h, "ChevronRight", 18),
              ),
            task.kind === "step" &&
              h.button
                .class("route-drag agenda-grip")
                .attrs({ "aria-label": `Drag ${task.title}`, tabindex: "-1" })
                .disabled(saving || task.done)
                .children(icon(h, "GripVertical", 20)),
          );

      const editServing = (group: CookingGroup) =>
        h.div
          .key(`edit-serve:${group.id}`)
          .class("agenda-serve editing")
          .attr("data-reorder-row", "true")
          .children(
            h.button
              .attr("aria-label", `Edit ${group.label} serving time`)
              .on("click", Message.OpenedServing({ groupId: group.id }))
              .children(
                h.b(`${clock(group.serveAt)} · Serve ${group.label.toLowerCase()}`),
                icon(h, "ChevronRight", 18),
              ),
          );

      const addRow = (label: string, prep: boolean) =>
        h.button
          .key(`add:${label}`)
          .class("agenda-add")
          .on("click", openTask(null, prep))
          .children(icon(h, "Plus", 18), label);

      const editLines = (lines: readonly AgendaLine[]) =>
        ReorderList(h)
          .key(`edit:${tab}`)
          .attr("data-reorder-group", "true")
          .style({ display: "block" })
          .on("reordered", (move) =>
            Message.MovedStep({ ...move, groupId: selected?.id ?? null, requestId: crypto.randomUUID() }),
          )
          .onMount(
            Reorder({
              keys: lines.map(lineKey),
              order: JSON.stringify(lines.map(lineKey)),
              mode: tab,
              direct: true,
            }),
          )
          .children(
            lines.map((line) =>
              "step" in line
                ? editRow(
                    line.step,
                    h.div
                      .class("agenda-time")
                      .children(line.step.startAt === null ? "Untimed" : clock(line.step.startAt)),
                  )
                : editServing(line.group),
            ),
          );

      const nextAt = items.findIndex((item) => "step" in item && item.step === next);

      const hidden = model.earlier
        ? 0
        : nextAt < 0
          ? items.findLastIndex((item) => "step" in item) + 1
          : nextAt;

      const hiddenSteps = items.slice(0, hidden).filter((item) => "step" in item).length;
      const flagged = day.dishes.filter((dish) => dish.status !== "current");
      const unplanned = planned.filter((meal) => day.unplannedMealIds.includes(meal.id));
      const dialog = model.dialog;

      const opened =
        dialog?.kind === "step" ? day.tasks.find((task) => task.id === dialog.taskId) : undefined;

      const openedTimer = opened && timerOf.get(opened.id);
      const blockers = opened?.kind === "step" ? blockersOf(agenda, opened) : [];

      const edited = (event: typeof TaskEvents.Type | typeof ServingEvents.Type) =>
        event._tag === "Closed"
          ? Message.ClosedDialog()
          : Message.Edited({ edit: event, requestId: crypto.randomUUID(), now: Date.now() });

      const editable = (task: CookingTask) =>
        saved.tasks.some((item) => item.id === task.id) && flagged.length === 0;

      const serving = dialog?.kind === "serve" ? day.groups.find((g) => g.id === dialog.groupId) : undefined;
      const error = model.error || workError;

      return h.div
        .class("agenda")
        .onMount(Arrive({ key: `${date}|${tab}` }))
        .children(
          bar(progressOf(day)),
          timers.length > 0 &&
            h.div
              .class("agenda-tray")
              .attrs({ role: "group", "aria-label": "Running timers" })
              .children(
                timers.map((timer: LinkedTimer) => {
                  const due = timer.endsAt <= cooking.now;

                  return h.span
                    .key(timer.id)
                    .class(due ? "due" : "")
                    .children(
                      h.button
                        .class("agenda-tray-name")
                        .on("click", Message.OpenedStep({ taskId: timer.taskId }))
                        .children(h.span(timer.name), " · ", h.b(countdown(timer.endsAt, cooking.now))),
                      h.button
                        .attr("aria-label", `Add 1 minute to ${timer.name}`)
                        .on("click", () =>
                          Message.PressedTimer({
                            ...act(timer, false),
                            action: { type: "extendTimer", minutes: 1, ...aimed(timer) },
                          }),
                        )
                        .children("+1m"),
                      h.button
                        .attr("aria-label", `${due ? "Dismiss" : "Cancel"} ${timer.name} timer`)
                        .on("click", () =>
                          Message.PressedTimer({
                            ...act(timer, false),
                            action: { type: "stopTimer", ...aimed(timer) },
                          }),
                        )
                        .children(icon(h, "X", 18)),
                    );
                }),
              ),
          error && !serving && dialog?.kind !== "task" && dialog?.kind !== "serving" && alert(error),
          (flagged.length > 0 || unplanned.length > 0) &&
            h.div
              .class("agenda-notice")
              .attr("role", "status")
              .children(
                h.ul(
                  flagged.map((dish) =>
                    h.li
                      .key(dish.mealId)
                      .children(
                        dish.status === "changed"
                          ? `“${dish.title}” was edited in the meal plan after this agenda was made. Its steps here stay as they are.`
                          : `“${dish.title}” is no longer planned for this day. Updating removes its steps.`,
                      ),
                  ),
                  unplanned.map((meal) =>
                    h.li
                      .key(meal.id)
                      .children(
                        `“${dishTitle(meal)}” is planned for this day but isn’t on the agenda. Updating adds a checklist from its recipe.`,
                      ),
                  ),
                ),
                planned.length > 0
                  ? h.button
                      .class("secondary small-button")
                      .disabled(saving)
                      .on("click", () => Message.Reconciled({ requestId: crypto.randomUUID() }))
                      .children(saving ? "Updating…" : "Update agenda")
                  : h.p("Nothing on this agenda is planned for this day any more."),
              ),
          h.nav
            .class("agenda-tabs")
            .attr("aria-label", "Meals")
            .children(
              day.groups.length > 1 &&
                h.button
                  .class(tab === "all" ? "selected" : "")
                  .attr("aria-pressed", `${tab === "all"}`)
                  .on("click", Message.SelectedTab({ tab: "all" }))
                  .children("All day"),
              day.groups.map((group) =>
                h.button
                  .key(group.id)
                  .class(group.id === tab ? "selected" : "")
                  .attr("aria-pressed", `${group.id === tab}`)
                  .on("click", Message.SelectedTab({ tab: group.id }))
                  .children(`${group.label} · ${clock(group.serveAt)}`),
              ),
              h.span.class("agenda-grow"),
              selected &&
                !editing &&
                h.button
                  .class("text-button")
                  .on(
                    "click",
                    Message.OpenedServe({
                      groupId: selected.id,
                      serveAt: selected.serveAt,
                      schedule: scheduleOf(saved),
                    }),
                  )
                  .children("Edit serve time"),
            ),
          editing &&
            h.section
              .key("edit-prep")
              .class("agenda-sheet agenda-prep")
              .children(
                h.div
                  .class("agenda-summary")
                  .children(h.b("Prep ahead"), h.small("Whole day · No fixed time")),
                prep.map((task) =>
                  editRow(task, h.div.class("agenda-window").children(prepWindow(task.daysAhead))),
                ),
                addRow("Add prep", true),
              ),
          !editing &&
            prep.length > 0 &&
            h.section.class("agenda-sheet agenda-prep").children(
              h.div.class("agenda-summary").children(
                h.button
                  .attr("aria-expanded", `${prepOpen}`)
                  .on("click", Message.ToggledPrep({ open: !prepOpen }))
                  .children(
                    icon(h, prepOpen ? "ChevronDown" : "ChevronRight", 17),
                    ` Prep ahead · ${prepDone}/${prep.length} done`,
                  ),
                h.small("Whole day · No fixed time"),
              ),
              prepOpen && [
                ...prep.map((task) =>
                  row(
                    task,
                    h.div.class("agenda-window").children(
                      prepWindow(task.daysAhead),
                      h.small(
                        readableDate(prepDate(date, task.daysAhead), {
                          weekday: "short",
                          month: "short",
                          day: "numeric",
                        }),
                      ),
                    ),
                  ),
                ),
                h.p
                  .key("prep-note")
                  .class("agenda-muted")
                  .children(
                    "These are the earliest days to start. Anything unfinished stays here until you need it.",
                  ),
              ],
            ),
          editing &&
            h.section
              .key("edit-steps")
              .class("agenda-sheet")
              .attr("aria-busy", `${saving}`)
              .children(
                h.div
                  .class("agenda-summary")
                  .children(h.b("Steps"), h.small("Tap to edit · Drag to reorder")),
                editLines(items),
                addRow("Add a step", false),
              ),
          !editing &&
            h.section.class("agenda-sheet").children(
              h.div.class("agenda-summary").children(
                list.length === 0
                  ? h.b("No steps yet")
                  : h.button
                      .attr("aria-expanded", `${hidden === 0}`)
                      .disabled(hidden === 0 && !model.earlier)
                      .on("click", Message.ToggledEarlier())
                      .children(
                        hiddenSteps
                          ? [
                              icon(h, "ChevronDown", 17),
                              ` Show ${hiddenSteps} earlier step${hiddenSteps === 1 ? "" : "s"}`,
                            ]
                          : model.earlier
                            ? [icon(h, "ChevronRight", 17), " Hide earlier steps"]
                            : `${list.length} step${list.length === 1 ? "" : "s"}`,
                      ),
                h.small(selected ? `${selected.label} for ${clock(selected.serveAt)}` : "All day, in order"),
              ),
              items
                .slice(hidden)
                .flatMap((item) => ("step" in item ? stepRow(item.step) : [serveRow(item.group)])),
            ),
          opened &&
            Dialog(h, {
              title: opened.title,
              close: Message.ClosedDialog(),
              shareable: false,
              children: h.div.class("agenda-step").children(
                h.div.class("agenda-step-bar").children(
                  h.button
                    .class("secondary small-button")
                    .on("click", Message.ClosedDialog())
                    .children(icon(h, "ChevronLeft", 16), " Back to agenda"),
                  editable(opened) &&
                    h.button
                      .class("text-button")
                      .on("click", openTask(opened.id, opened.kind === "prep"))
                      .children(icon(h, "Pencil", 15), "Edit"),
                ),
                h.p
                  .class("agenda-step-dish")
                  .children(
                    dot(opened.mealId),
                    dishOf.get(opened.mealId)?.title ?? "",
                    opened.steps.length > 0 && ` · Step ${opened.steps.join(", ")}`,
                  ),
                h.p
                  .class("agenda-muted")
                  .children(
                    opened.kind === "prep"
                      ? `${prepWindow(opened.daysAhead)} · Finish before you need it. No fixed time.`
                      : [
                          opened.startAt === null ? "No set time" : `Starts ${clock(opened.startAt)}`,
                          opened.minutes ? ` · about ${opened.minutes} min` : "",
                        ],
                  ),
                opened.detail && h.p.class("agenda-step-detail").children(opened.detail),
                opened.quantities.length > 0 &&
                  h.ul
                    .class("agenda-quantities")
                    .children(opened.quantities.map((line, index) => h.li.key(String(index)).children(line))),
                blockers.length > 0 &&
                  h.p
                    .class("agenda-step-needs")
                    .children("Still to do first: ", blockers.map((task) => task.title).join(", ")),
                meals.find((meal) => meal.id === opened.mealId)?.note.trim() &&
                  h.p
                    .class("agenda-step-note")
                    .children("Note: ", meals.find((meal) => meal.id === opened.mealId)?.note ?? ""),
                h.div.class("agenda-pair").children(
                  h.button
                    .class("primary")
                    .on("click", () => Message.Checked({ ...act(opened, true), done: !opened.done }))
                    .children(opened.done ? "Undo check" : [icon(h, "Check", 17), " Mark done"]),
                  opened.kind === "step" && timerControls(opened, true),
                  opened.kind === "step" &&
                    openedTimer && [
                      h.button
                        .key("extend")
                        .class("secondary")
                        .on("click", () =>
                          Message.PressedTimer({
                            ...act(opened, false),
                            action: { type: "extendTimer", minutes: 1, ...aimed(openedTimer) },
                          }),
                        )
                        .children("+1 min"),
                      h.button
                        .key("stop")
                        .class("text-button")
                        .on("click", () =>
                          Message.PressedTimer({
                            ...act(opened, false),
                            action: { type: "stopTimer", ...aimed(openedTimer) },
                          }),
                        )
                        .children(openedTimer.endsAt <= cooking.now ? "Dismiss timer" : "Cancel timer"),
                    ],
                ),
              ),
            }),
          dialog?.kind === "task" &&
            TaskEditor(h, {
              key: `task:${dialog.taskId}`,
              props: {
                day: saved,
                taskId: dialog.taskId,
                prep: dialog.prep,
                groupId: selected?.id ?? null,
                busy: saving,
                error: model.error,
              },
              onEmit: edited,
            }),
          dialog?.kind === "serving" &&
            ServingEditor(h, {
              key: `serving:${dialog.groupId}`,
              props: {
                groups: saved.groups,
                dishes: saved.dishes,
                groupId: dialog.groupId,
                busy: saving,
                error: model.error,
              },
              onEmit: edited,
            }),
          serving &&
            dialog?.kind === "serve" &&
            Dialog(h, {
              title: `Serve ${serving.label.toLowerCase()} at`,
              close: Message.ClosedDialog(),
              shareable: false,
              children: h.div.class("agenda-serve-form").children(
                h.p
                  .class("agenda-label")
                  .children(readableDate(date, { weekday: "long", month: "short", day: "numeric" })),
                adjust(dialog.serveAt, (by) => Message.NudgedServe({ by }), "Serving time"),
                h.p
                  .class("agenda-muted")
                  .children(
                    "Moves this meal’s unfinished steps in 15-minute steps. Checked steps, running timers and other meals stay put.",
                  ),
                model.error && h.p.class("agenda-form-error").attr("role", "alert").children(model.error),
                h.div.class("agenda-pair").children(
                  h.button
                    .class("primary")
                    .disabled(saving || dialog.serveAt === serving.serveAt)
                    .on("click", () => Message.SubmittedServe({ requestId: crypto.randomUUID() }))
                    .children(saving ? "Updating…" : "Update agenda"),
                  h.button.class("text-button").on("click", Message.ClosedDialog()).children("Cancel"),
                ),
              ),
            }),
        );
    },
  })
  .pipe(
    Component.provide(
      // The day's query and the check and timer writes belong to the root, beside the cooking provider.
      Layer.mergeAll(ApplyDay.layer, AdjustDay.layer).pipe(Layer.provide(HouseholdClient.layer)),
    ),
  );

/** The cooking agenda for the date in the address; mount on the plan route when `view` is `cook`. */
export function AgendaPage(h: Builder, { route, data }: State) {
  const date = Schema.decodeUnknownOption(DateSchema)(route.date);

  return date._tag === "Some"
    ? Agenda(h, {
        key: date.value,
        props: { date: date.value, meals: data.meals },
        onEmit: (action) => action,
      })
    : undefined;
}
