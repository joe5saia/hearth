import { Effect, Option, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Subscription, UiHttpApi, UiSchema } from "effect/ui";
import { HtmlSubscription } from "effect/ui/html";
import { explained, HouseholdClient, writeUnconfirmed } from "../api";
import { CookingActionSchema, stepsOf, type CookingDay } from "../cooking-contract";
import { DateSchema } from "../domain";
import { HouseholdApi } from "../household-api";
import { Outcome, reconcile, review, settle, work } from "./Settlement";
import { Alarm } from "./timers/provider";

const storageKey = "hearth-cooking-day-v1";

// Another cook's checks and timers arrive by rereading the day while something shows it.
const poll = "5 seconds";

/** The shared agenda for one date; null before anyone has set it up. */
export class GetCookingDay extends UiHttpApi.QueryService<GetCookingDay>()("Cooking/GetDay", {
  api: HouseholdApi,
  client: HouseholdClient,
  group: "cooking",
  endpoint: "getCookingDay",
  args: { date: DateSchema },
  request: ({ date }) => ({ params: { date } }),
  staleTime: 0,
  refetchInterval: poll,
}) {}

const Target = Schema.Struct({ taskId: Schema.String, mealId: Schema.String });

/** A countdown linked to an agenda step, named after the step. */
const LinkedTimerSchema = Schema.Struct({
  id: Schema.String,
  date: DateSchema,
  ...Target.fields,
  name: Schema.String,
  /** Rises with each extension; an extension or stop names the version it was aimed at. */
  version: Schema.Int,
  startedAt: Schema.Number,
  endsAt: Schema.Number,
  status: Schema.Literals(["running", "ended"]),
});

/** A countdown linked to an agenda step, as the header and the agenda show it. */
export type LinkedTimer = typeof LinkedTimerSchema.Type;

/** A read or a save confirms checks and timers together, including undos and stops. */
export const WorkSnapshot = Schema.Struct({
  sequence: Schema.Int,
  checked: Schema.Array(Target),
  timers: Schema.Array(LinkedTimerSchema),
});

const TaskJob = Schema.Struct({
  operationId: Schema.String,
  owner: DateSchema,
  ...Target.fields,
  name: Schema.String,
  action: CookingActionSchema,
  at: Schema.Number,
});

const Pending = work(TaskJob, Schema.Struct({ operationId: Schema.String, outcome: Outcome }));

// An empty owner list still follows another cook's timer, silently.
const Followed = Schema.Struct({
  date: DateSchema,
  own: Schema.Array(Schema.String),
});

const Stored = Schema.Struct({ days: Schema.Array(Followed) });

const sameOwners = Schema.toEquivalence(Followed.fields.own);

const Day = Schema.Struct({
  ...Followed.fields,
  /** Null until the first successful read, distinct from a confirmed empty day. */
  confirmed: Schema.NullOr(WorkSnapshot),
  pending: Schema.Array(Pending),
  error: Schema.String,
});

type Day = typeof Day.Type;

const Model = Schema.Struct({
  days: Schema.Array(Day),
  now: Schema.Number,
});

/** What the agenda and the timer header ask of the shared cooking day. */
export const CookAction = UiSchema.TaggedEnum({
  /** The open agenda shares progress even before this device follows a timer on that date. */
  Synced: { date: DateSchema, snapshot: WorkSnapshot },
  Acted: {
    date: DateSchema,
    ...Target.fields,
    name: Schema.String,
    action: CookingActionSchema,
    requestId: Schema.String,
    now: Schema.Number,
  },
  DismissedError: { date: DateSchema },
});

const Message = UiSchema.TaggedEnum({
  Dispatched: { action: CookAction },
  Restored: Stored.fields,
  DaysChanged: { changes: Schema.Array(Schema.Struct({ date: DateSchema, snapshot: WorkSnapshot })) },
  Saved: { requestId: Schema.String, date: DateSchema, snapshot: WorkSnapshot },
  Refused: { requestId: Schema.String, date: DateSchema, error: Schema.String },
  Unanswered: { requestId: Schema.String, date: DateSchema },
  Ticked: { now: Schema.Number },
});

const Legacy = Schema.Struct({ date: Schema.NullOr(DateSchema), own: Followed.fields.own });

