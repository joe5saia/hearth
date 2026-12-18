import { DateTime, Option, Schema } from "effect";
import {
  addDays,
  DateSchema,
  IdSchema,
  NameSchema,
  nonblank,
  quantity,
  type CalendarDate,
} from "./domain.ts";

/** Minutes after local midnight on the cooking date, in the kitchen's time zone. */
export const MinuteOfDaySchema = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1439 }));

const DurationSchema = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 720 }));

/** Length of a named countdown a cook starts in one tap. */
export const TimerMinutesSchema = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 720 }));

const OvenSchema = Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 600 }));

/** An IANA time zone the runtime knows, such as America/New_York. */
export const TimeZoneSchema = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.makeFilter((zone: string) => Option.isSome(DateTime.zoneMakeNamed(zone)), {
    expected: "an IANA time zone such as America/New_York",
  }),
);

/** Dishes served together at one target time. */
export const CookingGroupSchema = Schema.Struct({
  id: IdSchema,
  label: Schema.String.check(nonblank, Schema.isMaxLength(60)),
  serveAt: MinuteOfDaySchema.annotate({
    description: "Serving target in minutes after local midnight, such as 1110 for 6:30 PM.",
  }),
});

/** Serving group of one cooking day. */
export type CookingGroup = typeof CookingGroupSchema.Type;

/** A planned meal the agenda was built from, pinned to the meal revision that was read. */
export const CookingDishDraftSchema = Schema.Struct({
  mealId: IdSchema,
  revision: Schema.NonEmptyString.annotate({
    description: "The meal's revision from list_meals. Applying fails if the meal changed since.",
  }),
  title: NameSchema,
  groupId: IdSchema,
});

const taskText = {
  id: IdSchema.annotate({ description: "Stable task ID. Reuse it in later drafts to keep its progress." }),
  mealId: IdSchema,
  title: NameSchema,
  detail: Schema.String.check(Schema.isMaxLength(4000)).annotate({
    description: "What to do, with the quantities already scaled for this meal.",
  }),
  steps: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })))
    .check(Schema.isMaxLength(20))
    .annotate({ description: "1-based positions of the meal recipe's instructions this task covers." }),
  quantities: Schema.Array(Schema.String.check(nonblank, Schema.isMaxLength(200)))
    .check(Schema.isMaxLength(40))
    .annotate({ description: "Scaled amounts this task uses, one per line, such as '2 cups corn'." }),
};

/** Untimed work that may start up to three days before the cooking date. */
export const PrepTaskDraftSchema = Schema.Struct({
  kind: Schema.Literal("prep"),
  ...taskText,
  daysAhead: Schema.Literals([0, 1, 2, 3]).annotate({
    description:
      "Earliest day to start, in days before the cooking date; 0 is the morning of. Never a deadline.",
  }),
  neededBy: Schema.optionalKey(
    Schema.NullOr(IdSchema).annotate({ description: "The first timed step that needs this prep." }),
  ),
});

/** One timed or untimed step of a dish on the cooking date. */
export const StepTaskDraftSchema = Schema.Struct({
  kind: Schema.Literal("step"),
  ...taskText,
  minutes: Schema.NullOr(DurationSchema).annotate({
    description:
      "Minutes this step needs before anything after it can begin, including cook and rest time. Null when unknown: the step stays untimed for review.",
  }),
  bufferMinutes: Schema.optionalKey(
    DurationSchema.annotate({ description: "Idle minutes to leave after this step. Defaults to 0." }),
  ),
  after: Schema.Array(IdSchema)
    .check(Schema.isMaxLength(20))
    .annotate({ description: "Steps of the same serving group that must finish before this one starts." }),
  attention: Schema.Literals(["hands-on", "passive"]),
  ovenF: Schema.optionalKey(
    Schema.NullOr(OvenSchema).annotate({
      description: "Oven temperature this step holds, in °F, so clashing temperatures can be flagged.",
    }),
  ),
  timerMinutes: Schema.optionalKey(
    Schema.NullOr(TimerMinutesSchema).annotate({ description: "Preset for this step's one-tap timer." }),
  ),
  startAt: Schema.optionalKey(
    Schema.NullOr(MinuteOfDaySchema).annotate({
      description:
        "Pin the start, in minutes after local midnight. Omit to schedule as late as the steps after it allow.",
    }),
  ),
});

/** A task as an agent or the setup screen drafts it, before Hearth schedules it. */
export const CookingTaskDraftSchema = Schema.Union([PrepTaskDraftSchema, StepTaskDraftSchema]);

/** A whole cooking day to validate and schedule. */
export const CookingDayDraftSchema = Schema.Struct({
  timeZone: TimeZoneSchema,
  groups: Schema.Array(CookingGroupSchema).check(Schema.isBetweenLength(1, 12)),
  dishes: Schema.Array(CookingDishDraftSchema).check(Schema.isBetweenLength(1, 30)),
  tasks: Schema.Array(CookingTaskDraftSchema).check(Schema.isMaxLength(300)),
});

/** Encoded cooking day draft. */
export type CookingDayDraft = typeof CookingDayDraftSchema.Type;

/** A countdown linked to one step; only running and unacknowledged ended timers are listed. */
export const LinkedTimerSchema = Schema.Struct({
  id: Schema.String,
  version: Schema.Int.annotate({ description: "Rises with every extension; an older deadline is void." }),
  startedAt: Schema.Number.annotate({ description: "Epoch milliseconds." }),
  endsAt: Schema.Number.annotate({ description: "Absolute deadline in epoch milliseconds." }),
  status: Schema.Literals(["running", "ended"]),
});

/** Active countdown on a step. */
export type LinkedTimer = typeof LinkedTimerSchema.Type;

const progress = {
  done: Schema.Boolean,
  doneAt: Schema.NullOr(Schema.Number).annotate({ description: "Epoch milliseconds, or null." }),
};

/** A scheduled prep task, without progress. */
export const PrepPlanSchema = Schema.Struct({
  ...PrepTaskDraftSchema.fields,
  neededBy: Schema.NullOr(IdSchema),
});

/** A scheduled step, without progress. */
export const StepPlanSchema = Schema.Struct({
  ...StepTaskDraftSchema.fields,
  bufferMinutes: DurationSchema,
  ovenF: Schema.NullOr(OvenSchema),
  timerMinutes: Schema.NullOr(TimerMinutesSchema),
  startAt: Schema.NullOr(MinuteOfDaySchema).annotate({
    description: "Scheduled start in minutes after local midnight; null for an untimed step.",
  }),
});

