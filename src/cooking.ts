import type { Storage, Statement } from "./storage";
import { Effect, Schema } from "effect";
import {
  adjustDay,
  asOf,
  clock,
  CookingAdjustmentsSchema,
  CookingDayDraftSchema,
  CookingDaySchema,
  CookingDishDraftSchema,
  CookingGroupSchema,
  CookingPlanSchema,
  localMinute,
  overviewOf,
  planDay,
  progressProblems,
  resolveDay,
  scheduleFlags,
  stepsOf,
  type CookingTaskRequestSchema,
  type CookingAdjustment,
  type CookingDay,
  type CookingDayDraft,
  type CookingEventType,
} from "./cooking-contract";
import { DateSchema, type CalendarDate } from "./domain";
import {
  Conflict,
  execute,
  RetryMiss,
  database,
  decodeStored,
  NotFound,
  StoredDataError,
  ValidationError,
} from "./storage";

const DayRow = Schema.Struct({
  id: Schema.String,
  date: DateSchema,
  timeZone: Schema.String,
  revision: Schema.String,
  sequence: Schema.Int,
  groups: Schema.fromJsonString(Schema.Array(CookingGroupSchema)),
  dishes: Schema.fromJsonString(Schema.Array(CookingDishDraftSchema)),
});

const decodeDayRow = decodeStored(Schema.NullOr(DayRow));

const decodeTaskRows = decodeStored(
  Schema.Array(
    Schema.Struct({
      plan: Schema.fromJsonString(CookingPlanSchema),
      doneAt: Schema.NullOr(Schema.Number),
      timedOutAt: Schema.NullOr(Schema.Number),
    }),
  ),
);

const decodeTimerRows = decodeStored(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      taskId: Schema.String,
      version: Schema.Int,
      startedAt: Schema.Number,
      endsAt: Schema.Number,
      status: Schema.Literals(["running", "ended"]),
    }),
  ),
);

const decodeMealRows = decodeStored(
  Schema.Array(Schema.Struct({ id: Schema.String, date: Schema.String, revision: Schema.String })),
);

const decodeDueTimers = decodeStored(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      dayId: Schema.String,
      taskId: Schema.String,
      version: Schema.Int,
      endsAt: Schema.Number,
    }),
  ),
);

const decodeDay = decodeStored(CookingDaySchema);

// True only inside the batch that wrote the event: the day's sequence has not moved past it yet.
const fresh =
  "EXISTS (SELECT 1 FROM cooking_events e JOIN cooking_days d ON d.id=e.day_id WHERE e.id=? AND e.seq=d.seq+1)";

const token = () => crypto.randomUUID().replaceAll("-", "");

/** A write as its sender identified it. */
type Sent = {
  readonly id: string;
  /** A digest of what the write asked for: the same ID with another digest is a different change. */
  readonly key: string;
  /** The MCP grant that sent it; null for the website. */
  readonly actor: string | null;
};

/**
 * A draft with every optional field written out and in one place, so a draft that spells out its defaults
 * reads the same as one that leaves them out.
 */
const spelled = (draft: CookingDayDraft) => ({
  ...draft,
  tasks: draft.tasks.map((task) => {
    if (task.kind === "prep") {
      const { neededBy = null, ...prep } = task;

      return { ...prep, neededBy };
    }

    const { bufferMinutes = 0, ovenF = null, timerMinutes = null, startAt = null, ...step } = task;

    return { ...step, bufferMinutes, ovenF, timerMinutes, startAt };
  }),
});

/** Identifies one write by its request ID and a digest of `asked`, everything it asked for as JSON text. */
const sent = Effect.fnUntraced(function* (id: string, actor: string | undefined, asked: string) {
  const digest = yield* Effect.promise(() =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(asked)),
  );

  return {
    id,
    actor: actor ?? null,
    key: Array.from(new Uint8Array(digest).slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    ),
  } satisfies Sent;
});

const decodeSeen = decodeStored(Schema.Array(Schema.Struct({ requestKey: Schema.NullOr(Schema.String) })));

/**
 * Keeps the request ID of a write that found its goal already true. It changed nothing and has no event, but
 * its ID is spent all the same: a resend is answered again, and another change under that ID is refused.
 */
const settleStatement = (db: Storage, day: CookingDay, request: Sent, now: number) =>
  db
    .prepare(
      `INSERT OR IGNORE INTO cooking_settled_requests(request_id,request_key,day_id,settled_at)
       SELECT ?1,?2,id,?3 FROM cooking_days WHERE id=?4 AND revision=?5
         AND NOT EXISTS (SELECT 1 FROM cooking_events WHERE request_id=?1)`,
    )
    .bind(request.id, request.key, now, day.id, day.revision);

