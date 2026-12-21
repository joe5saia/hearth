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
  date: DateSchema,
  taskId: Schema.String,
  name: Schema.String,
  action: CookingActionSchema,
  at: Schema.Number,
});

const Model = Schema.Struct({
  /** The day whose linked timers this device follows from any page. */
  date: Schema.NullOr(DateSchema),
  sequences: Schema.Record(Schema.String, Schema.Int),
  timers: Schema.Array(LinkedTimerSchema),
  /** Changes sent and not yet answered, shown at once and dropped again if the server refuses them. */
  pending: Schema.Array(Pending),
  /** Timers this device started; only these chime here. */
  own: Schema.Array(Schema.String),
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
  Restored: { date: Schema.NullOr(DateSchema), own: Schema.Array(Schema.String) },
  DayChanged: { date: Schema.NullOr(DateSchema), snapshot: TimerSnapshot },
  Saved: { requestId: Schema.String, date: DateSchema, snapshot: TimerSnapshot },
  Failed: { requestId: Schema.String, error: Schema.String },
  Ticked: { now: Schema.Number },
});

const Stored = Schema.Struct({ date: Schema.NullOr(DateSchema), own: Schema.Array(Schema.String) });

const decodeStored = Schema.decodeOption(Schema.fromJsonString(Stored));

const Restore = Command.make("Cooking/Restore", {}, () =>
  Effect.sync(() => {
    let stored: typeof Stored.Type = { date: null, own: [] };

    try {
      stored = Option.getOrElse(decodeStored(localStorage.getItem(storageKey) ?? ""), () => stored);
    } catch {
      // Blocked storage only costs the chime after a reload; the agenda itself is saved on the server.
    }

    return Message.Restored(stored);
  }),
);

const Remember = Command.make("Cooking/Remember", { args: Stored.fields }, (stored) =>
  Effect.sync(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(stored));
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
  invalidates: () => [GetCookingDay],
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

type Shared = Pick<typeof Model.Type, "timers" | "pending">;

/** Saved timers with unanswered starts, extensions and stops applied, earliest deadline first. */
export function activeTimers({ timers, pending }: Shared): LinkedTimer[] {
  let list = [...timers];

  for (const change of pending) {
    const { action } = change;

    if (action.type === "startTimer") {
      if (action.minutes && !list.some((t) => t.date === change.date && t.taskId === change.taskId))
        list.push({
          id: change.requestId,
          date: change.date,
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

  return list.toSorted((a, b) => a.endsAt - b.endsAt);
}

/** Checks and undos still on their way, by task. */
export const pendingChecks = ({ pending }: Pick<Shared, "pending">, date: string) =>
  new Map(
    pending.flatMap((change) =>
      change.date === date && (change.action.type === "complete" || change.action.type === "uncheck")
        ? [[change.taskId, change.action.type === "complete"] as const]
        : [],
    ),
  );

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
    day: {
      query: GetCookingDay,
      // Follow the remembered day once after a reload, then only while it has timers or unanswered changes.
      args: ({ model }) =>
        model.date !== null &&
        (model.sequences[model.date] === undefined ||
          model.pending.length > 0 ||
          model.timers.some((t) => t.date === model.date))
          ? { date: model.date }
          : undefined,
      dropPrevious: true,
      restore: false,
      onChange: (result) =>
        AsyncResult.isSuccess(result) && !result.waiting
          ? Message.DayChanged({
              date: result.value.day?.date ?? null,
              snapshot: linkedOf(result.value.day),
            })
          : undefined,
    },
    // A timer left running on another date is followed as well, so the header never acts on a stale copy of
    // it: one date at a time, the next once that date's timers are gone.
    other: {
      query: GetCookingDay,
      args: ({ model }) => {
        const date = model.timers.find((t) => t.date !== model.date)?.date;

        return date === undefined ? undefined : { date };
      },
      dropPrevious: true,
      restore: false,
      onChange: (result) =>
        AsyncResult.isSuccess(result) && !result.waiting && result.value.day
          ? Message.DayChanged({ date: result.value.day.date, snapshot: linkedOf(result.value.day) })
          : undefined,
    },
  },
  shares: { value: ({ model }) => model, receives: ["Dispatched"] },
}).make({
  init: ($) =>
    $.set({ date: null, sequences: {}, timers: [], pending: [], own: [], error: "", now: Date.now() }).run(
      Restore.make(),
    ),
  update: ($, message) => {
    const model = $.model;

    // A refetch can see a later change before the queued save delivers its answer. Retire just that
    // request, using the newest snapshot even when it came from the save and the refetch failed.
    const merge = (
      date: typeof DateSchema.Type,
      { sequence, timers }: typeof TimerSnapshot.Type,
      pending = model.pending,
    ) => {
      const stale = sequence < (model.sequences[date] ?? 0);
      const kept = stale ? model.timers : [...model.timers.filter((t) => t.date !== date), ...timers];

      const followed =
        model.date !== null && kept.some((t) => t.date === model.date) ? model.date : (kept[0]?.date ?? date);

      const own = model.own.filter(
        (id) => kept.some((t) => t.id === id) || pending.some((change) => change.requestId === id),
      );

      const next = $.evolve({
        timers: kept,
        date: followed,
        own,
        pending,
        sequences: stale ? model.sequences : { ...model.sequences, [date]: sequence },
      });

      return followed === model.date && own.length === model.own.length
        ? next
        : next.run(Remember.make({ date: followed, own }).pipe(Command.asNoop));
    };

    switch (message._tag) {
      case "Ticked":
        return $.evolve({ now: message.now });
      case "Restored":
        return $.evolve({ date: model.date ?? message.date, own: [...message.own, ...model.own] });
      case "DayChanged": {
        const date = message.date ?? model.date;

        return date === null ? model : merge(date, message.snapshot);
      }

      case "Saved":
        return merge(
          message.date,
          message.snapshot,
          model.pending.filter((change) => change.requestId !== message.requestId),
        );
      case "Failed":
        return $.evolve({
          pending: model.pending.filter((change) => change.requestId !== message.requestId),
          error: message.error,
        });
      case "Dispatched":
        break;
    }

    const action = message.action;

    switch (action._tag) {
      case "DismissedError":
        return $.evolve({ error: "" });
      case "Synced":
        return merge(action.date, action.snapshot);
      case "Acted": {
        const { date, taskId, name, requestId, now } = action;
        const starting = action.action.type === "startTimer";
        const own = starting ? [...model.own, requestId] : model.own;
        const followed = model.timers.some((t) => t.date === model.date) ? model.date : date;

        const step = $.evolve({
          now,
          error: "",
          date: followed,
          own,
          pending: [...model.pending, { requestId, date, taskId, name, action: action.action, at: now }],
        }).run(
          UpdateTask.make({ date, taskId, requestId, action: action.action }).pipe(
            Command.afterRefetch(poll),
          ),
        );

        return starting ? step.run(Remember.make({ date: followed, own }).pipe(Command.asNoop)) : step;
      }
    }
  },
  subscriptions: ({ model }) => {
    const timers = activeTimers(model);
    const due = timers.filter((t) => model.own.includes(t.id) && t.endsAt <= model.now).length;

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