/** A scheduled task as Hearth stores it, without progress. */
export const CookingPlanSchema = Schema.Union([PrepPlanSchema, StepPlanSchema]);

/** Saved prep task with its progress. */
export const PrepTaskSchema = Schema.Struct({ ...PrepPlanSchema.fields, ...progress });

/** Saved step with its scheduled start, progress and linked timer. */
export const StepTaskSchema = Schema.Struct({
  ...StepPlanSchema.fields,
  ...progress,
  timer: Schema.NullOr(LinkedTimerSchema),
  timedOutAt: Schema.NullOr(Schema.Number).annotate({
    description:
      "Deadline, in epoch milliseconds, of the last timer on this step that ran out and was dismissed; null if none. While the step is unchecked, its time counts as spent.",
  }),
});

/** Saved task of a cooking day. */
export const CookingTaskSchema = Schema.Union([PrepTaskSchema, StepTaskSchema]);

/** Saved prep task. */
export type PrepTask = typeof PrepTaskSchema.Type;

/** Saved step. */
export type StepTask = typeof StepTaskSchema.Type;

/** Saved task of a cooking day. */
export type CookingTask = typeof CookingTaskSchema.Type;

/** A dish with how its planned meal compares to the revision the agenda was built from. */
export const CookingDishSchema = Schema.Struct({
  ...CookingDishDraftSchema.fields,
  status: Schema.Literals(["current", "changed", "moved", "removed"]).annotate({
    description:
      "changed: the meal was edited since; moved: it is planned on another date; removed: it was deleted. The agenda keeps its steps until someone reconciles it.",
  }),
});

/** One shared cooking day: serving targets, dishes, tasks and progress. */
export const CookingDaySchema = Schema.Struct({
  id: Schema.String,
  date: DateSchema,
  timeZone: Schema.String,
  revision: Schema.NonEmptyString,
  sequence: Schema.Int.annotate({ description: "Position of the newest change event for this day." }),
  groups: Schema.Array(CookingGroupSchema),
  dishes: Schema.Array(CookingDishSchema),
  unplannedMealIds: Schema.Array(IdSchema).annotate({
    description: "Meals planned on this date that the agenda does not include.",
  }),
  tasks: Schema.Array(CookingTaskSchema),
});

/** One shared cooking day. */
export type CookingDay = typeof CookingDaySchema.Type;

/** A change to a saved schedule that keeps every task's text and progress. */
export const CookingAdjustmentSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("serve"),
    groupId: IdSchema,
    serveAt: CookingGroupSchema.fields.serveAt,
  }),
  Schema.Struct({
    kind: Schema.Literal("step"),
    taskId: IdSchema,
    startAt: MinuteOfDaySchema.annotate({ description: "New start in minutes after local midnight." }),
  }),
]);

/** Schedule adjustments applied together. */
export const CookingAdjustmentsSchema = Schema.Array(CookingAdjustmentSchema).check(
  Schema.isBetweenLength(1, 50),
);

/** One adjustment to a saved schedule. */
export type CookingAdjustment = typeof CookingAdjustmentSchema.Type;

// An extension or stop names the countdown its sender was looking at, so it can never land on a timer that
// replaced it or on a deadline someone else already moved.
const shownTimer = {
  timerId: Schema.String.check(Schema.isBetweenLength(1, 100)).annotate({
    description: "The id of the step's timer as last read. Refused if the step now has another timer.",
  }),
  timerVersion: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000_000 })).annotate({
    description: "That timer's version as last read. Refused if it was extended since.",
  }),
};

/** What a cook or agent records against one task. */
export const CookingActionSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("complete") }),
  Schema.Struct({ type: Schema.Literal("uncheck") }),
  Schema.Struct({
    type: Schema.Literal("startTimer"),
    minutes: Schema.optionalKey(
      TimerMinutesSchema.annotate({ description: "Defaults to the step's preset." }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("extendTimer"),
    minutes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 120 })),
    ...shownTimer,
  }),
  Schema.Struct({ type: Schema.Literal("stopTimer"), ...shownTimer }),
  Schema.Struct({
    type: Schema.Literal("delay"),
    minutes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 240 })),
  }),
]);

/** A recorded action on one task. */
export type CookingAction = typeof CookingActionSchema.Type;

/** A caller-chosen ID that makes a repeated write apply once. */
export const RequestIdSchema = Schema.String.check(Schema.isBetweenLength(8, 100)).annotate({
  description:
    "Stable ID for this change, 8 to 100 characters, such as a UUID. Resend the same ID after a lost response; it applies once.",
});

/** Kinds of change a cooking day reports to subscribers. */
export const cookingEventTypes = [
  "task.completed",
  "task.unchecked",
  "timer.started",
  "timer.extended",
  "timer.ended",
  "timer.canceled",
  "timer.dismissed",
  "schedule.changed",
] as const;

/** Kind of change to a cooking day. */
export type CookingEventType = (typeof cookingEventTypes)[number];

const local = Schema.String.annotate({ description: "12-hour kitchen time, such as 6:30 PM." });

const instant = Schema.String.annotate({ description: "ISO 8601 instant." });

/** What `get_cooking_day` adds to the saved day so an agent need not derive it. */
export const CookingOverviewSchema = Schema.Struct({
  now: instant,
  localDate: DateSchema,
  localTime: Schema.NullOr(local).annotate({ description: "Null when now is not on the cooking date." }),
  minutesIntoDay: Schema.Int.annotate({
    description:
      "Minutes after midnight on the kitchen's clock, counted from the cooking date; negative before it.",
  }),
  progress: Schema.Struct({ done: Schema.Int, total: Schema.Int }),
  nextTaskId: Schema.NullOr(Schema.String).annotate({ description: "The first unfinished step in order." }),
  blockers: Schema.Array(
    Schema.Struct({
      taskId: Schema.String,
      title: Schema.String,
      waitingOn: Schema.Array(
        Schema.Struct({ id: Schema.String, title: Schema.String, kind: Schema.Literals(["prep", "step"]) }),
      ),
    }),
  ).annotate({ description: "Steps that are next or due while something they need is unfinished." }),
  deadlines: Schema.Array(
    Schema.Struct({
      taskId: Schema.String,
      title: Schema.String,
      timerId: Schema.String,
      timerVersion: Schema.Int,
      status: Schema.Literals(["running", "ended"]),
      endsAt: instant,
      endsAtLocal: local,
    }),
  ).annotate({ description: "Running timers and ended ones nobody has dismissed." }),
  forecast: Schema.Array(
    Schema.Struct({
      groupId: Schema.String,
      label: Schema.String,
      serveAt: Schema.Int,
      serveAtLocal: local,
      earliestLocal: Schema.NullOr(local).annotate({
        description: "Earliest this meal can be served given what is still open; null when nothing is.",
      }),
      lateMinutes: Schema.Number,
    }),
  ),
  checkpoints: Schema.Array(
    Schema.Struct({
      taskId: Schema.String,
      title: Schema.String,
      latestStart: instant,
      latestStartLocal: local,
      overdue: Schema.Boolean,
    }),
  ).annotate({
    description:
      "Every unfinished timed step without a timer, in agenda order, each with the latest moment it can start; overdue marks the ones already past it. No event fires when a step is simply not started, so wake at each latestStart still ahead and read the day again before saying anything.",
  }),
});