type Change = {
  readonly dayId: string;
  readonly eventId: string;
  /** The write that asked for this change; null when a timer simply ran out. */
  readonly request: Sent | null;
  readonly type: CookingEventType;
  readonly taskId?: string | undefined;
  readonly timerId?: string | undefined;
  readonly timerVersion?: number | undefined;
  readonly endsAt?: number | undefined;
  readonly previousEndsAt?: number | undefined;
  readonly occurredAt: number;
  /** Extra columns the day row takes with this change, as `column=?` pairs. */
  readonly day?: Readonly<Record<"time_zone" | "groups" | "dishes", string>> | undefined;
};

/**
 * One atomic change to a day. The event row is written first and only when `guard` holds against the
 * current state and its request was never seen; every effect, the subscribers' outbox rows and the day's new
 * revision are conditional on that event, so they commit together or not at all.
 */
function changeStatements(
  db: Storage,
  change: Change,
  guard: { readonly sql: string; readonly binds: readonly (string | number | null)[] },
  effects: (freshSql: string, eventId: string) => readonly Statement[],
) {
  const set = Object.entries(change.day ?? {});

  return [
    db
      .prepare(
        `INSERT OR IGNORE INTO cooking_events(day_id,seq,id,request_id,request_key,actor,type,task_id,timer_id,
           timer_version,ends_at,previous_ends_at,revision,occurred_at)
         SELECT d.id,d.seq+1,?,?,?,?,?,?,?,?,?,?,?,? FROM cooking_days d
         WHERE d.id=? AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM cooking_events WHERE request_id=?))
           AND NOT EXISTS (SELECT 1 FROM cooking_settled_requests WHERE request_id=?)
           AND (${guard.sql})`,
      )
      .bind(
        change.eventId,
        change.request?.id ?? null,
        change.request?.key ?? null,
        change.request?.actor ?? null,
        change.type,
        change.taskId ?? null,
        change.timerId ?? null,
        change.timerVersion ?? null,
        change.endsAt ?? null,
        change.previousEndsAt ?? null,
        token(),
        change.occurredAt,
        change.dayId,
        change.request?.id ?? null,
        change.request?.id ?? null,
        change.request?.id ?? null,
        ...guard.binds,
      ),
    ...effects(fresh, change.eventId),
    db
      .prepare(
        `INSERT OR IGNORE INTO cooking_event_outbox(subscription_id,day_id,seq,webhook_id)
         SELECT s.id,e.day_id,e.seq,'msg_' || lower(hex(randomblob(16)))
         FROM cooking_events e JOIN cooking_days d ON d.id=e.day_id
         JOIN event_subscriptions s ON s.name='cooking_day.changed'
           AND json_extract(s.arguments,'$.date')=d.date
         WHERE e.id=? AND e.seq=d.seq+1 AND s.expires_at > ?`,
      )
      .bind(change.eventId, Date.now()),
    db
      .prepare(
        `UPDATE cooking_days SET ${set.map(([column]) => `${column}=?,`).join("")}seq=seq+1,
           revision=(SELECT e.revision FROM cooking_events e WHERE e.id=?)
         WHERE id=? AND EXISTS (SELECT 1 FROM cooking_events e
           WHERE e.id=? AND e.day_id=cooking_days.id AND e.seq=cooking_days.seq+1)`,
      )
      .bind(...set.map(([, value]) => value), change.eventId, change.dayId, change.eventId),
  ];
}

/**
 * Ends every running timer whose deadline has passed, records `timer.ended` for it, and returns how many it
 * ended. The timer's version is checked inside the write, so an extension or cancellation that landed first
 * leaves nothing to end.
 */
