import { Effect, Option, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Subscription, UiHttpApi, UiSchema } from "effect/ui";
import { HtmlSubscription } from "effect/ui/html";
import { explained, failureText, HouseholdClient } from "../api";
import { CookingActionSchema, stepsOf, type CookingDay } from "../cooking-contract";
import { DateSchema } from "../domain";
import { HouseholdApi } from "../household-api";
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

/** A countdown linked to an agenda step, named after the step. */
const LinkedTimerSchema = Schema.Struct({
  id: Schema.String,
  date: DateSchema,
  taskId: Schema.String,
  name: Schema.String,
  /** Rises with each extension; an extension or stop names the version it was aimed at. */
  version: Schema.Int,
  startedAt: Schema.Number,
  endsAt: Schema.Number,
  status: Schema.Literals(["running", "ended"]),
});

/** A countdown linked to an agenda step, as the header and the agenda show it. */
export type LinkedTimer = typeof LinkedTimerSchema.Type;

/** An empty list can confirm a stop, so the day's sequence travels with the list, not each timer. */
export const TimerSnapshot = Schema.Struct({ sequence: Schema.Int, timers: Schema.Array(LinkedTimerSchema) });

const Pending = Schema.Struct({
  requestId: Schema.String,
  taskId: Schema.String,
  name: Schema.String,
  action: CookingActionSchema,
  at: Schema.Number,
});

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
  confirmed: Schema.NullOr(TimerSnapshot),
  pending: Schema.Array(Pending),
});

type Day = typeof Day.Type;

const Model = Schema.Struct({
  days: Schema.Array(Day),
  error: Schema.String,
  now: Schema.Number,
});

/** What the agenda and the timer header ask of the shared cooking day. */
export const CookAction = UiSchema.TaggedEnum({
  /** The open agenda passes on the timers it just read, so a timer started elsewhere shows here too. */
  Synced: { date: DateSchema, snapshot: TimerSnapshot },
  Acted: {
    date: DateSchema,
    taskId: Schema.String,
    name: Schema.String,
    action: CookingActionSchema,
    requestId: Schema.String,
    now: Schema.Number,
  },
  DismissedError: {},
});