/** What `propose_cooking_day` answers: the schedule Hearth would save, or why it cannot. Nothing is saved. */
export const CookingProposalSchema = Schema.Struct({
  valid: Schema.Boolean,
  date: DateSchema,
  expectedRevision: Schema.NullOr(Schema.String).annotate({
    description:
      "The agenda revision this was computed from; pass it to apply_cooking_day. Null before setup.",
  }),
  meals: Schema.Array(Schema.Struct({ mealId: Schema.String, revision: Schema.String })).annotate({
    description: "Meals planned on the date and the revisions that were read.",
  }),
  problems: Schema.optionalKey(Schema.Array(Schema.String)),
  timeZone: Schema.optionalKey(Schema.String),
  groups: Schema.optionalKey(
    Schema.Array(Schema.Struct({ ...CookingGroupSchema.fields, serveAtLocal: local })),
  ),
  schedule: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        taskId: Schema.String,
        title: Schema.String,
        startAt: Schema.NullOr(Schema.Number),
        startAtLocal: Schema.NullOr(local),
      }),
    ),
  ),
  changedTaskIds: Schema.optionalKey(Schema.Array(Schema.String)),
  assumptions: Schema.optionalKey(Schema.Array(Schema.String)),
  conflicts: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        kind: Schema.Literals(["hands-on", "oven"]),
        taskIds: Schema.Tuple([Schema.String, Schema.String]),
        message: Schema.String,
      }),
    ).annotate({
      description: "Competing hands-on work and clashing oven temperatures. Warnings, not errors.",
    }),
  ),
});

/** A competing-work or oven warning for whoever drafts the schedule; never an error. */
export type ScheduleFlag = { kind: "hands-on" | "oven"; taskIds: readonly [string, string]; message: string };

/** 12-hour clock text for minutes after midnight, such as 6:30 PM. */
export const clock = (minute: number) => {
  const wrapped = ((Math.round(minute) % 1440) + 1440) % 1440;

  return `${Math.floor(wrapped / 60) % 12 || 12}:${String(wrapped % 60).padStart(2, "0")} ${wrapped >= 720 ? "PM" : "AM"}`;
};

/**
 * The instant a kitchen clock shows a minute of a date, in epoch milliseconds. It reads the wall clock, so
 * 6:30 PM stays 6:30 PM on the days the clocks change; a minute outside the day falls on the days around it.
 */
export function instantOf(date: CalendarDate, minute: number, timeZone: string): number {
  const days = Math.floor(minute / 1440);
  const within = minute - days * 1440;
  const whole = Math.floor(within);
  const [year, month, day] = (days === 0 ? date : addDays(date, days)).split("-").map(Number);
  const [hour, rest] = [Math.floor(whole / 60), whole % 60];

  const wall = (disambiguation: "compatible" | "earlier") =>
    DateTime.makeZoned(
      { year, month, day, hour, minute: rest },
      { timeZone, adjustForTimeZone: true, disambiguation },
    );

  const zoned = wall("compatible");

  // An unknown zone reads as UTC; saved days only carry zones the schema accepted.
  if (Option.isNone(zoned)) return Date.UTC(year, month - 1, day, hour, rest) + (within - whole) * 60_000;

  const shown = DateTime.toParts(zoned.value);
  const read = DateTime.toEpochMillis(zoned.value);

  if (shown.hour === hour && shown.minute === rest) return read + (within - whole) * 60_000;

  // The clocks skip this minute (2:30 AM on the spring change). It is read as the moment they jump, so a
  // skipped time never falls after a later one: the first minute with the new offset, between the two readings.
  const offset = (minuteOfEpoch: number) =>
    Option.match(DateTime.makeZoned(minuteOfEpoch * 60_000, { timeZone }), {
      onNone: () => 0,
      onSome: DateTime.zonedOffset,
    });

  let after = read / 60_000;

  let before =
    Option.match(wall("earlier"), { onNone: () => after, onSome: DateTime.toEpochMillis }) / 60_000;

  while (after - before > 1) {
    const middle = Math.floor((before + after) / 2);

    if (offset(middle) === offset(read / 60_000)) after = middle;
    else before = middle;
  }

  return after * 60_000;
}

/**
 * The minute a kitchen clock shows at an instant, counted from midnight of `date`: negative before the date
 * and above 1439 after it.
 */
export function localMinute(instant: number, date: CalendarDate, timeZone: string) {
  const [year, month, day] = date.split("-").map(Number);
  const zoned = DateTime.makeZoned(instant, { timeZone });

  if (Option.isNone(zoned)) return (instant - Date.UTC(year, month - 1, day)) / 60_000;
  const shown = DateTime.toParts(zoned.value);

  const days =
    (Date.UTC(shown.year, shown.month - 1, shown.day) - Date.UTC(year, month - 1, day)) / 86_400_000;

  return days * 1440 + shown.hour * 60 + shown.minute + (shown.second * 1000 + shown.millisecond) / 60_000;
}

/** The earliest date a prep task may start. */
export const prepDate = (date: CalendarDate, daysAhead: number) => addDays(date, -daysAhead);

/** Heading for a prep window. */
export const prepWindow = (daysAhead: number) =>
  daysAhead ? `Up to ${daysAhead} day${daysAhead === 1 ? "" : "s"} ahead` : "The morning of";

const isStep = <T extends { kind: "prep" | "step" }>(task: T): task is Extract<T, { kind: "step" }> =>
  task.kind === "step";

/** The steps of a day, in saved order. */
export const stepsOf = (day: Pick<CookingDay, "tasks">) => day.tasks.filter(isStep);

/** The prep tasks of a day, earliest window first. */
export const prepOf = (day: Pick<CookingDay, "tasks">) =>
  day.tasks
    .filter((task): task is PrepTask => task.kind === "prep")
    .toSorted((a, b) => b.daysAhead - a.daysAhead);

const span = (task: { minutes: number | null; bufferMinutes?: number | undefined }) =>
  (task.minutes ?? 0) + (task.bufferMinutes ?? 0);