export const expireCookingTimers = Effect.fn("cooking.expireTimers")(function* (
  db: Storage,
  now = Date.now(),
) {
  const due = yield* database(() =>
    db
      .prepare(
        `SELECT id, day_id AS dayId, task_id AS taskId, version, ends_at AS endsAt FROM cooking_timers
         WHERE status='running' AND ends_at <= ? ORDER BY ends_at LIMIT 50`,
      )
      .bind(now)
      .all(),
  ).pipe(Effect.flatMap((rows) => decodeDueTimers(rows.results)));

  if (!due.length) return 0;

  const targets = due.map((timer) => ({ ...timer, eventId: `evt_${token()}` }));

  const { data } = yield* execute(db, { targets, now }, ({ targets, now }) => ({
    replay: "identity",
    admission: {
      kind: "atomic",
      statements: targets.flatMap((timer) =>
        changeStatements(
          db,
          {
            dayId: timer.dayId,
            eventId: timer.eventId,
            request: null,
            type: "timer.ended",
            taskId: timer.taskId,
            timerId: timer.id,
            timerVersion: timer.version,
            endsAt: timer.endsAt,
            occurredAt: timer.endsAt,
          },
          {
            sql: "EXISTS (SELECT 1 FROM cooking_timers WHERE id=? AND version=? AND status='running' AND ends_at <= ?)",
            binds: [timer.id, timer.version, now],
          },
          (freshSql, id) => [
            db
              .prepare(`UPDATE cooking_timers SET status='ended' WHERE id=? AND ${freshSql}`)
              .bind(timer.id, id),
          ],
        ),
      ),
    },
    evidence: {
      sql: `(SELECT json_object('ended',count(*)) FROM cooking_events WHERE id IN (SELECT value FROM json_each(?)))`,
      bindings: [JSON.stringify(targets.map((timer) => timer.eventId))],
    },
    miss: () => new StoredDataError({ cause: new Error("Missing expiry count") }),
  }));

  return yield* decodeStored(Schema.Int)(data.ended);
});

const reused = () =>
  new Conflict({
    message:
      "That requestId was already used for a different cooking change, so nothing was changed. Give each new change its own requestId, and resend an ID only to repeat the same change.",
  });

const daySql = `SELECT id,date,time_zone AS timeZone,revision,seq AS sequence,groups,dishes
           FROM cooking_days WHERE date=?`;

// A countdown that ran out and was dismissed leaves its deadline on the step: that time was spent.
const tasksSql = `SELECT t.plan, t.done_at AS doneAt, (SELECT MAX(x.ends_at) FROM cooking_timers x
             WHERE x.day_id=t.day_id AND x.task_id=t.id AND x.status='dismissed') AS timedOutAt
           FROM cooking_tasks t JOIN cooking_days d ON d.id=t.day_id
           WHERE d.date=? ORDER BY t.position`;

const timersSql = `SELECT t.id, t.task_id AS taskId, t.version, t.started_at AS startedAt, t.ends_at AS endsAt, t.status
           FROM cooking_timers t JOIN cooking_days d ON d.id=t.day_id
           WHERE d.date=? AND t.status IN ('running','ended')`;

const mealsSql = `SELECT id,date,revision FROM meals WHERE date=? OR id IN (
             SELECT json_extract(j.value,'$.mealId') FROM cooking_days d, json_each(d.dishes) j WHERE d.date=?)`;

const seenSql = `SELECT request_key AS requestKey FROM cooking_events WHERE request_id=?
           UNION ALL SELECT request_key FROM cooking_settled_requests WHERE request_id=?`;

/** Reads one coherent day and checks whether a request already has a durable result. */
const read = Effect.fn("cooking.read")(function* (
  db: Storage,
  date: CalendarDate,
  request?: Sent,
  asOfTime?: number,
) {
  const reads = [
    db.prepare(daySql).bind(date),
    db.prepare(tasksSql).bind(date),
    db.prepare(timersSql).bind(date),
    db.prepare(mealsSql).bind(date, date),
    db.prepare(seenSql).bind(request?.id ?? null, request?.id ?? null),
  ];

  const [dayRows, taskRows, timerRows, mealRows, seen] = yield* database(() => db.read(reads));

  const row = yield* decodeDayRow(dayRows.results[0] ?? null);
  const meals = yield* decodeMealRows(mealRows.results);
  const [earlier] = yield* decodeSeen(seen.results);

  if (earlier && earlier.requestKey !== request?.key) return yield* reused();
  const replayed = earlier !== undefined;

  if (!row) return { agenda: null, meals, replayed };

  const timers = yield* decodeTimerRows(timerRows.results);
  const tasks = yield* decodeTaskRows(taskRows.results);

  const day = yield* assembleDay(row, meals, timers, tasks);
  const agenda = resolveDay(asOfTime === undefined || replayed ? day : asOf(day, asOfTime));

  if (!agenda.ok) return yield* new StoredDataError({ cause: agenda.problems });

  return { agenda, meals, replayed };
});