const Message = UiSchema.TaggedEnum({
  Dispatched: { action: CookAction },
  Restored: Stored.fields,
  DaysChanged: { changes: Schema.Array(Schema.Struct({ date: DateSchema, snapshot: TimerSnapshot })) },
  Saved: { requestId: Schema.String, date: DateSchema, snapshot: TimerSnapshot },
  Failed: { requestId: Schema.String, date: DateSchema, error: Schema.String },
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

const Restore = Command.make("Cooking/Restore", {}, () =>
  Effect.sync(() => {
    try {
      return Message.Restored({ days: readOwners() });
    } catch {
      // Blocked storage only costs the chime after a reload; the agenda itself is saved on the server.
      return Message.Restored({ days: [] });
    }
  }),
);

const Remember = Command.make(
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
 * Records one check, undo or linked-timer action. The request ID makes a resend after a lost response apply
 * once, so an unanswered request is sent again before the change is given up and undone on screen.
 * Changes to one day are sent in the order they were tapped: a quick check, undo and check again would
 * otherwise race, and the server would keep whichever arrived last.
 */
class UpdateTask extends Command.Service<UpdateTask>()("Cooking/UpdateTask", {
  args: {
    date: DateSchema,
    taskId: Schema.String,
    requestId: Schema.String,
    action: CookingActionSchema,
  },
  success: Message,
  mode: "queue",
  group: ["date"],
  invalidates: ({ date }) => [GetCookingDay.entry({ date })],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { cooking } = yield* HouseholdClient;

      return ({ date, taskId, requestId, action }) =>
        explained(
          cooking.updateCookingTask({ params: { date, taskId }, payload: { requestId, action } }),
        ).pipe(
          Effect.retry({ times: 2, while: (error) => error._tag === "ApiUnavailable" }),
          Effect.match({
            onSuccess: ({ day }) => Message.Saved({ requestId, date, snapshot: linkedOf(day) }),
            onFailure: (failure) =>
              Message.Failed({
                date,
                requestId,
                error: failureText(
                  failure,
                  "That change couldn’t be saved, so it was undone here. Check the connection and try it again; the agenda shows what was saved.",
                ),
              }),
          }),
        );
    }),
  );
}

/** The layer of the Command the cooking provider issues; provide it on the root beside the provider. */
export const cookingWrites = UpdateTask.layer;

/** Linked timers of a day as the header lists them, named after their step. */
export const linkedOf = (day: CookingDay | null): typeof TimerSnapshot.Type => ({
  sequence: day?.sequence ?? 0,
  timers: day
    ? stepsOf(day).flatMap((step) =>
        step.timer
          ? [
              {
                id: step.timer.id,
                date: day.date,
                taskId: step.id,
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

function timersOf({ date, confirmed, pending }: Day): LinkedTimer[] {
  let list = [...(confirmed?.timers ?? [])];

  for (const change of pending) {
    const { action } = change;

    if (action.type === "startTimer") {
      if (action.minutes && !list.some((t) => t.taskId === change.taskId))
        list.push({
          id: change.requestId,
          date,
          taskId: change.taskId,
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

  return list;
}

/** Shared countdowns include pending edits, earliest deadline first. */
export const activeTimers = ({ days }: Pick<typeof Model.Type, "days">) =>
  days.flatMap(timersOf).sort((a, b) => a.endsAt - b.endsAt);

/** Checks and undos still on their way, by task. */
export const pendingChecks = ({ days }: Pick<typeof Model.Type, "days">, date: string) =>
  new Map(
    days
      .find((day) => day.date === date)
      ?.pending.flatMap((change) =>
        change.action.type === "complete" || change.action.type === "uncheck"
          ? [[change.taskId, change.action.type === "complete"] as const]
          : [],
      ),
  );

const following = (day: Day) =>
  day.confirmed === null || day.confirmed.timers.length > 0 || day.own.length > 0;

function changeDay(days: readonly Day[], date: Day["date"], change: (day: Day) => Day) {
  const current = days.find((day) => day.date === date);
  const next = change(current ?? { date, confirmed: null, own: [], pending: [] });

  return current ? days.map((day) => (day === current ? next : day)) : [...days, next];
}

// Late answers settle only their own request. A newer read can already include another cook's stop.
function settle(day: Day, snapshot?: typeof TimerSnapshot.Type, requestId?: string): Day {
  const confirmed =
    snapshot && snapshot.sequence >= (day.confirmed?.sequence ?? 0) ? snapshot : day.confirmed;

  const pending = day.pending.filter((change) => change.requestId !== requestId);

  const own = day.own.filter(
    (id) =>
      confirmed?.timers.some((timer) => timer.id === id) || pending.some((change) => change.requestId === id),
  );

  return { date: day.date, confirmed, pending, own };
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
            ? [{ date: args.date, snapshot: linkedOf(result.value.day) }]
            : [],
        );

        return changes.length ? Message.DaysChanged({ changes }) : undefined;
      },
    },
  },
  shares: { value: ({ model }) => ({ ...model, timers: activeTimers(model) }), receives: ["Dispatched"] },
}).make({
  init: ($) => $.set({ days: [], error: "", now: Date.now() }).run(Restore.make()),
  update: ($, message) => {
    const model = $.model;

    const update = (days: readonly Day[], error = model.error, now = model.now) => {
      const next = $.evolve({ days, error, now });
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
            (days, { date, snapshot }) => changeDay(days, date, (day) => settle(day, snapshot)),
            model.days,
          ),
        );
      case "Saved":
        return update(
          changeDay(model.days, message.date, (day) => settle(day, message.snapshot, message.requestId)),
        );
      case "Failed":
        return update(
          changeDay(model.days, message.date, (day) => settle(day, undefined, message.requestId)),
          message.error,
        );
      case "Dispatched":
        break;
    }

    const action = message.action;

    switch (action._tag) {
      case "DismissedError":
        return $.evolve({ error: "" });
      case "Synced":
        return update(changeDay(model.days, action.date, (day) => settle(day, action.snapshot)));
      case "Acted": {
        const { date, taskId, name, requestId, now } = action;

        const days = changeDay(model.days, date, (day) => ({
          ...day,
          own: action.action.type === "startTimer" ? [...day.own, requestId] : day.own,
          pending: [...day.pending, { requestId, taskId, name, action: action.action, at: now }],
        }));

        return update(days, "", now).run(
          UpdateTask.make({ date, taskId, requestId, action: action.action }).pipe(
            Command.afterRefetch(poll),
          ),
        );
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