type StepDraft = typeof StepTaskDraftSchema.Type;

type Planned = {
  readonly groups: readonly CookingGroup[];
  readonly dishes: readonly (typeof CookingDishDraftSchema.Type)[];
  readonly tasks: readonly (typeof CookingPlanSchema.Type)[];
  readonly flags: readonly ScheduleFlag[];
};

/** A schedule Hearth accepted, or every reason it could not. */
export type PlanResult =
  | ({ readonly ok: true } & Planned)
  | { readonly ok: false; readonly problems: readonly string[] };

const overlaps = (a: { startAt: number; minutes: number }, b: { startAt: number; minutes: number }) =>
  a.startAt < b.startAt + b.minutes && b.startAt < a.startAt + a.minutes;

/** Warnings about work that collides in time. They describe the schedule; they never block saving it. */
export function scheduleFlags(
  steps: readonly Pick<StepTask, "id" | "title" | "startAt" | "minutes" | "attention" | "ovenF">[],
): ScheduleFlag[] {
  const flags: ScheduleFlag[] = [];

  const timed = steps.flatMap((step) =>
    step.startAt !== null && step.minutes ? [{ ...step, startAt: step.startAt, minutes: step.minutes }] : [],
  );

  for (const [index, a] of timed.entries())
    for (const b of timed.slice(index + 1)) {
      if (!overlaps(a, b) || flags.length >= 40) continue;

      if (a.attention === "hands-on" && b.attention === "hands-on")
        flags.push({
          kind: "hands-on",
          taskIds: [a.id, b.id],
          message: `“${a.title}” (${clock(a.startAt)}) and “${b.title}” (${clock(b.startAt)}) both need hands at the same time.`,
        });

      if (a.ovenF != null && b.ovenF != null && a.ovenF !== b.ovenF)
        flags.push({
          kind: "oven",
          taskIds: [a.id, b.id],
          message: `“${a.title}” needs the oven at ${a.ovenF}°F while “${b.title}” needs ${b.ovenF}°F.`,
        });
    }

  return flags;
}

// One sentence per serving time, however many of its steps fall before midnight.
const tooEarly = (early: ReadonlyMap<CookingGroup, readonly string[]>, advice = "") =>
  [...early].map(
    ([group, [first, ...rest]]) =>
      `${group.label} at ${clock(group.serveAt)} can’t be met: “${first}”${
        rest.length ? ` and ${rest.length} other step${rest.length === 1 ? "" : "s"}` : ""
      } would have to start the day before.${advice}`,
  );

/**
 * Validates a draft and schedules its steps backward from each serving target: a step starts as late as the
 * steps after it allow, and a pinned start may be earlier but never so late that it shortens a duration.
 */
export function planDay(draft: CookingDayDraft): PlanResult {
  const problems: string[] = [];
  const early = new Map<CookingGroup, string[]>();
  const groups = new Map(draft.groups.map((group) => [group.id, group]));
  const dishes = new Map(draft.dishes.map((dish) => [dish.mealId, dish]));
  const tasks = new Map(draft.tasks.map((task) => [task.id, task]));

  if (groups.size !== draft.groups.length) problems.push("Give each serving group its own ID.");

  if (dishes.size !== draft.dishes.length) problems.push("List each planned meal once.");

  if (tasks.size !== draft.tasks.length) problems.push("Give each task its own ID.");

  for (const dish of draft.dishes)
    if (!groups.has(dish.groupId))
      problems.push(`“${dish.title}” is in serving group ${dish.groupId}, which this day does not have.`);

  const groupOf = (task: { mealId: string }) => groups.get(dishes.get(task.mealId)?.groupId ?? "");

  for (const task of draft.tasks) {
    if (!dishes.has(task.mealId)) {
      problems.push(`“${task.title}” belongs to a meal this day does not list.`);
      continue;
    }

    if (task.kind === "prep") {
      if (task.neededBy != null && tasks.get(task.neededBy)?.kind !== "step")
        problems.push(`“${task.title}” is needed by a step this day does not have.`);
      continue;
    }

    for (const id of task.after) {
      const before = tasks.get(id);

      if (id === task.id || before?.kind !== "step") {
        problems.push(`“${task.title}” comes after a step this day does not have.`);
      } else if (groupOf(before) !== groupOf(task)) {
        problems.push(
          `“${task.title}” comes after “${before.title}”, which is served at another time. Link steps within one serving group.`,
        );
      }
    }
  }

  if (problems.length) return { ok: false, problems };

  const steps = draft.tasks.filter(isStep);
  const next = new Map<string, StepDraft[]>(steps.map((step) => [step.id, []]));

  for (const step of steps) for (const id of step.after) next.get(id)?.push(step);

  // Steps whose every later step is scheduled, last steps first; anything left over is in a cycle.
  const starts = new Map<string, { start: number | null; anchor: number }>();
  const waiting = new Set(steps);

  for (let progressed = true; progressed && waiting.size;) {
    progressed = false;

    for (const step of waiting) {
      const later = next.get(step.id) ?? [];

      if (later.some((item) => !starts.has(item.id))) continue;
      waiting.delete(step);
      progressed = true;
      const group = groupOf(step);

      if (!group) continue;

      const bound = later.reduce(
        (limit, item) => {
          const anchor = starts.get(item.id)?.anchor ?? limit.minute;

          return anchor < limit.minute ? { minute: anchor, title: `“${item.title}”` } : limit;
        },
        { minute: group.serveAt, title: `${group.label.toLowerCase()} at ${clock(group.serveAt)}` },
      );

      const latest = bound.minute - span(step);
      const start = step.startAt ?? (step.minutes === null ? null : latest);

      if (start !== null && start > latest)
        problems.push(
          `“${step.title}” needs ${span(step)} minutes before ${bound.title}, so it can start no later than ${clock(latest)}.`,
        );

      if ((start ?? latest) < 0) early.set(group, [step.title, ...(early.get(group) ?? [])]);

      // An untimed step still takes its rest out of the time before whatever follows it.
      starts.set(step.id, { start, anchor: start ?? latest });
    }
  }

  problems.push(...tooEarly(early, " Serve later or move early work to prep."));

  if (waiting.size)
    problems.push(
      `These steps wait on each other in a loop: ${[...waiting].map((step) => `“${step.title}”`).join(", ")}.`,
    );

  if (problems.length) return { ok: false, problems };

  const planned = draft.tasks.map((task) =>
    task.kind === "prep"
      ? { ...task, neededBy: task.neededBy ?? null }
      : {
          ...task,
          bufferMinutes: task.bufferMinutes ?? 0,
          ovenF: task.ovenF ?? null,
          timerMinutes: task.timerMinutes ?? null,
          startAt: starts.get(task.id)?.start ?? null,
        },
  );

  return {
    ok: true,
    groups: draft.groups,
    dishes: draft.dishes,
    tasks: planned,
    flags: scheduleFlags(planned.filter(isStep)),
  };
}