const assembleDay = (
  row: typeof DayRow.Type,
  meals: Effect.Success<ReturnType<typeof decodeMealRows>>,
  timers: Effect.Success<ReturnType<typeof decodeTimerRows>>,
  tasks: Effect.Success<ReturnType<typeof decodeTaskRows>>,
) =>
  decodeDay({
    ...row,
    dishes: row.dishes.map((dish) => {
      const meal = meals.find((item) => item.id === dish.mealId);

      return {
        ...dish,
        status: !meal
          ? "removed"
          : meal.date !== row.date
            ? "moved"
            : meal.revision !== dish.revision
              ? "changed"
              : "current",
      };
    }),
    unplannedMealIds: meals
      .filter((meal) => meal.date === row.date && !row.dishes.some((dish) => dish.mealId === meal.id))
      .map((meal) => meal.id),
    tasks: tasks.map(({ plan, doneAt, timedOutAt }) => ({
      ...plan,
      done: doneAt !== null,
      doneAt,
      ...(plan.kind === "step" && {
        timer: timers.find((timer) => timer.taskId === plan.id) ?? null,
        timedOutAt,
      }),
    })),
  });

/** A replay uses the committed tasks, timer deadlines and meal versions, never today's state. */
export const replayCooking = Effect.fn("cooking.replay")(function* (
  data: Readonly<Record<string, Schema.Json>>,
) {
  if (data.day) return { day: yield* decodeDay(data.day) };
  const row = yield* decodeStored(DayRow)(data.row);
  const meals = yield* decodeMealRows(data.meals);
  const timers = yield* decodeTimerRows(data.timers);
  const tasks = yield* decodeTaskRows(data.tasks);

  return { day: yield* assembleDay(row, meals, timers, tasks) };
});

/**
 * Reads the shared cooking day for a date as it is saved, or null before anyone has set one up. It writes
 * nothing: a caller that wants timers past their deadline ended runs `expireCookingTimers` first.
 */
export const getCookingDay = Effect.fn("cooking.getDay")(function* (db: Storage, date: CalendarDate) {
  return (yield* read(db, date)).agenda?.day ?? null;
});

const refuse = (problems: readonly string[]) => new ValidationError({ message: problems.join(" ") });

const changedAgenda = () =>
  new Conflict({
    message:
      "This cooking agenda changed since it was read. Read it again, then make the change against the latest agenda; nothing was changed.",
  });

const missingDay = () =>
  new NotFound({
    message: "No cooking agenda exists for that date yet. Set one up from the meal plan first.",
  });

const mealProblems = (
  date: CalendarDate,
  draft: CookingDayDraft,
  meals: readonly { id: string; date: string; revision: string }[],
) =>
  draft.dishes.flatMap((dish) => {
    const meal = meals.find((item) => item.id === dish.mealId && item.date === date);

    if (!meal) return [`“${dish.title}” is not planned on ${date}. Read the meal plan again.`];

    return meal.revision === dish.revision
      ? []
      : [`“${dish.title}” changed since it was read. Read the meal plan again before saving its agenda.`];
  });

const assumptionsOf = (timeZone: string, tasks: readonly { kind: string; minutes?: number | null }[]) => {
  const untimed = tasks.filter((task) => task.kind === "step" && task.minutes === null).length;

  return [
    `Clock times are in ${timeZone}.`,
    "Each step starts as late as the steps after it allow, unless its start is pinned.",
    "Passive waits may overlap; hands-on work and oven temperatures that collide are listed in conflicts, not rescheduled.",
    ...(untimed ? [`${untimed} step${untimed === 1 ? " has" : "s have"} no duration and stay untimed.`] : []),
  ];
};

/**
 * Checks a draft or a set of adjustments against the saved day and the meal plan without writing anything,
 * and returns the schedule Hearth would store with the revisions it was computed from.
 */