const decodeStored = Schema.decodeOption(Schema.fromJsonString(Schema.Union([Stored, Legacy])));

function readOwners(): (typeof Stored.Type)["days"] {
  const stored = Option.getOrUndefined(decodeStored(localStorage.getItem(storageKey) ?? ""));

  if (!stored) return [];

  if ("days" in stored) return stored.days;

  return stored.date === null ? [] : [{ date: stored.date, own: stored.own }];
}

/** Restores timer ownership without replacing a day already in use. */
export const Restore = Command.make("Cooking/Restore", {}, () =>
  Effect.sync(() => {
    try {
      return Message.Restored({ days: readOwners() });
    } catch {
      // Blocked storage only costs the chime after a reload; the agenda itself is saved on the server.
      return Message.Restored({ days: [] });
    }
  }),
);

/** Persists changed timer owners, preserving unrelated days. */
export const Remember = Command.make(
  "Cooking/Remember",
  { args: { ...Stored.fields, removed: Schema.Array(DateSchema) } },
  ({ days, removed }) =>
    Effect.sync(() => {
      try {
        // Another tab may have started a timer on a different date since this page loaded.
        const untouched = readOwners().filter(
          ({ date }) => !removed.includes(date) && !days.some((d) => d.date === date),
        );

        localStorage.setItem(storageKey, JSON.stringify({ days: [...untouched, ...days] }));
      } catch {
        // See Restore.
      }
    }),
);

/**
 * Records one check, undo or linked-timer action. Retries reuse the original request ID. After the
 * last lost answer, only reads continue: a missing response says nothing about whether the write landed.
 * Changes to one day are sent in the order they were tapped: a quick check, undo and check again would
 * otherwise race, and the server would keep whichever arrived last.
 */
export class UpdateTask extends Command.Service<UpdateTask>()("Cooking/UpdateTask", {
  args: TaskJob,
  success: Message,
  mode: "queue",
  group: ["owner"],
  invalidates: ({ owner }) => [GetCookingDay.entry({ date: owner })],
}) {
  /** Only transport retries of this exact proposal may reuse its durable ID. */
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { cooking } = yield* HouseholdClient;

      return ({ owner: date, taskId, mealId, operationId: requestId, action }) =>
        explained(
          cooking.updateCookingTask({ params: { date, taskId }, payload: { requestId, mealId, action } }),
        ).pipe(
          Effect.retry({ times: 2, while: (error) => error._tag === "ApiUnavailable" }),
          Effect.match({
            onSuccess: ({ day }) => Message.Saved({ requestId, date, snapshot: snapshotOf(day) }),
            onFailure: (failure) =>
              writeUnconfirmed(failure)
                ? Message.Unanswered({ requestId, date })
                : Message.Refused({ requestId, date, error: failure.message }),
          }),
        );
    }),
  );
}

/** The layer of the Command the cooking provider issues; provide it on the root beside the provider. */
export const cookingWrites = UpdateTask.layer;

/** Project only shared progress; the query still owns the schedule and the planned dishes. */
export const snapshotOf = (day: CookingDay | null): typeof WorkSnapshot.Type => ({
  sequence: day?.sequence ?? 0,
  checked: day?.tasks.filter((task) => task.done).map(({ id, mealId }) => ({ taskId: id, mealId })) ?? [],
  timers: day
    ? stepsOf(day).flatMap((step) =>
        step.timer
          ? [
              {
                id: step.timer.id,
                date: day.date,
                taskId: step.id,
                mealId: step.mealId,
                name: step.title,
                version: step.timer.version,
                startedAt: step.timer.startedAt,
                endsAt: step.timer.endsAt,
                status: step.timer.status,
              },
            ]
          : [],
      )
    : [],
});