const running = (step: StepTask) => step.timer?.status === "running";

/**
 * A saved day as the clock shows it at `now`: a countdown past its deadline has ended, whether or not that
 * was recorded yet. A read that must not write uses this in place of ending the timer.
 */
export const asOf = (day: CookingDay, now: number): CookingDay => ({
  ...day,
  tasks: day.tasks.map((task) =>
    task.kind === "step" && task.timer?.status === "running" && task.timer.endsAt <= now
      ? { ...task, timer: { ...task.timer, status: "ended" as const } }
      : task,
  ),
});

/**
 * The earliest each serving group can be ready from `now`, given what is unfinished: a lower bound that lets
 * every passive wait overlap. A countdown that is still running binds until it ends, whether or not its step
 * was checked off: the cook ticks "bake" when the tray goes in, and the bake still takes its time. `remaining`
 * counts unchecked steps and `waiting` those plus checked steps whose countdown runs. Null when `now` is
 * outside the cooking date.
 */
export function earliestServe(day: CookingDay, now: number) {
  const minute = localMinute(now, day.date, day.timeZone);

  if (minute < 0 || minute >= 1440) return null;

  const steps = stepsOf(day);
  const byId = new Map(steps.map((step) => [step.id, step]));
  const finish = new Map<string, number>();

  const finishOf = (step: StepTask, seen: ReadonlySet<string>): number => {
    const known = finish.get(step.id);

    if (known !== undefined) return known;

    if (seen.has(step.id)) return minute;

    // A countdown stands for its step's time: it binds until its deadline while it runs, and once it has ended
    // on an unchecked step that time is spent, so only the step's rest is still ahead. Dismissing the ended
    // countdown does not give the time back.
    const deadline = step.timer
      ? running(step) || !step.done
        ? step.timer.endsAt
        : null
      : step.done
        ? null
        : step.timedOutAt;

    const wait = deadline === null ? null : localMinute(deadline, day.date, day.timeZone);

    // A checked step is behind the cook, except for the countdown it left running.
    const ready = step.done
      ? minute
      : step.after.reduce((latest, id) => {
          const before = byId.get(id);

          return before ? Math.max(latest, finishOf(before, new Set([...seen, step.id]))) : latest;
        }, minute);

    const end =
      wait !== null ? Math.max(ready, wait) + step.bufferMinutes : step.done ? ready : ready + span(step);

    finish.set(step.id, end);

    return end;
  };

  const dishGroup = new Map(day.dishes.map((dish) => [dish.mealId, dish.groupId]));

  return day.groups.map((group) => {
    const waiting = steps.filter(
      (step) => (!step.done || running(step)) && dishGroup.get(step.mealId) === group.id,
    );

    const last = waiting.reduce<{ minute: number; step: StepTask | undefined }>(
      (latest, step) => {
        const end = finishOf(step, new Set());

        return end > latest.minute ? { minute: end, step } : latest;
      },
      { minute, step: undefined },
    );

    return {
      groupId: group.id,
      minute: Math.ceil(last.minute),
      remaining: waiting.filter((step) => !step.done).length,
      waiting: waiting.length,
      last: last.step,
    };
  });
}

/** A day with its adjustments applied, or every reason they cannot be. */
export type AdjustResult =
  | { readonly ok: true; readonly day: CookingDay; readonly changed: readonly string[] }
  | { readonly ok: false; readonly problems: readonly string[] };

/**
 * Moves serving targets and single steps on a saved day. A moved target shifts only its own unfinished steps;
 * checked steps, steps with a timer, other groups and prep stay where they are, and a step with a timer cannot
 * be moved by hand either. A shifted step that would land too late for what follows it starts earlier instead.
 * Nothing is shortened: a move that leaves too little time for a step is refused with the reason.
 */