export const proposeCookingDay = Effect.fn("cooking.propose")(function* (
  db: Storage,
  date: CalendarDate,
  input:
    | { readonly draft: CookingDayDraft; readonly adjustments?: undefined }
    | { readonly adjustments: readonly CookingAdjustment[]; readonly draft?: undefined },
  now = Date.now(),
) {
  const { agenda, meals } = yield* read(db, date, undefined, now);
  const day = agenda?.day;

  const revisions = {
    expectedRevision: day?.revision ?? null,
    meals: meals.filter((meal) => meal.date === date).map(({ id, revision }) => ({ mealId: id, revision })),
  };

  const invalid = (problems: readonly string[]) => ({
    valid: false as const,
    date,
    ...revisions,
    problems,
  });

  if (input.draft) {
    const draft = yield* Schema.decodeEffect(CookingDayDraftSchema)(input.draft).pipe(
      Effect.mapError(() => refuse(["Check the draft's serving groups, dishes and tasks."])),
    );

    const stale = mealProblems(date, draft, meals);
    const plan = planDay(draft, day);
    const held = day ? progressProblems(day, draft) : [];

    if (!plan.ok || stale.length || held.length)
      return invalid([...stale, ...(plan.ok ? [] : plan.problems), ...held]);

    const before = new Map(stepsOf(day ?? { tasks: [] }).map((step) => [step.id, step.startAt]));

    return {
      valid: true as const,
      date,
      ...revisions,
      timeZone: draft.timeZone,
      groups: plan.groups.map((group) => ({ ...group, serveAtLocal: clock(group.serveAt) })),
      schedule: plan.tasks.flatMap((task) =>
        task.kind === "step"
          ? [
              {
                taskId: task.id,
                title: task.title,
                startAt: task.startAt,
                startAtLocal: task.startAt === null ? null : clock(task.startAt),
              },
            ]
          : [],
      ),
      changedTaskIds: plan.tasks.flatMap((task) =>
        task.kind === "step" && before.get(task.id) !== task.startAt ? [task.id] : [],
      ),
      assumptions: assumptionsOf(draft.timeZone, plan.tasks),
      conflicts: plan.flags,
    };
  }

  if (!agenda) return yield* missingDay();

  const adjusted = adjustDay(agenda, input.adjustments, now);

  if (!adjusted.ok) return invalid(adjusted.problems);

  return {
    valid: true as const,
    date,
    ...revisions,
    timeZone: adjusted.day.timeZone,
    groups: adjusted.day.groups.map((group) => ({ ...group, serveAtLocal: clock(group.serveAt) })),
    schedule: stepsOf(adjusted.day).map((task) => ({
      taskId: task.id,
      title: task.title,
      startAt: task.startAt,
      startAtLocal: task.startAt === null ? null : clock(task.startAt),
    })),
    changedTaskIds: adjusted.changed,
    assumptions: [
      `Clock times are in ${adjusted.day.timeZone}.`,
      "Checked steps, steps with a timer, other serving times and prep keep their place.",
    ],
    conflicts: scheduleFlags(stepsOf(adjusted.day)),
  };
});

const settled = Effect.fn("cooking.settled")(function* (
  db: Storage,
  date: CalendarDate,
  request: Sent,
  writes: Statement[],
) {
  const outcome = yield* execute(db, { date, request, writes }, ({ date, request, writes }) => {
    const seen = db.prepare(seenSql).bind(request.id, request.id);

    return {
      replay: "ticket",
      admission: {
        kind: "predicate",
        statements: writes,
        test: {
          sql: `EXISTS (SELECT 1 FROM (${seenSql}) WHERE requestKey=?)`,
          bindings: [request.id, request.id, request.key],
        },
      },
      evidence: {
        sql: `json_object(
          'row',(SELECT json_object('id',id,'date',date,'timeZone',timeZone,'revision',revision,'sequence',sequence,'groups',groups,'dishes',dishes) FROM (${daySql})),
          'tasks',(SELECT json_group_array(json_object('plan',plan,'doneAt',doneAt,'timedOutAt',timedOutAt)) FROM (${tasksSql})),
          'timers',(SELECT json_group_array(json_object('id',id,'taskId',taskId,'version',version,'startedAt',startedAt,'endsAt',endsAt,'status',status)) FROM (${timersSql})),
          'meals',(SELECT json_group_array(json_object('id',id,'date',date,'revision',revision)) FROM (${mealsSql})))`,
        bindings: [date, date, date, date, date],
      },
      after: [seen],
      miss: (result) => (result(seen).results.length ? reused() : new RetryMiss()),
    };
  }).pipe(Effect.catchTag("RetryMiss", () => Effect.succeed(undefined)));

  return outcome ? (yield* replayCooking(outcome.data)).day : undefined;
});

/**
 * Saves a validated draft as the day's agenda, creating the day when `expectedRevision` is null. Tasks that
 * keep their ID keep their checks and timers. It applies only while the day and every listed meal are still
 * at the revisions the draft was made from, and a repeated `requestId` applies once.
 */
