import { DateTime, Hash, Option, Schema } from "effect";
import {
  addDays,
  DateSchema,
  IdSchema,
  NameSchema,
  nonblank,
  quantity,
  recipeLimits,
  type CalendarDate,
  type SavedMealSchema,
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
  id: IdSchema.annotate({
    description: "Stable task ID. Reuse it only for the same dish to keep its progress.",
  }),
  mealId: IdSchema,
  title: NameSchema,
  detail: Schema.String.check(Schema.isMaxLength(recipeLimits.instructionLength)).annotate({
    description: "What to do, with the quantities already scaled for this meal.",
  }),
  steps: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: recipeLimits.instructions })))
    .check(Schema.isMaxLength(20))
    .annotate({ description: "1-based positions of the meal recipe's instructions this task covers." }),
  quantities: Schema.Array(Schema.String.check(nonblank, Schema.isMaxLength(200)))
    .check(Schema.isMaxLength(recipeLimits.ingredients))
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

/** The most serving times, dishes and tasks one agenda holds. */
export const dayLimits = { groups: 12, dishes: 30, tasks: 300 } as const;

/** A whole cooking day to validate and schedule. */
export const CookingDayDraftSchema = Schema.Struct({
  timeZone: TimeZoneSchema,
  groups: Schema.Array(CookingGroupSchema).check(Schema.isBetweenLength(1, dayLimits.groups)),
  dishes: Schema.Array(CookingDishDraftSchema).check(Schema.isBetweenLength(1, dayLimits.dishes)),
  tasks: Schema.Array(CookingTaskDraftSchema).check(Schema.isMaxLength(dayLimits.tasks)),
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

/** A caller-chosen ID that makes a repeated write apply once. */
export const RequestIdSchema = Schema.String.check(Schema.isBetweenLength(8, 100)).annotate({
  description:
    "Stable ID for this change, 8 to 100 characters, such as a UUID. Resend the same ID after a lost response; it applies once.",
});

/** Older callers omitted the dish and could only pin it from the first server read. */
export const CookingTaskRequestSchema = Schema.Struct({
  requestId: RequestIdSchema,
  mealId: Schema.optionalKey(
    IdSchema.annotate({
      description:
        "Send the task's mealId as last read, including on every retry. A different dish is refused.",
    }),
  ),
  action: CookingActionSchema,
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

type TaskDraft = CookingDayDraft["tasks"][number];

// Indices address the original snapshot. A pass over order (or its reverse) can read a neighbour's
// computed value directly, without another ID lookup or a substitute for a missing dependency.
type LinkedStep<T extends TaskDraft> = {
  readonly step: Extract<T, { kind: "step" }>;
  readonly index: number;
  readonly group: CookingGroup;
  readonly groupIndex: number;
  readonly before: LinkedStep<T>[];
  readonly later: LinkedStep<T>[];
  readonly prerequisites: Set<T>;
};

type Links<T extends TaskDraft> = {
  readonly ok: true;
  readonly steps: readonly LinkedStep<T>[];
  readonly order: readonly LinkedStep<T>[];
  readonly byId: ReadonlyMap<string, LinkedStep<T>>;
};

/** Every reason an agenda cannot be scheduled or saved. */
export type InvalidAgenda = { readonly ok: false; readonly problems: readonly string[] };

type Agenda = Links<CookingTask> & { readonly day: CookingDay };

type Planned = {
  readonly groups: readonly CookingGroup[];
  readonly dishes: readonly (typeof CookingDishDraftSchema.Type)[];
  readonly tasks: readonly (typeof CookingPlanSchema.Type)[];
  readonly flags: readonly ScheduleFlag[];
};

/** A schedule Hearth accepted, or every reason it could not. */
export type PlanResult = ({ readonly ok: true } & Planned) | InvalidAgenda;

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

function resolveAgenda<T extends TaskDraft>(
  draft: Pick<CookingDayDraft, "groups" | "dishes"> & { readonly tasks: readonly T[] },
): Links<T> | InvalidAgenda {
  const problems: string[] = [];
  const groups = new Map(draft.groups.map((group, groupIndex) => [group.id, { group, groupIndex }]));
  const dishes = new Map(draft.dishes.map((dish) => [dish.mealId, groups.get(dish.groupId)]));
  const byId = new Map<string, LinkedStep<T>>();

  if (groups.size !== draft.groups.length) problems.push("Give each serving group its own ID.");

  if (dishes.size !== draft.dishes.length) problems.push("List each planned meal once.");

  if (new Set(draft.tasks.map((task) => task.id)).size !== draft.tasks.length)
    problems.push("Give each task its own ID.");

  for (const dish of draft.dishes)
    if (!groups.has(dish.groupId))
      problems.push(`“${dish.title}” is in serving group ${dish.groupId}, which this day does not have.`);

  for (const [index, task] of draft.tasks.entries()) {
    const serving = dishes.get(task.mealId);

    if (!dishes.has(task.mealId)) problems.push(`“${task.title}” belongs to a meal this day does not list.`);
    else if (serving && isStep(task))
      byId.set(task.id, { step: task, index, ...serving, before: [], later: [], prerequisites: new Set() });
  }

  if (problems.length) return { ok: false, problems };

  for (const task of draft.tasks) {
    if (task.kind !== "prep" || task.neededBy == null) continue;
    const target = byId.get(task.neededBy);

    if (target) target.prerequisites.add(task);
    else problems.push(`“${task.title}” is needed by a step this day does not have.`);
  }

  const steps = [...byId.values()];

  for (const node of steps) {
    const task = node.step;

    for (const id of new Set(task.after)) {
      const before = byId.get(id);

      if (!before) {
        problems.push(`“${task.title}” comes after a step this day does not have.`);
      } else if (before.group !== node.group) {
        problems.push(
          `“${task.title}” comes after “${before.step.title}”, which is served at another time. Link steps within one serving group.`,
        );
      } else {
        node.before.push(before);
        before.later.push(node);
        node.prerequisites.add(before.step);
      }
    }
  }

  if (problems.length) return { ok: false, problems };

  // Only a back edge closes a loop. Other steps leading into it are not part of the loop.
  const order: LinkedStep<T>[] = [];
  const visited = new Set<LinkedStep<T>>();
  const path: LinkedStep<T>[] = [];

  const visit = (node: LinkedStep<T>) => {
    if (visited.has(node) || problems.length) return;
    const start = path.indexOf(node);

    if (start >= 0) {
      const titles = path.slice(start).map(({ step }) => `“${step.title}”`);
      problems.push(`These steps wait on each other in a loop: ${titles.join(", ")}.`);

      return;
    }

    path.push(node);

    for (const before of node.before) visit(before);
    path.pop();
    visited.add(node);
    order.push(node);
  };

  for (const node of steps) visit(node);

  return problems.length ? { ok: false, problems } : { ok: true, steps, order, byId };
}

/** Keeps the resolved steps and their progress together for one saved snapshot only. */
export function resolveDay(day: CookingDay): Agenda | InvalidAgenda {
  const links = resolveAgenda(day);

  return links.ok ? { ...links, day } : links;
}

// A serving move can pull a step earlier to fit. An explicit start is a pin and cannot slide.
type MovedStart = { readonly at: number; readonly shifted: boolean };

// A step with no clock time still has a latest possible start. Carry that bound back through every
// unfinished rest, whether the deadline came from a serving time, a pinned draft or a single move.
function placeSteps(
  { order }: Links<TaskDraft>,
  groups: readonly CookingGroup[],
  day: CookingDay | undefined,
  move?: {
    moved: ReadonlyMap<string, MovedStart>;
    movedGroups: ReadonlySet<string>;
  },
) {
  const problems: string[] = [];
  const early = new Map<CookingGroup, string[]>();

  const completed = new Map(
    stepsOf(day ?? { tasks: [] })
      .filter((step) => step.done)
      .map((step) => [step.id, step]),
  );

  const placed: { start: number | null; anchor: number | null; trail: number; affected: boolean }[] = [];

  for (const { step, index, groupIndex, later } of order.toReversed()) {
    const group = groups[groupIndex];
    const done = completed.get(step.id);

    if (done) {
      const start = step.startAt ?? (step.minutes === null ? null : done.startAt);
      placed[index] = { start, anchor: null, trail: 0, affected: false };
      continue;
    }

    let limit = group.serveAt;
    let title = `${group.label.toLowerCase()} at ${clock(group.serveAt)}`;
    let affected = !move || move.movedGroups.has(group.id);
    let rest = 0;

    for (const next of later) {
      const successor = placed[next.index];

      if (successor.anchor === null) continue;

      if (successor.anchor < limit) {
        limit = successor.anchor;
        title = `“${next.step.title}”`;
        affected = successor.affected;
      } else if (successor.anchor === limit) affected ||= successor.affected;

      if (successor.start === null) rest = Math.max(rest, successor.trail + span(next.step));
    }

    const latest = limit - span(step);
    const requested = move?.moved.get(step.id);

    const start = requested?.shifted
      ? Math.min(requested.at, latest)
      : (requested?.at ?? step.startAt ?? (move || step.minutes === null ? null : latest));

    if (!move && start !== null && start > latest)
      problems.push(
        `“${step.title}” needs ${span(step)} minutes before ${title}, so it can start no later than ${clock(latest)}.`,
      );

    // Only an untimed step passes its successor's deadline back. An unrelated move must not have
    // to repair a previously saved schedule on another path.
    const anchor = start ?? latest;

    if (move && start !== null) affected = requested !== undefined;
    placed[index] = { start, anchor, trail: rest, affected };

    if (affected && anchor < 0) early.set(group, [step.title, ...(early.get(group) ?? [])]);
  }

  problems.push(...tooEarly(early, move ? "" : " Serve later or move early work to prep."));

  return { placed, problems };
}

/** Schedules a draft backward from its serving targets, retaining checks from the saved day by task ID. */
export function planDay(draft: CookingDayDraft, day: CookingDay | undefined): PlanResult {
  const links = resolveAgenda(draft);

  if (!links.ok) return links;
  const { placed, problems } = placeSteps(links, draft.groups, day);

  if (problems.length) return { ok: false, problems };

  const planned = draft.tasks.map((task, index) =>
    task.kind === "prep"
      ? { ...task, neededBy: task.neededBy ?? null }
      : {
          ...task,
          bufferMinutes: task.bufferMinutes ?? 0,
          ovenF: task.ovenF ?? null,
          timerMinutes: task.timerMinutes ?? null,
          startAt: placed[index].start,
        },
  );

  // Apply sends the whole scheduled task list in one D1 binding, limited to 2 MB.
  if (new TextEncoder().encode(JSON.stringify(planned)).length > 2_000_000)
    return {
      ok: false,
      problems: [
        "The steps are too large to save together. Choose fewer dishes or shorten the instructions.",
      ],
    };

  return {
    ok: true,
    groups: draft.groups,
    dishes: draft.dishes,
    tasks: planned,
    flags: scheduleFlags(planned.filter(isStep)),
  };
}

/** A changed draft with a start for every step that can have one, or every reason it cannot be saved. */
export type FitResult = { readonly ok: true; readonly draft: CookingDayDraft } | InvalidAgenda;

/**
 * Makes room for a cook's change: every open step keeps its start unless what follows no longer leaves it
 * enough time, and then it starts earlier. A step with a duration and no start gets the latest one that
 * works. `pinned` names a step whose start the cook chose, which is refused rather than moved. Checked steps
 * stay where they are.
 */
export function fitDraft(draft: CookingDayDraft, day: CookingDay, pinned?: string): FitResult {
  const links = resolveAgenda(draft);

  if (!links.ok) return links;
  const moved = new Map<string, MovedStart>();

  for (const { step } of links.steps)
    if (step.startAt != null || step.minutes !== null)
      moved.set(step.id, { at: step.startAt ?? Infinity, shifted: step.id !== pinned });

  const { placed } = placeSteps(links, draft.groups, day, {
    moved,
    movedGroups: new Set(draft.groups.map((group) => group.id)),
  });

  const fitted = {
    ...draft,
    tasks: draft.tasks.map((task, index) =>
      task.kind === "step" ? { ...task, startAt: placed[index].start } : task,
    ),
  };

  const plan = planDay(fitted, day);
  const problems = [...(plan.ok ? [] : plan.problems), ...progressProblems(day, fitted)];

  return problems.length ? { ok: false, problems } : { ok: true, draft: fitted };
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
function earliestServe({ day, steps, order }: Agenda, now: number) {
  const minute = localMinute(now, day.date, day.timeZone);

  if (minute < 0 || minute >= 1440) return null;

  const finish: number[] = [];

  for (const { step, index, before } of order) {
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
      : before.reduce((latest, item) => Math.max(latest, finish[item.index]), minute);

    finish[index] =
      wait !== null ? Math.max(ready, wait) + step.bufferMinutes : step.done ? ready : ready + span(step);
  }

  return day.groups.map((group, groupIndex) => {
    const waiting = steps.filter((node) => node.group === group && (!node.step.done || running(node.step)));

    const last = waiting.reduce<{ minute: number; step: StepTask | undefined }>(
      (latest, { step, index }) => {
        const end = finish[index];

        return end > latest.minute ? { minute: end, step } : latest;
      },
      { minute, step: undefined },
    );

    return {
      groupIndex,
      minute: Math.ceil(last.minute),
      remaining: waiting.filter(({ step }) => !step.done).length,
      waiting: waiting.length,
      last: last.step,
    };
  });
}

/** A day with its adjustments applied, or every reason they cannot be. */
export type AdjustResult =
  | { readonly ok: true; readonly day: CookingDay; readonly changed: readonly string[] }
  | InvalidAgenda;

/**
 * Moves serving targets and single steps on a saved day. A moved target shifts only its own unfinished steps;
 * checked steps, steps with a timer, other groups and prep stay where they are, and a step with a timer cannot
 * be moved by hand either. A shifted step that would land too late for what follows it starts earlier instead.
 * Nothing is shortened: a move that leaves too little time for a step is refused with the reason.
 */
export function adjustDay(
  agenda: Agenda,
  adjustments: readonly CookingAdjustment[],
  now: number,
): AdjustResult {
  const { day, steps, order } = agenda;
  const problems: string[] = [];
  const groups = day.groups.map((group) => ({ ...group }));
  const moved = new Map<string, MovedStart>();
  const movedGroups = new Set<string>();

  for (const change of adjustments) {
    if (change.kind === "serve") {
      const group = groups.find((item) => item.id === change.groupId);

      if (!group) {
        problems.push("That serving time is no longer on this agenda.");
        continue;
      }

      const delta = change.serveAt - group.serveAt;
      group.serveAt = change.serveAt;
      movedGroups.add(change.groupId);

      for (const { step, groupIndex } of steps) {
        const at = moved.get(step.id)?.at ?? step.startAt;

        if (groups[groupIndex] !== group || step.done || step.timer || at === null) continue;
        moved.set(step.id, { at: at + delta, shifted: true });
      }

      continue;
    }

    const node = agenda.byId.get(change.taskId);

    if (!node) {
      problems.push("That step is no longer on this agenda.");
      continue;
    }

    const { step } = node;

    if (step.done) problems.push(`“${step.title}” is already checked off, so its time stays.`);
    else if (step.timer)
      problems.push(
        `“${step.title}” has a timer, so its time stays. Extend the timer if it needs longer, or stop it first.`,
      );
    else moved.set(step.id, { at: change.startAt, shifted: false });
  }

  if (problems.length) return { ok: false, problems };

  const { placed, problems: placement } = placeSteps(agenda, groups, day, { moved, movedGroups });

  const at = (minute: number) => instantOf(day.date, minute, day.timeZone);
  const nowMinute = localMinute(now, day.date, day.timeZone);
  // A countdown's deadline is a real instant; it only compares to the schedule on the cooking date itself.
  const live = nowMinute >= 0 && nowMinute < 1440;

  // Multiple untimed paths can lead back to the same step. Only the longest rest binds.
  const reach: Map<LinkedStep<CookingTask>, number>[] = [];

  for (const { index, before } of order) {
    const gaps = new Map<LinkedStep<CookingTask>, number>();

    for (const previous of before) {
      const { start, anchor } = placed[previous.index];

      if (previous.step.timer || start !== null) gaps.set(previous, gaps.get(previous) ?? 0);

      if (anchor !== null && start === null)
        for (const [source, gap] of reach[previous.index])
          gaps.set(source, Math.max(gaps.get(source) ?? 0, gap + span(previous.step)));
    }

    reach[index] = gaps;
  }

  const needs = (step: StepTask, extra: number) =>
    `“${step.title}” ${extra ? "and the untimed steps after it need" : "needs"} ${span(step) + extra} minutes`;

  const checkTimer = (step: StepTask, rest: number, target: number, move: string) => {
    if (!live || step.timer?.status !== "running") return;
    const deadline = at(target);
    const end = step.timer.endsAt;

    if (end > deadline)
      problems.push(
        `${move} ${clock(target)}: the “${step.title}” timer runs until ${clock(localMinute(end, day.date, day.timeZone))}.`,
      );
    else if (end + rest * 60_000 > deadline)
      problems.push(
        `${move} ${clock(target)}: allow ${rest} minutes of rest after the “${step.title}” timer ends.`,
      );
  };

  for (const { step, index, groupIndex } of steps) {
    const group = groups[groupIndex];
    const { start: startAt, trail: after } = placed[index];
    const touched = moved.has(step.id);

    // A running countdown holds its meal whether or not its step was checked off.
    if (movedGroups.has(group.id))
      checkTimer(step, step.bufferMinutes, group.serveAt, `${group.label} can’t move to`);

    if (step.done || startAt === null) continue;

    if (touched && startAt > 1439) problems.push(`“${step.title}” would start after the day ends.`);

    if ((touched || movedGroups.has(group.id)) && !step.timer && startAt + span(step) + after > group.serveAt)
      problems.push(
        `${needs(step, after)}, so ${group.label.toLowerCase()} can be no earlier than ${clock(startAt + span(step) + after)}.`,
      );

    for (const [source, gap] of reach[index]) {
      const before = source.step;
      const from = placed[source.index].start;

      if (!(touched || moved.has(before.id))) continue;

      if (before.timer)
        checkTimer(before, before.bufferMinutes + gap, startAt, `“${step.title}” can’t start at`);
      else if (!before.done && from !== null && from + span(before) + gap > startAt)
        problems.push(
          `${needs(before, gap)} before “${step.title}”, which would start at ${clock(startAt)}.`,
        );
    }
  }

  problems.push(...placement);

  const next: CookingDay = {
    ...day,
    groups,
    tasks: day.tasks.map((task, index) =>
      task.kind === "step" ? { ...task, startAt: placed[index].start } : task,
    ),
  };

  // While the day is under way, a target also has to leave room for the work that is still open.
  for (const ready of earliestServe(agenda, now) ?? []) {
    const group = groups[ready.groupIndex];

    if (!movedGroups.has(group.id) || !ready.remaining || ready.minute <= group.serveAt) continue;
    problems.push(
      `${group.label} at ${clock(group.serveAt)} can’t be met: ${ready.remaining} unfinished step${ready.remaining === 1 ? "" : "s"}${ready.last ? `, ending with “${ready.last.title}”,` : ""} need until at least ${clock(ready.minute)}. Check off anything already done, or choose ${clock(ready.minute)} or later.`,
    );
  }

  if (problems.length) return { ok: false, problems: [...new Set(problems)] };

  return { ok: true, day: next, changed: [...moved.keys()] };
}

/**
 * Why a new draft cannot replace the saved day as it stands: it would drop a step whose countdown is live, or
 * hand a task's saved or in-flight progress to another dish. Each needs the cook's explicit answer
 * first: stop the timer, keep the step, or give the new task its own ID.
 */
export function progressProblems(day: CookingDay, draft: CookingDayDraft): string[] {
  const next = new Map(draft.tasks.map((task) => [task.id, task]));

  return day.tasks.flatMap((task) => {
    const timer = task.kind === "step" ? task.timer : null;
    const kept = next.get(task.id);

    if (kept && kept.mealId !== task.mealId)
      return [
        `“${kept.title}” reuses the ID of “${task.title}”, which belongs to another dish. Give it its own ID.`,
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

type PlannedMeal = typeof SavedMealSchema.Type;

type Checklist = CookingDayDraft | { readonly error: string };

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
function withMeals(
  base: CookingDayDraft,
  meals: readonly PlannedMeal[],
  serveAt: Readonly<Record<string, number>>,
  day?: CookingDay,
): Checklist {
  if (!meals.length) return { error: "Choose at least one dish for the cooking agenda." };

  if (meals.length > dayLimits.dishes)
    return {
      error: `An agenda can hold up to ${dayLimits.dishes} dishes. Choose fewer dishes for this day.`,
    };

  const dishes = [...base.dishes];
  const tasks = [...base.tasks];
  // Reserve even removed tasks: a new dish must never inherit an old task's progress.
  const used = new Set(day?.tasks.map((task) => task.id));
  // How many of its recipe's steps still follow each new step.
  const remaining = new Map<string, number>();

  for (const meal of meals) {
    if (dishes.some((dish) => dish.mealId === meal.id)) continue;
    const { recipe } = meal;
    dishes.push({
      mealId: meal.id,
      revision: meal.revision,
      title: dishTitle(meal),
      groupId: meal.slot.toLowerCase(),
    });

    if (!recipe && meal.recipeId !== null)
      return { error: "A planned recipe is missing. Refresh the meal plan before updating the agenda." };

    if (!recipe) continue;

    if (tasks.length + recipe.instructions.length > dayLimits.tasks)
      return {
        error: `An agenda can hold up to ${dayLimits.tasks} steps. Choose fewer dishes for this day.`,
      };

    let previous: string | undefined;

    for (const [index, text] of recipe.instructions.entries()) {
      const preferred = `${meal.id}:${index + 1}`;
      let id = preferred;

      if (!Schema.is(IdSchema)(id) || used.has(id)) {
        const short = `step-${Hash.string(preferred)}`;
        id = short;

        for (let n = 2; used.has(id); n++) id = `${short}-${n}`;
      }

      used.add(id);
      remaining.set(id, recipe.instructions.length - index);
      tasks.push({
        kind: "step",
        id,
        mealId: meal.id,
        title: stepTitle(text),
        detail: text,
        steps: [index + 1],
        quantities:
          index === 0
            ? recipe.ingredients.map(
                (item) =>
                  `${quantity(item.quantity * meal.scale)} ${item.unit === "each" ? "" : `${item.unit} `}${item.name}`,
              )
            : [],
        minutes: null,
        after: previous ? [previous] : [],
        attention: "hands-on",
      });
      previous = id;
    }
  }

  const groups = base.groups.filter((group) => dishes.some((dish) => dish.groupId === group.id));

  for (const slot of ["Breakfast", "Lunch", "Dinner"] as const) {
    const id = slot.toLowerCase();

    if (dishes.some((dish) => dish.groupId === id) && !groups.some((group) => group.id === id))
      groups.push({ id, label: slot, serveAt: serveAt[slot] ?? slotTargets[slot] });
  }

  const draft = {
    timeZone: base.timeZone,
    dishes,
    // Untimed dishes interleave so that they finish together; the cook can reorder them afterwards.
    tasks: [
      ...base.tasks,
      ...tasks
        .slice(base.tasks.length)
        .toSorted((a, b) => (remaining.get(b.id) ?? 0) - (remaining.get(a.id) ?? 0)),
    ],
    groups: groups.sort((a, b) => a.serveAt - b.serveAt),
  };

  if (draft.groups.length > dayLimits.groups)
    return {
      error: `An agenda can hold up to ${dayLimits.groups} serving times. Combine dishes at one serving time.`,
    };

  if (!Schema.is(CookingDayDraftSchema)(draft))
    return { error: "Check the kitchen time zone and serving times before starting the agenda." };

  return draft;
}

/** The chosen meals' complete checklist or the reason it cannot be saved as one agenda. */
export function basicDraft(
  timeZone: string,
  meals: readonly PlannedMeal[],
  serveAt: Readonly<Record<string, number>> = {},
): Checklist {
  const draft = withMeals({ timeZone, groups: [], dishes: [], tasks: [] }, meals, serveAt);

  if ("error" in draft) return draft;
  const plan = planDay(draft, undefined);

  return plan.ok ? draft : { error: plan.problems.join(" ") };
}

/**
 * Brings a saved day in line with the meal plan: an edited meal keeps its steps at the meal's new revision, a
 * meal no longer planned that day loses its steps, and a newly planned meal gets a basic checklist. Null when
 * nothing planned would remain, or an error when the new agenda cannot be saved intact.
 */
export function reconcileDraft(day: CookingDay, meals: readonly PlannedMeal[]): Checklist | null {
  if (!meals.length) return null;
  const base = draftOf(day);

  const dishes = base.dishes.flatMap((dish) => {
    const meal = meals.find((item) => item.id === dish.mealId);

    return meal ? [{ ...dish, revision: meal.revision }] : [];
  });

  const kept = base.tasks.filter((task) => dishes.some((dish) => dish.mealId === task.mealId));
  const ids = new Set(kept.map((task) => task.id));

  const draft = withMeals(
    {
      timeZone: base.timeZone,
      groups: base.groups,
      dishes,
      tasks: kept.map((task) =>
        task.kind === "prep"
          ? { ...task, neededBy: task.neededBy != null && ids.has(task.neededBy) ? task.neededBy : null }
          : { ...task, after: task.after.filter((id) => ids.has(id)) },
      ),
    },
    meals,
    {},
    day,
  );

  if ("error" in draft) return draft;
  const held = progressProblems(day, draft);

  if (held.length) return { error: held.join(" ") };

  if (planDay(draft, day).ok) return draft;

  // A timer can hold a step in place while its meal moves earlier. Let it float if its old start no
  // longer fits. If the saved starts still contradict each other, place the open steps afresh.
  const unpin = (targets: ReadonlySet<string>) => ({
    ...draft,
    tasks: draft.tasks.map((task) =>
      task.kind === "step" && targets.has(task.id) ? { ...task, startAt: null } : task,
    ),
  });

  const floating = unpin(
    new Set(
      stepsOf(day)
        .filter((step) => !step.done && step.timer)
        .map((step) => step.id),
    ),
  );

  if (planDay(floating, day).ok) return floating;
  const fresh = unpin(ids);
  const plan = planDay(fresh, day);

  return plan.ok ? fresh : { error: plan.problems.join(" ") };
}

/** A short row title from recipe prose: its first sentence, trimmed to fit one line. */
function stepTitle(text: string) {
  const sentence = text
    .trim()
    .split(/(?<=[.!?])\s/u)[0]
    .replace(/[.!?]+$/u, "");

  return (sentence.length > 70 ? `${sentence.slice(0, 69).trimEnd()}…` : sentence) || "Step";
}

/**
 * Steps top to bottom with the moment each is listed at. A step is never above one it waits on: an untimed
 * step sits just before the first timed step that waits on it, or before its serving time when none does, and a
 * timed step whose prerequisite is listed later moves down with it. Steps with the same place keep saved order.
 */
function placed({ steps, order }: Agenda) {
  const keys: number[] = [];
  const pending: number[] = [];

  for (const { index, step, group, before, later } of order.toReversed()) {
    keys[index] =
      step.startAt ??
      later.reduce(
        (earliest, next) => Math.min(earliest, keys[next.index] - (next.step.startAt === null ? 0 : 0.001)),
        group.serveAt - 0.5,
      );
    pending[index] = before.length;
  }

  const ready = steps.filter(({ index }) => pending[index] === 0);
  const lines: { node: LinkedStep<CookingTask>; at: number }[] = [];

  while (ready.length) {
    ready.sort((a, b) => keys[a.index] - keys[b.index] || a.index - b.index);
    const [node] = ready.splice(0, 1);
    const key = keys[node.index];
    lines.push({ node, at: Math.max(key, lines.at(-1)?.at ?? key) });

    for (const next of node.later) if (--pending[next.index] === 0) ready.push(next);
  }

  return lines;
}

/** One line of the agenda: a step, or the moment a meal is served. */
export type AgendaLine = { readonly step: StepTask } | { readonly group: CookingGroup };

/**
 * The agenda top to bottom, for the whole day or one serving group: its steps in display order, and each
 * meal's serving line after everything that leads up to it.
 */
export function agendaLines(agenda: Agenda, groupId?: string): AgendaLine[] {
  const steps = placed(agenda).filter(({ node }) => groupId === undefined || node.group.id === groupId);

  const serving = agenda.day.groups
    .filter((group) => groupId === undefined || group.id === groupId)
    .map((group) => ({
      group,
      at: steps.reduce(
        (latest, { node, at }) => (node.group === group ? Math.max(latest, at) : latest),
        group.serveAt + 0.25,
      ),
    }));

  return [...steps, ...serving]
    .map((line, index) => ({ line, index }))
    .toSorted((a, b) => a.line.at - b.line.at || a.index - b.index)
    .map(({ line }) => ("node" in line ? { step: line.node.step } : { group: line.group }));
}

/** Unfinished prerequisites in saved order, for a selected step on this snapshot. */
export function blockersOf(agenda: Agenda, step: StepTask): CookingTask[] {
  const node = agenda.byId.get(step.id);

  return agenda.day.tasks.filter((task) => !task.done && node?.prerequisites.has(task));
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
export function overviewOf(agenda: Agenda, now: number) {
  const { day } = agenda;
  const ordered = placed(agenda).map(({ node }) => node.step);
  const minute = localMinute(now, day.date, day.timeZone);
  const open = ordered.filter((step) => !step.done);
  const at = (value: number) => new Date(instantOf(day.date, value, day.timeZone)).toISOString();
  const ready = earliestServe(agenda, now);

  return {
    now: new Date(now).toISOString(),
    localTime: minute >= 0 && minute < 1440 ? clock(Math.floor(minute)) : null,
    progress: progressOf(day),
    nextTaskId: open[0]?.id ?? null,
    blockers: open
      .filter((step, index) => index === 0 || (step.startAt !== null && step.startAt <= minute))
      .flatMap((step) => {
        const waiting = blockersOf(agenda, step);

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
    forecast: day.groups.map((group, index) => {
      const earliest = ready?.[index];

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