export function adjustDay(
  day: CookingDay,
  adjustments: readonly CookingAdjustment[],
  now: number,
): AdjustResult {
  const problems: string[] = [];
  const early = new Map<CookingGroup, string[]>();
  const dishGroup = new Map(day.dishes.map((dish) => [dish.mealId, dish.groupId]));
  const serve = new Map(day.groups.map((group) => [group.id, group.serveAt]));
  const start = new Map(stepsOf(day).map((step) => [step.id, step.startAt]));
  const moved = new Set<string>();
  /** Steps a serving move carried along, as opposed to ones placed by hand. */
  const shifted = new Set<string>();
  const movedGroups = new Set<string>();

  for (const change of adjustments) {
    if (change.kind === "serve") {
      const from = serve.get(change.groupId);

      if (from === undefined) {
        problems.push("That serving time is no longer on this agenda.");
        continue;
      }

      serve.set(change.groupId, change.serveAt);
      movedGroups.add(change.groupId);

      for (const step of stepsOf(day)) {
        const at = start.get(step.id);

        if (dishGroup.get(step.mealId) !== change.groupId || step.done || step.timer || at == null) continue;
        start.set(step.id, at + change.serveAt - from);
        moved.add(step.id);
        shifted.add(step.id);
      }

      continue;
    }

    const step = stepsOf(day).find((item) => item.id === change.taskId);

    if (!step) problems.push("That step is no longer on this agenda.");
    else if (step.done) problems.push(`“${step.title}” is already checked off, so its time stays.`);
    else if (step.timer)
      problems.push(
        `“${step.title}” has a timer, so its time stays. Extend the timer if it needs longer, or stop it first.`,
      );
    else {
      start.set(step.id, change.startAt);
      moved.add(step.id);
      shifted.delete(step.id);
    }
  }

  if (problems.length) return { ok: false, problems };

  const open = stepsOf(day);
  const later = new Map<string, StepTask[]>();

  for (const step of open) for (const id of step.after) later.set(id, [...(later.get(id) ?? []), step]);

  const fits = new Map<string, number | null>();

  // A serving move carries its meal's open steps along together. One that a timer had held in place through
  // an earlier move, or that comes before a step a timer holds now, would land too late for what follows it.
  // It starts at the latest time that still fits instead, which is where planDay would put it.
  const fit = (step: StepTask): number | null => {
    const known = fits.get(step.id);

    if (known !== undefined) return known;
    const at = start.get(step.id) ?? null;

    // Kept as it stands while the steps after it are settled, so links that loop end here.
    fits.set(step.id, at);
    const fitted = at !== null && shifted.has(step.id) ? Math.min(at, due(step) - span(step)) : at;

    fits.set(step.id, fitted);

    return fitted;
  };

  // When a step has to be over: its meal's serving time, or sooner for an open step that waits on it. An
  // untimed step in between takes its own time out of that.
  const due = (step: StepTask, seen: ReadonlySet<string> = new Set()): number =>
    (later.get(step.id) ?? []).reduce(
      (least, after) => {
        if (seen.has(after.id)) return least;
        const at = fit(after);

        if (at !== null) return after.done ? least : Math.min(least, at);

        return Math.min(least, due(after, new Set([...seen, after.id])) - span(after));
      },
      serve.get(dishGroup.get(step.mealId) ?? "") ?? Infinity,
    );

  const steps = open.map((step) => ({ ...step, startAt: fit(step) }));
  const byId = new Map(steps.map((step) => [step.id, step]));

  const groups = day.groups.map((group) => ({ ...group, serveAt: serve.get(group.id) ?? group.serveAt }));
  const groupOf = (step: StepTask) => groups.find((group) => group.id === dishGroup.get(step.mealId));
  const at = (minute: number) => instantOf(day.date, minute, day.timeZone);
  const nowMinute = localMinute(now, day.date, day.timeZone);
  // A countdown's deadline is a real instant; it only compares to the schedule on the cooking date itself.
  const live = nowMinute >= 0 && nowMinute < 1440;

  type Reached = { readonly before: StepTask; readonly gap: number };

  // An untimed step has no place of its own on the clock, so a step is also held by what comes before the
  // untimed steps it waits on. `gap` is the rest those untimed steps take in between, as planDay places them.
  const reach = (step: StepTask, gap = 0, seen: ReadonlySet<string> = new Set()): Reached[] =>
    step.after.flatMap((id) => {
      const before = byId.get(id);

      if (!before || seen.has(id)) return [];

      return [
        { before, gap },
        ...(before.startAt === null ? reach(before, gap + span(before), new Set([...seen, id])) : []),
      ];
    });

  // The rest that untimed steps after a step still take before its meal is served.
  const trail = (step: StepTask, seen: ReadonlySet<string> = new Set()): number =>
    (later.get(step.id) ?? []).reduce(
      (most, next) =>
        fit(next) !== null || seen.has(next.id)
          ? most
          : Math.max(most, span(next) + trail(next, new Set([...seen, next.id]))),
      0,
    );

  const needs = (step: StepTask, extra: number) =>
    `“${step.title}” ${extra ? "and the untimed steps after it need" : "needs"} ${span(step) + extra} minutes`;

  for (const step of steps) {
    const group = groupOf(step);

    if (!group) continue;
    const touched = moved.has(step.id);

    // A running countdown holds its meal whether or not its step was checked off.
    if (
      live &&
      step.timer &&
      running(step) &&
      movedGroups.has(group.id) &&
      step.timer.endsAt > at(group.serveAt)
    )
      problems.push(
        `${group.label} can’t move to ${clock(group.serveAt)}: the “${step.title}” timer runs until ${clock(localMinute(step.timer.endsAt, day.date, day.timeZone))}.`,
      );

    if (step.done || step.startAt === null) continue;

    if (touched && step.startAt < 0) early.set(group, [...(early.get(group) ?? []), step.title]);

    if (touched && step.startAt > 1439) problems.push(`“${step.title}” would start after the day ends.`);

    const after = trail(step);

    if (
      (touched || movedGroups.has(group.id)) &&
      !step.timer &&
      step.startAt + span(step) + after > group.serveAt
    )
      problems.push(
        `${needs(step, after)}, so ${group.label.toLowerCase()} can be no earlier than ${clock(step.startAt + span(step) + after)}.`,
      );

    for (const { before, gap } of reach(step)) {
      if (!(touched || moved.has(before.id))) continue;

      if (live && before.timer && running(before) && before.timer.endsAt > at(step.startAt))
        problems.push(
          `“${step.title}” can’t start at ${clock(step.startAt)}: the “${before.title}” timer runs until ${clock(localMinute(before.timer.endsAt, day.date, day.timeZone))}.`,
        );
      else if (
        !before.done &&
        !before.timer &&
        before.startAt !== null &&
        before.startAt + span(before) + gap > step.startAt
      )
        problems.push(
          `${needs(before, gap)} before “${step.title}”, which would start at ${clock(step.startAt)}.`,
        );
    }
  }

  problems.push(...tooEarly(early));

  const next: CookingDay = {
    ...day,
    groups,
    tasks: day.tasks.map((task) => (task.kind === "step" ? (byId.get(task.id) ?? task) : task)),
  };

  // While the day is under way, a target also has to leave room for the work that is still open.
  for (const ready of earliestServe(next, now) ?? []) {
    const group = groups.find((item) => item.id === ready.groupId);

    if (!group || !movedGroups.has(group.id) || !ready.remaining || ready.minute <= group.serveAt) continue;
    problems.push(
      `${group.label} at ${clock(group.serveAt)} can’t be met: ${ready.remaining} unfinished step${ready.remaining === 1 ? "" : "s"}${ready.last ? `, ending with “${ready.last.title}”,` : ""} need until at least ${clock(ready.minute)}. Check off anything already done, or choose ${clock(ready.minute)} or later.`,
    );
  }

  if (problems.length) return { ok: false, problems: [...new Set(problems)] };

  return { ok: true, day: next, changed: [...moved] };
}

/**
 * Why a new draft cannot replace the saved day as it stands: it would drop a step whose countdown is live, or
 * hand a task's check or countdown to another dish by reusing its ID. Each needs the cook's explicit answer
 * first: stop the timer, keep the step, or give the new task its own ID.
 */
export function progressProblems(day: CookingDay, draft: CookingDayDraft): string[] {
  const next = new Map(draft.tasks.map((task) => [task.id, task]));

  return day.tasks.flatMap((task) => {
    const timer = task.kind === "step" ? task.timer : null;
    const kept = next.get(task.id);

    if (kept && kept.mealId !== task.mealId && (task.done || timer))
      return [
        `“${kept.title}” reuses the ID of “${task.title}”, which belongs to another dish and ${timer ? "has a timer" : "is checked off"}. Give it its own ID.`,
      ];

    if (timer && kept?.kind !== "step")
      return [
        timer.status === "running"
          ? `“${task.title}” has a timer running, so it can’t be removed from the agenda. Cancel the timer first, or keep the step.`
          : `“${task.title}” has a timer that ended and was not dismissed, so it can’t be removed from the agenda. Dismiss the timer first, or keep the step.`,
      ];

    return [];
  });
}