export const applyCookingDay = Effect.fn("cooking.apply")(function* (
  db: Storage,
  date: CalendarDate,
  input: {
    readonly requestId: string;
    readonly expectedRevision: string | null;
    readonly draft: CookingDayDraft;
    /** The MCP grant making the change, so its own subscription can tell the change is its own. */
    readonly actor?: string | undefined;
  },
  now = Date.now(),
) {
  const request = yield* sent(
    input.requestId,
    input.actor,
    JSON.stringify(["apply", date, input.expectedRevision, spelled(input.draft)]),
  );

  const { agenda, meals, replayed } = yield* read(db, date, request);
  const day = agenda?.day;

  if (replayed && day) return { day };

  const draft = yield* Schema.decodeEffect(CookingDayDraftSchema)(input.draft).pipe(
    Effect.mapError(() => refuse(["Check the agenda's serving times, dishes and steps."])),
  );

  if ((day?.revision ?? null) !== input.expectedRevision) return yield* changedAgenda();

  const stale = mealProblems(date, draft, meals);

  if (stale.length) return yield* new Conflict({ message: `${stale.join(" ")} Nothing was changed.` });

  const plan = planDay(draft, day);

  if (!plan.ok) return yield* refuse(plan.problems);

  const held = day ? progressProblems(day, draft) : [];

  if (held.length) return yield* refuse([...held, "Nothing was changed."]);

  const dayId = day?.id ?? `day_${token()}`;
  const stepIds = JSON.stringify(plan.tasks.flatMap((task) => (task.kind === "step" ? [task.id] : [])));
  const eventId = `evt_${token()}`;
  const dishes = JSON.stringify(plan.dishes);

  const saved = yield* settled(db, date, request, [
    // A new day starts as a shell this batch either fills or, if its guard fails, removes again below.
    ...(day
      ? []
      : [
          db
            .prepare(
              `INSERT INTO cooking_days(id,date,time_zone,groups,dishes,revision)
                 SELECT ?,?,?,'[]','[]','' WHERE NOT EXISTS (SELECT 1 FROM cooking_days WHERE date=?)`,
            )
            .bind(dayId, date, draft.timeZone, date),
        ]),
    ...changeStatements(
      db,
      {
        dayId,
        eventId,
        request,
        type: "schedule.changed",
        occurredAt: now,
        day: { time_zone: draft.timeZone, groups: JSON.stringify(plan.groups), dishes },
      },
      {
        // Removing a task deletes its timers with it, so a live countdown must still have its step.
        sql: `d.revision=? AND NOT EXISTS (SELECT 1 FROM json_each(?) j WHERE NOT EXISTS (
                  SELECT 1 FROM meals m WHERE m.id=json_extract(j.value,'$.mealId')
                    AND m.revision=json_extract(j.value,'$.revision') AND m.date=d.date))
                AND NOT EXISTS (SELECT 1 FROM cooking_timers t WHERE t.day_id=d.id
                  AND t.status IN ('running','ended') AND t.task_id NOT IN (SELECT value FROM json_each(?)))`,
        binds: [input.expectedRevision ?? "", dishes, stepIds],
      },
      (freshSql, id) => [
        db
          .prepare(
            `DELETE FROM cooking_tasks WHERE day_id=? AND id NOT IN (SELECT value FROM json_each(?))
               AND ${freshSql}`,
          )
          .bind(dayId, JSON.stringify(plan.tasks.map((task) => task.id)), id),
        db
          .prepare(
            `INSERT INTO cooking_tasks(day_id,id,position,plan)
               SELECT ?, json_extract(j.value,'$.id'), j.key, j.value FROM json_each(?) j WHERE ${freshSql}
               ON CONFLICT(day_id,id) DO UPDATE SET position=excluded.position, plan=excluded.plan`,
          )
          .bind(dayId, JSON.stringify(plan.tasks), id),
      ],
    ),
    db.prepare("DELETE FROM cooking_days WHERE id=? AND seq=0").bind(dayId),
  ]);

  return saved ? { day: saved } : yield* changedAgenda();
});

/**
 * Moves serving times or single steps on the saved day, keeping every task's text and progress. Refused with
 * the reason when a move would shorten a step or cannot be met; applies once per `requestId`.
 */
export const adjustCookingDay = Effect.fn("cooking.adjust")(function* (
  db: Storage,
  date: CalendarDate,
  input: {
    readonly requestId: string;
    readonly expectedRevision: string | null;
    readonly adjustments: readonly CookingAdjustment[];
    readonly actor?: string | undefined;
  },
  now = Date.now(),
) {
  const request = yield* sent(
    input.requestId,
    input.actor,
    JSON.stringify(["adjust", date, input.expectedRevision, input.adjustments]),
  );

  // No timer is ended first: that would change the revision the caller was just given. The move is judged
  // against the day as the clock shows it, as a proposal is.
  const { agenda, replayed } = yield* read(db, date, request, now);

  if (!agenda) return yield* missingDay();

  const { day } = agenda;

  if (replayed) return { day };

  const adjustments = yield* Schema.decodeEffect(CookingAdjustmentsSchema)(input.adjustments).pipe(
    Effect.mapError(() => refuse(["Choose a serving time or step time within the day."])),
  );

  if (day.revision !== input.expectedRevision) return yield* changedAgenda();

  const adjusted = adjustDay(agenda, adjustments, now);

  if (!adjusted.ok) return yield* refuse([...adjusted.problems, "Nothing was changed."]);

  const saved = yield* settled(
    db,
    date,
    request,
    adjustStatements(db, day, adjusted.day, adjusted.changed, request, now),
  );

  return saved ? { day: saved } : yield* changedAgenda();
});