function workOf({ date, confirmed, pending }: Day) {
  const checked = new Map(confirmed?.checked.map(({ taskId, mealId }) => [taskId, mealId]));
  let list = [...(confirmed?.timers ?? [])];

  for (const { job: change } of pending) {
    const { action } = change;

    if (action.type === "complete") checked.set(change.taskId, change.mealId);
    else if (action.type === "uncheck") {
      if (checked.get(change.taskId) === change.mealId) checked.delete(change.taskId);
    } else if (action.type === "startTimer") {
      if (action.minutes && !list.some((t) => t.taskId === change.taskId))
        list.push({
          id: change.operationId,
          date,
          taskId: change.taskId,
          mealId: change.mealId,
          name: change.name,
          version: 1,
          startedAt: change.at,
          endsAt: change.at + action.minutes * 60_000,
          status: "running",
        });
    } else if (action.type === "extendTimer") {
      // Once the server's copy carries the extension its version has moved past the one this change named.
      list = list.map((t) =>
        t.id === action.timerId && t.version === action.timerVersion
          ? {
              ...t,
              version: t.version + 1,
              endsAt: Math.max(t.endsAt, change.at) + action.minutes * 60_000,
              status: "running",
            }
          : t,
      );
    } else if (action.type === "stopTimer")
      list = list.filter((t) => !(t.id === action.timerId && t.version === action.timerVersion));
  }

  return { checked, timers: list.sort((a, b) => a.endsAt - b.endsAt) };
}

const activeTimers = ({ days }: typeof Model.Type) => days.flatMap((day) => workOf(day).timers);

const emptyDay = (date: Day["date"]): Day => ({ date, confirmed: null, own: [], pending: [], error: "" });

/** Use the newest progress, even on the render before the open agenda forwards a fresh read. */
export function agendaWork({ days }: typeof Model.Type, saved: CookingDay) {
  const current = days.find((day) => day.date === saved.date) ?? emptyDay(saved.date);
  const dishes = new Map(saved.tasks.map((task) => [task.id, task.mealId]));
  const belongs = ({ taskId, mealId }: typeof Target.Type) => dishes.get(taskId) === mealId;

  const { checked, timers } = workOf({
    ...current,
    confirmed:
      current.confirmed && current.confirmed.sequence >= saved.sequence
        ? current.confirmed
        : snapshotOf(saved),
    pending: current.pending.filter(({ job }) => belongs(job)),
  });

  const day: CookingDay = {
    ...saved,
    tasks: saved.tasks.map((task) => ({ ...task, done: checked.get(task.id) === task.mealId })),
  };

  return { day, timers: timers.filter(belongs), error: current.error };
}

const following = (day: Day) =>
  day.confirmed === null || day.confirmed.timers.length > 0 || day.own.length > 0;

function changeDay(days: readonly Day[], date: Day["date"], change: (day: Day) => Day) {
  const current = days.find((day) => day.date === date);
  const next = change(current ?? emptyDay(date));

  return current ? days.map((day) => (day === current ? next : day)) : [...days, next];
}

// Invalidation restarts an in-flight GET. A completed poll covers all prior uncertainty on its own
// date, a queued save covers only earlier taps, and a cached agenda on mount covers none.
function progress(day: Day, snapshot: Day["confirmed"], before: number): Day {
  const fresh = snapshot && snapshot.sequence >= (day.confirmed?.sequence ?? 0);
  const confirmed = fresh ? snapshot : day.confirmed;
  const { pending } = fresh ? reconcile(day.pending, (_, index) => index < before) : day;

  const own = day.own.filter(
    (id) =>
      confirmed?.timers.some((timer) => timer.id === id) || pending.some(({ job }) => job.operationId === id),
  );

  return { ...day, confirmed, pending, own };
}

const tick = () => Message.Ticked({ now: Date.now() });

/**
 * The shared cooking day above every page: it sends checks and linked-timer actions, shows them before the
 * server answers, and follows the day's running timers so the header counts them down anywhere in Hearth.
 * Writes are issued here, not by the agenda, so leaving the agenda never interrupts one.
 */