/** Default serving targets for the planner's meal slots. */
export const slotTargets = { Breakfast: 510, Lunch: 750, Dinner: 1110 } as const;

type PlannedMeal = {
  readonly id: string;
  readonly revision?: string | undefined;
  readonly slot: keyof typeof slotTargets;
  readonly scale: number;
  readonly note: string;
  readonly recipe?:
    | {
        readonly title: string;
        readonly instructions: readonly string[];
        readonly ingredients: readonly {
          readonly name: string;
          readonly quantity: number;
          readonly unit: string;
        }[];
      }
    | null
    | undefined;
};

/** A dish's name on the agenda: its recipe title, or the first line of a note-only meal. */
export const dishTitle = (meal: Pick<PlannedMeal, "recipe" | "note">) =>
  (meal.recipe?.title ?? meal.note.trim().split("\n")[0] ?? "").trim().slice(0, 150) || "Meal";

/** A saved day as a draft: its schedule without progress, with every scheduled start kept as a pinned start. */
export function draftOf(day: CookingDay): CookingDayDraft {
  return {
    timeZone: day.timeZone,
    groups: day.groups,
    dishes: day.dishes.map(({ status: _status, ...dish }) => dish),
    tasks: day.tasks.map((task): CookingDayDraft["tasks"][number] => {
      if (task.kind === "prep") {
        const { done: _done, doneAt: _doneAt, ...prep } = task;

        return prep;
      }

      const { done: _done, doneAt: _doneAt, timer: _timer, timedOutAt: _timedOutAt, ...step } = task;

      return step;
    }),
  };
}

/**
 * Adds meals to a draft with the checklist Hearth can make by itself: one untimed step per instruction of the
 * meal's own recipe, in order, with the meal's scaled ingredients on the first step. A note-only meal is
 * listed without steps, and a meal already in the draft is left alone.
 */
export function withMeals(
  draft: CookingDayDraft,
  meals: readonly PlannedMeal[],
  serveAt: Readonly<Record<string, number>> = {},
): CookingDayDraft {
  const added = meals.filter((meal) => !draft.dishes.some((dish) => dish.mealId === meal.id));
  const groupId = (meal: PlannedMeal) => meal.slot.toLowerCase();

  return {
    timeZone: draft.timeZone,
    groups: [
      ...draft.groups,
      ...(["Breakfast", "Lunch", "Dinner"] as const).flatMap((slot) =>
        added.some((meal) => meal.slot === slot) &&
        !draft.groups.some((group) => group.id === slot.toLowerCase())
          ? [{ id: slot.toLowerCase(), label: slot, serveAt: serveAt[slot] ?? slotTargets[slot] }]
          : [],
      ),
    ].toSorted((a, b) => a.serveAt - b.serveAt),
    dishes: [
      ...draft.dishes,
      ...added.map((meal) => ({
        mealId: meal.id,
        revision: meal.revision ?? "",
        title: dishTitle(meal),
        groupId: groupId(meal),
      })),
    ],
    tasks: [
      ...draft.tasks,
      ...added.flatMap((meal) =>
        (meal.recipe?.instructions ?? []).map((text, index) => ({
          kind: "step" as const,
          id: `${meal.id}:${index + 1}`,
          mealId: meal.id,
          title: stepTitle(text),
          detail: text.slice(0, 4000),
          steps: [index + 1],
          quantities:
            index === 0
              ? (meal.recipe?.ingredients ?? [])
                  .slice(0, 40)
                  .map((item) =>
                    `${quantity(item.quantity * meal.scale)} ${item.unit === "each" ? "" : `${item.unit} `}${item.name}`.slice(
                      0,
                      200,
                    ),
                  )
              : [],
          minutes: null,
          after: index ? [`${meal.id}:${index}`] : [],
          attention: "hands-on" as const,
        })),
      ),
    ],
  };
}

/** The basic agenda for the chosen meals of a day, before any agent has drafted a schedule. */
export const basicDraft = (
  timeZone: string,
  meals: readonly PlannedMeal[],
  serveAt: Readonly<Record<string, number>> = {},
) => withMeals({ timeZone, groups: [], dishes: [], tasks: [] }, meals, serveAt);

/**
 * Brings a saved day in line with the meal plan: an edited meal keeps its steps at the meal's new revision, a
 * meal no longer planned that day loses its steps, and a newly planned meal gets a basic checklist. Null when
 * nothing planned would remain.
 */
export function reconcileDraft(day: CookingDay, meals: readonly PlannedMeal[]): CookingDayDraft | null {
  const base = draftOf(day);

  const dishes = base.dishes.flatMap((dish) => {
    const meal = meals.find((item) => item.id === dish.mealId);

    return meal ? [{ ...dish, revision: meal.revision ?? dish.revision }] : [];
  });

  const kept = base.tasks.filter((task) => dishes.some((dish) => dish.mealId === task.mealId));
  const ids = new Set(kept.map((task) => task.id));

  const build = (unpin: ReadonlySet<string>) => {
    const draft = withMeals(
      {
        timeZone: base.timeZone,
        groups: base.groups,
        dishes,
        tasks: kept.map((task) =>
          task.kind === "prep"
            ? { ...task, neededBy: task.neededBy != null && ids.has(task.neededBy) ? task.neededBy : null }
            : {
                ...task,
                after: task.after.filter((id) => ids.has(id)),
                startAt: unpin.has(task.id) ? null : (task.startAt ?? null),
              },
        ),
      },
      meals,
    );

    return {
      ...draft,
      groups: draft.groups.filter((group) => draft.dishes.some((d) => d.groupId === group.id)),
    };
  };

  const draft = build(new Set());

  if (!draft.dishes.length) return null;

  if (planDay(draft).ok) return draft;

  // A checked step, or one held by its timer, stayed put while its meal moved earlier and no longer fits its
  // old start; let it float. If the saved starts still contradict each other, every step is placed afresh.
  const floating = build(
    new Set(
      day.tasks
        .filter((task) => task.done || (task.kind === "step" && task.timer !== null))
        .map((task) => task.id),
    ),
  );

  return planDay(floating).ok ? floating : build(ids);
}

/** A short row title from recipe prose: its first sentence, trimmed to fit one line. */
function stepTitle(text: string) {
  const sentence = text
    .trim()
    .split(/(?<=[.!?])\s/u)[0]
    .replace(/[.!?]+$/u, "");

  return (sentence.length > 70 ? `${sentence.slice(0, 69).trimEnd()}…` : sentence) || "Step";
}