function adjustStatements(
  db: Storage,
  day: CookingDay,
  next: CookingDay,
  changed: readonly string[],
  request: Sent,
  now: number,
  taskId?: string,
) {
  const starts = Object.fromEntries(
    stepsOf(next)
      .filter((step) => changed.includes(step.id))
      .map((step) => [step.id, step.startAt]),
  );

  return changeStatements(
    db,
    {
      dayId: day.id,
      eventId: `evt_${token()}`,
      request,
      type: "schedule.changed",
      taskId,
      occurredAt: now,
      day: {
        time_zone: day.timeZone,
        groups: JSON.stringify(next.groups),
        dishes: JSON.stringify(dishDrafts(day)),
      },
    },
    { sql: "d.revision=?", binds: [day.revision] },
    (freshSql, id) => [
      db
        .prepare(
          `UPDATE cooking_tasks SET plan=json_set(plan,'$.startAt',
             (SELECT j.value FROM json_each(?1) j WHERE j.key=cooking_tasks.id))
           WHERE day_id=?2 AND id IN (SELECT key FROM json_each(?1)) AND ${freshSql.replace("e.id=?", "e.id=?3")}`,
        )
        .bind(JSON.stringify(starts), day.id, id),
    ],
  );
}

const dishDrafts = (day: CookingDay) => day.dishes.map(({ status: _status, ...dish }) => dish);

/**
 * Records one action against a task: an explicit completion state, a linked timer's start, extension or stop,
 * or a delay to the step's start. Each applies once per `requestId`, and an action that finds its goal
 * already true (a checked step checked again, a second start on a running timer) changes nothing.
 */