export const Cooking = Component.define({
  name: "CookingDay",
  model: Model,
  message: Message,
  restore: false,
  queries: {
    days: {
      queryMany: GetCookingDay,
      args: ({ model }) =>
        model.days.filter((day) => following(day) || day.pending.length > 0).map(({ date }) => ({ date })),
      restore: false,
      onChange: (_, results) => {
        const changes = results.flatMap(({ args, result }) =>
          AsyncResult.isSuccess(result) && !result.waiting
            ? [{ date: args.date, snapshot: snapshotOf(result.value.day) }]
            : [],
        );

        return changes.length ? Message.DaysChanged({ changes }) : undefined;
      },
    },
  },
  shares: { value: ({ model }) => ({ ...model, timers: activeTimers(model) }), receives: ["Dispatched"] },
}).make({
  init: ($) => $.set({ days: [], now: Date.now() }).run(Restore.make()),
  update: ($, message) => {
    const model = $.model;

    const update = (days: readonly Day[], now = model.now) => {
      const next = $.evolve({ days, now });
      const changed: (typeof Followed.Type)[] = [];
      const removed: Day["date"][] = [];

      for (const day of days) {
        const before = model.days.find((d) => d.date === day.date);

        if (before === day) continue;

        if (following(day)) {
          if (!before || !following(before) || !sameOwners(before.own, day.own))
            changed.push({ date: day.date, own: day.own });
        } else if (before && following(before)) removed.push(day.date);
      }

      return changed.length || removed.length
        ? next.run(Remember.make({ days: changed, removed }).pipe(Command.asNoop))
        : next;
    };

    switch (message._tag) {
      case "Ticked":
        return $.evolve({ now: message.now });
      case "Restored":
        return $.evolve({
          days: message.days.reduce<readonly Day[]>(
            (days, { date, own }) =>
              changeDay(days, date, (day) => ({ ...day, own: [...new Set([...day.own, ...own])] })),
            model.days,
          ),
        });
      case "DaysChanged":
        return update(
          message.changes.reduce<readonly Day[]>(
            (days, { date, snapshot }) =>
              changeDay(days, date, (day) => progress(day, snapshot, day.pending.length)),
            model.days,
          ),
        );
      case "Saved":
      case "Refused":
      case "Unanswered":
        return update(
          model.days.map((day) => {
            if (day.date !== message.date) return day;

            const outcome =
              message._tag === "Saved" ? "accepted" : message._tag === "Refused" ? "rejected" : "unknown";

            const result = settle(
              day.pending,
              { operationId: message.requestId, outcome },
              day.date,
              () => message._tag === "Saved",
            );

            if (!result) return day;

            const error =
              message._tag === "Unanswered"
                ? "That change couldn’t be confirmed. Check the connection and the agenda before making it again."
                : message._tag === "Refused"
                  ? message.error
                  : day.error;

            return progress(
              { ...day, pending: result.pending, error },
              message._tag === "Saved" ? message.snapshot : null,
              result.index,
            );
          }),
        );
      case "Dispatched":
        break;
    }

    const action = message.action;

    switch (action._tag) {
      case "DismissedError":
        return update(changeDay(model.days, action.date, (day) => ({ ...day, error: "" })));
      case "Synced":
        return update(changeDay(model.days, action.date, (day) => progress(day, action.snapshot, 0)));
      case "Acted": {
        const { date, taskId, mealId, name, requestId, now } = action;
        const job = review(date, { taskId, mealId, name, action: action.action, at: now }, requestId);

        const days = changeDay(model.days, date, (day) => ({
          ...day,
          error: "",
          own: action.action.type === "startTimer" ? [...day.own, requestId] : day.own,
          pending: [...day.pending, { job }],
        }));

        return update(days, now).run(UpdateTask.make(job));
      }
    }
  },
  subscriptions: ({ model }) => {
    const timers = activeTimers(model);

    const due = timers.filter(
      (t) => t.endsAt <= model.now && model.days.some((day) => day.date === t.date && day.own.includes(t.id)),
    ).length;

    return [
      timers.length > 0 && Subscription.make("clock", Stream.tick(1000).pipe(Stream.map(tick))),
      HtmlSubscription.onWindow("focus", tick),
      HtmlSubscription.onVisibility(tick),
      // Only the device that started a timer chimes for it, with the kitchen timers' own alarm.
      due > 0 &&
        Subscription.make("ring", due, () =>
          Stream.unwrap(Alarm.useSync(({ ring }) => Stream.tick(12000).pipe(Stream.map(ring), Stream.drain))),
        ),
    ];
  },
});

/** Wraps an agenda or header action for the cooking provider. */
export const dispatchCooking = (action: typeof CookAction.Type) => Message.Dispatched({ action });