type Agenda = Pick<CookingDay, "tasks" | "groups" | "dishes">;

/**
 * Steps top to bottom with the moment each is listed at. A step is never above one it waits on: an untimed
 * step sits just before the first step that waits on it, or before its serving time when none does, and a
 * timed step whose prerequisite is listed later moves down with it.
 */
function placed(day: Agenda) {
  const steps = stepsOf(day);
  const ids = new Set(steps.map((step) => step.id));
  const later = new Map<string, StepTask[]>();
  const keys = new Map<string, number>();

  for (const step of steps) for (const id of step.after) later.set(id, [...(later.get(id) ?? []), step]);

  const serve = new Map(
    day.dishes.map((dish) => [
      dish.mealId,
      day.groups.find((group) => group.id === dish.groupId)?.serveAt ?? 1439,
    ]),
  );

  const keyOf = (step: StepTask, seen: ReadonlySet<string>): number => {
    const known = keys.get(step.id);

    if (known !== undefined) return known;
    const fallback = (serve.get(step.mealId) ?? 1439) - 0.5;

    if (step.startAt !== null || seen.has(step.id)) return step.startAt ?? fallback;

    const key = (later.get(step.id) ?? []).reduce(
      (earliest, next) => Math.min(earliest, keyOf(next, new Set([...seen, step.id])) - 0.001),
      fallback,
    );

    keys.set(step.id, key);

    return key;
  };

  const waiting = steps
    .map((step, index) => ({ step, index, key: keyOf(step, new Set()) }))
    .toSorted((a, b) => a.key - b.key || a.index - b.index);

  const listed = new Set<string>();
  const order: { readonly step: StepTask; readonly at: number }[] = [];

  while (waiting.length) {
    // The earliest step whose prerequisites are all listed; a loop, which saved days never hold, falls back.
    const ready = waiting.findIndex(({ step }) => step.after.every((id) => listed.has(id) || !ids.has(id)));
    const [entry] = waiting.splice(Math.max(ready, 0), 1);

    listed.add(entry.step.id);
    order.push({ step: entry.step, at: Math.max(entry.key, order.at(-1)?.at ?? entry.key) });
  }

  return order;
}

/** Steps in the order the agenda lists them: by start, and never before a step they wait on. */
export const agendaOrder = (day: Agenda): StepTask[] => placed(day).map((entry) => entry.step);

/** One line of the agenda: a step, or the moment a meal is served. */
export type AgendaLine = { readonly step: StepTask } | { readonly group: CookingGroup };

/**
 * The agenda top to bottom, for the whole day or one serving group: its steps in `agendaOrder`, and each
 * meal's serving line after everything that leads up to it.
 */
export function agendaLines(day: Agenda, groupId?: string): AgendaLine[] {
  const groupOf = new Map(day.dishes.map((dish) => [dish.mealId, dish.groupId]));

  const steps = placed(day).filter(
    ({ step }) => groupId === undefined || groupOf.get(step.mealId) === groupId,
  );

  const serving = day.groups
    .filter((group) => groupId === undefined || group.id === groupId)
    .map((group) => ({
      group,
      at: steps.reduce(
        (latest, { step, at }) => (groupOf.get(step.mealId) === group.id ? Math.max(latest, at) : latest),
        group.serveAt + 0.25,
      ),
    }));

  return [...steps, ...serving]
    .map((line, index) => ({ line, index }))
    .toSorted((a, b) => a.line.at - b.line.at || a.index - b.index)
    .map(({ line }) => ("step" in line ? { step: line.step } : { group: line.group }));
}

/** Prep and steps that must be finished before a step, and are not. */
export function blockersOf(day: Pick<CookingDay, "tasks">, step: StepTask): CookingTask[] {
  return day.tasks.filter(
    (task) => !task.done && (task.kind === "prep" ? task.neededBy === step.id : step.after.includes(task.id)),
  );
}

/** How many tasks are done, counting each prep task and step once. */
export const progressOf = (day: Pick<CookingDay, "tasks">) => ({
  done: day.tasks.filter((task) => task.done).length,
  total: day.tasks.length,
});

/**
 * What an agent needs to judge the day without re-deriving it: the next step, unfinished prerequisites that
 * are due, running deadlines, whether each meal is still on time, and the latest moment each open step can
 * start, so a harness can wake itself to notice a step that nobody started.
 */
export function overviewOf(day: CookingDay, now: number) {
  const ordered = agendaOrder(day);
  const minute = localMinute(now, day.date, day.timeZone);
  const open = ordered.filter((step) => !step.done);
  const at = (value: number) => new Date(instantOf(day.date, value, day.timeZone)).toISOString();
  const ready = earliestServe(day, now);

  return {
    now: new Date(now).toISOString(),
    localTime: minute >= 0 && minute < 1440 ? clock(Math.floor(minute)) : null,
    progress: progressOf(day),
    nextTaskId: open[0]?.id ?? null,
    blockers: open
      .filter((step, index) => index === 0 || (step.startAt !== null && step.startAt <= minute))
      .flatMap((step) => {
        const waiting = blockersOf(day, step);

        return waiting.length
          ? [
              {
                taskId: step.id,
                title: step.title,
                waitingOn: waiting.map(({ id, title, kind }) => ({ id, title, kind })),
              },
            ]
          : [];
      }),
    deadlines: ordered.flatMap((step) =>
      step.timer
        ? [
            {
              taskId: step.id,
              title: step.title,
              timerId: step.timer.id,
              timerVersion: step.timer.version,
              status: step.timer.status,
              endsAt: new Date(step.timer.endsAt).toISOString(),
              endsAtLocal: clock(Math.floor(localMinute(step.timer.endsAt, day.date, day.timeZone))),
            },
          ]
        : [],
    ),
    forecast: day.groups.map((group) => {
      const earliest = ready?.find((item) => item.groupId === group.id);

      return {
        groupId: group.id,
        label: group.label,
        serveAt: group.serveAt,
        serveAtLocal: clock(group.serveAt),
        earliestLocal: earliest?.waiting ? clock(earliest.minute) : null,
        lateMinutes: earliest?.waiting ? Math.max(0, earliest.minute - group.serveAt) : 0,
      };
    }),
    // Every one of them: a harness plans its wake-ups for the whole day from one read.
    checkpoints: open.flatMap((step) =>
      step.startAt === null || step.timer
        ? []
        : [
            {
              taskId: step.id,
              title: step.title,
              latestStart: at(step.startAt),
              latestStartLocal: clock(step.startAt),
              overdue: step.startAt < minute,
            },
          ],
    ),
  };
}