export const updateCookingTask = Effect.fn("cooking.updateTask")(function* (
  db: Storage,
  date: CalendarDate,
  taskId: string,
  input: typeof CookingTaskRequestSchema.Type & { readonly actor?: string | undefined },
  now = Date.now(),
) {
  const { requestId, action } = input;
  // Preserve existing receipt fingerprints for requests sent without a dish.
  const identity = ["task", date, taskId, action];

  if (input.mealId !== undefined) identity.push(input.mealId);
  const request = yield* sent(requestId, input.actor, JSON.stringify(identity));
  yield* expireCookingTimers(db, now);

  // Separate edits can remove a task and introduce its ID again. Retry the state, never the target.
  let mealId = input.mealId;

  for (let attempt = 0; attempt < 3; attempt++) {
    const { agenda, replayed } = yield* read(db, date, request);

    if (!agenda) return yield* missingDay();

    const { day } = agenda;

    if (replayed) return { day };

    const task = day.tasks.find((item) => item.id === taskId);

    if (!task)
      return yield* new NotFound({
        message: "That step is no longer on this agenda. Refresh the agenda to see its current steps.",
      });

    mealId ??= task.mealId;

    if (mealId !== task.mealId) return yield* changedAgenda();

    const base = { dayId: day.id, eventId: `evt_${token()}`, request, taskId, occurredAt: now };

    // Delays and no-ops guard the whole revision. Field-scoped actions check the dish at commit.
    const target = `SELECT 1 FROM cooking_tasks WHERE day_id=d.id AND id=? AND json_extract(plan,'$.mealId')=?`;

    let statements: readonly Statement[];

    if (
      (action.type === "complete" && task.done) ||
      (action.type === "uncheck" && !task.done) ||
      (action.type === "startTimer" && task.kind === "step" && task.timer)
    ) {
      // Like an event, a no-op must still be true at commit and own the receipt we read back.
      statements = [settleStatement(db, day, request, now)];
    } else if (action.type === "complete" || action.type === "uncheck") {
      const done = action.type === "complete";

      statements = changeStatements(
        db,
        { ...base, type: done ? "task.completed" : "task.unchecked" },
        { sql: `EXISTS (${target} AND done_at IS ${done ? "NULL" : "NOT NULL"})`, binds: [taskId, mealId] },
        (freshSql, id) => [
          db
            .prepare(`UPDATE cooking_tasks SET done_at=? WHERE day_id=? AND id=? AND ${freshSql}`)
            .bind(done ? now : null, day.id, taskId, id),
        ],
      );
    } else if (action.type === "delay") {
      if (task.kind !== "step" || task.startAt === null)
        return yield* refuse(["Only a timed step can be delayed. Nothing was changed."]);

      const adjusted = adjustDay(
        agenda,
        [{ kind: "step", taskId, startAt: Math.min(1439, task.startAt + action.minutes) }],
        now,
      );

      if (!adjusted.ok) return yield* refuse([...adjusted.problems, "Nothing was changed."]);

      statements = adjustStatements(db, day, adjusted.day, adjusted.changed, request, now, taskId);
    } else {
      if (task.kind !== "step") return yield* refuse(["Prep tasks have no timer. Nothing was changed."]);

      const timer = task.timer;

      if (action.type === "startTimer") {
        const minutes = action.minutes ?? task.timerMinutes;

        if (!minutes)
          return yield* refuse(["This step has no timer preset. Say how many minutes to count down."]);

        const endsAt = now + minutes * 60_000;

        statements = changeStatements(
          db,
          { ...base, type: "timer.started", timerId: requestId, timerVersion: 1, endsAt },
          {
            sql: `EXISTS (${target}
                    AND json_extract(plan,'$.kind')='step'
                    AND coalesce(?,json_extract(plan,'$.timerMinutes'))=?) AND NOT EXISTS (
                    SELECT 1 FROM cooking_timers WHERE day_id=d.id AND task_id=? AND status IN ('running','ended'))`,
            binds: [taskId, mealId, action.minutes ?? null, minutes, taskId],
          },
          (freshSql, id) => [
            db
              .prepare(
                `INSERT INTO cooking_timers(id,day_id,task_id,version,started_at,ends_at,status)
                 SELECT ?,?,?,1,?,?,'running' WHERE ${freshSql}`,
              )
              .bind(requestId, day.id, taskId, now, endsAt, id),
          ],
        );
      } else {
        if (!timer)
          return yield* new Conflict({
            message: `The “${task.title}” timer already stopped, so nothing was changed. The agenda shows its current state.`,
          });

        // The sender was looking at another countdown: one since replaced, or this one before an extension.
        if (timer.id !== action.timerId || timer.version !== action.timerVersion)
          return yield* new Conflict({
            message: `The “${task.title}” timer changed since it was shown, so nothing was changed. The agenda shows its current state.`,
          });

        const guard = {
          sql: `EXISTS (SELECT 1 FROM cooking_timers t JOIN cooking_tasks s ON s.day_id=t.day_id AND s.id=t.task_id
                 WHERE t.day_id=d.id AND t.task_id=? AND json_extract(s.plan,'$.kind')='step'
                   AND t.id=? AND t.version=? AND t.status=?)`,
          binds: [taskId, timer.id, timer.version, timer.status],
        };

        if (action.type === "extendTimer") {
          const endsAt = Math.max(now, timer.endsAt) + action.minutes * 60_000;

          statements = changeStatements(
            db,
            {
              ...base,
              type: "timer.extended",
              timerId: timer.id,
              timerVersion: timer.version + 1,
              endsAt,
              previousEndsAt: timer.endsAt,
            },
            guard,
            (freshSql, id) => [
              db
                .prepare(
                  `UPDATE cooking_timers SET version=version+1, ends_at=?, status='running'
                   WHERE id=? AND ${freshSql}`,
                )
                .bind(endsAt, timer.id, id),
            ],
          );
        } else {
          // Stopping a countdown that is still running cancels it; acknowledging one that ended dismisses it.
          const canceled = timer.status === "running";

          statements = changeStatements(
            db,
            {
              ...base,
              type: canceled ? "timer.canceled" : "timer.dismissed",
              timerId: timer.id,
              timerVersion: timer.version,
              endsAt: timer.endsAt,
            },
            guard,
            (freshSql, id) => [
              db
                .prepare(`UPDATE cooking_timers SET status=? WHERE id=? AND ${freshSql}`)
                .bind(canceled ? "canceled" : "dismissed", timer.id, id),
            ],
          );
        }
      }
    }

    const saved = yield* settled(db, date, request, [...statements]);

    if (saved) return { day: saved };
  }

  return yield* changedAgenda();
});

/**
 * The saved day with what an agent needs to judge it: next step, blockers, deadlines, forecast and checkpoints.
 * It writes nothing; a timer past its deadline reads as ended whether or not that was recorded yet.
 */
export const describeCookingDay = Effect.fn("cooking.describe")(function* (
  db: Storage,
  date: CalendarDate,
  now = Date.now(),
) {
  const { agenda } = yield* read(db, date, undefined, now);

  if (!agenda) return { day: null, overview: null };
  const { day } = agenda;

  return {
    day,
    overview: {
      ...overviewOf(agenda, now),
      localDate: day.date,
      minutesIntoDay: Math.floor(localMinute(now, day.date, day.timeZone)),
    },
  };
});
