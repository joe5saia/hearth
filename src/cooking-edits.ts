import {
  adjustDay,
  agendaLines,
  clock,
  dayLimits,
  draftOf,
  fitDraft,
  planDay,
  resolveDay,
  type AgendaLine,
  type CookingDay,
  type CookingDayDraft,
  type FitResult,
  type InvalidAgenda,
} from "./cooking-contract.ts";

// What a cook can change on a saved agenda, each as the whole draft to save. Timing belongs to `fitDraft`.

type TaskDraft = CookingDayDraft["tasks"][number];

type StepDraft = Extract<TaskDraft, { kind: "step" }>;

const refused = (...problems: string[]): InvalidAgenda => ({ ok: false, problems });

const gone = "That step is no longer on this agenda.";

const shorten = (text: string, length: number) =>
  text.length > length ? `${text.slice(0, length - 1).trimEnd()}…` : text;

const mapSteps = (tasks: readonly TaskDraft[], change: (step: StepDraft) => StepDraft) =>
  tasks.map((task) => (task.kind === "step" ? change(task) : task));

/** Closes the gap a step leaves: whatever waited on it waits on what it waited on. */
function bridge(tasks: readonly TaskDraft[], step: StepDraft) {
  return mapSteps(tasks, (task) =>
    task.after.includes(step.id)
      ? {
          ...task,
          after: [...new Set(task.after.flatMap((id) => (id === step.id ? step.after : [id])))].slice(0, 20),
        }
      : task,
  );
}

/** Takes a step out of the day's timed work, handing its prep to the step that waited on it. */
function detach(tasks: readonly TaskDraft[], step: StepDraft) {
  const next = tasks.find((task) => task.kind === "step" && task.after.includes(step.id))?.id ?? null;

  return bridge(tasks, step).map((task) =>
    task.kind === "prep" && task.neededBy === step.id ? { ...task, neededBy: next } : task,
  );
}

/** Drops links between steps that are no longer served together. */
function withinServings(draft: CookingDayDraft): CookingDayDraft {
  const servings = new Map(draft.dishes.map((dish) => [dish.mealId, dish.groupId]));
  const serving = new Map(draft.tasks.map((task) => [task.id, servings.get(task.mealId)]));

  return {
    ...draft,
    tasks: mapSteps(draft.tasks, (step) => ({
      ...step,
      after: step.after.filter((id) => serving.get(id) === serving.get(step.id)),
    })),
  };
}

/**
 * Saves one task's fields, or adds the task when its ID is new. A new step goes between the steps it comes
 * after and the ones that followed them. Moving a task to another dish gives it a new ID, because progress
 * never passes between dishes.
 */
export function putTask(day: CookingDay, task: TaskDraft): FitResult & { readonly id: string } {
  const base = draftOf(day);
  const saved = base.tasks.find((item) => item.id === task.id);
  const serving = (mealId: string) => base.dishes.find((dish) => dish.mealId === mealId)?.groupId;
  const id = saved && saved.mealId !== task.mealId ? crypto.randomUUID() : task.id;
  const next = { ...task, id };

  if (!saved && base.tasks.length >= dayLimits.tasks)
    return { ...refused(`An agenda can hold up to ${dayLimits.tasks} steps. Remove one first.`), id };

  let tasks: readonly TaskDraft[];

  if (!saved) {
    const before = next.kind === "step" ? next.after : [];

    tasks = [
      ...mapSteps(base.tasks, (step) =>
        step.mealId === next.mealId && step.after.some((item) => before.includes(item))
          ? { ...step, after: [...step.after.filter((item) => !before.includes(item)), id] }
          : step,
      ),
      next,
    ];
  } else {
    const leaves =
      saved.kind === "step" && (task.kind === "prep" || serving(saved.mealId) !== serving(task.mealId));

    tasks = (leaves ? detach(base.tasks, saved) : base.tasks).map((item): TaskDraft => {
      if (item.id === task.id) return next;

      return item.kind === "prep"
        ? { ...item, neededBy: item.neededBy === task.id ? id : (item.neededBy ?? null) }
        : { ...item, after: item.after.map((entry) => (entry === task.id ? id : entry)) };
    });
  }

  const chosen =
    next.kind === "step" &&
    next.startAt != null &&
    !(saved?.kind === "step" && saved.startAt === next.startAt);

  return { ...fitDraft(withinServings({ ...base, tasks }), day, chosen ? id : undefined), id };
}

/** Removes one task. The steps around it join up. */
export function removeTask(day: CookingDay, taskId: string): FitResult {
  const base = draftOf(day);
  const task = base.tasks.find((item) => item.id === taskId);

  if (!task) return refused(gone);

  const tasks = (task.kind === "step" ? detach(base.tasks, task) : base.tasks).filter(
    (item) => item.id !== taskId,
  );

  return fitDraft({ ...base, tasks }, day);
}

/** Identifies a line of the agenda while steps are dragged past it. */
export const lineKey = (line: AgendaLine) =>
  "step" in line ? `step:${line.step.id}` : `serve:${line.group.id}`;

/**
 * Drops one line of the shown agenda (all of it, or one serving group) in another's place. The step joins its
 * own dish's order there and takes a time that keeps it there. A drop whose result would list the step
 * somewhere else is refused, never quietly moved.
 */
export function moveStep(
  day: CookingDay,
  move: { readonly source: string; readonly target: string; readonly groupId?: string | undefined },
): FitResult {
  const agenda = resolveDay(day);

  if (!agenda.ok) return agenda;
  const lines = agendaLines(agenda, move.groupId);
  const from = lines.findIndex((line) => lineKey(line) === move.source);
  const to = lines.findIndex((line) => lineKey(line) === move.target);
  const line = lines[from];

  if (!line || to < 0 || !("step" in line)) return refused(gone);
  const order = lines.toSpliced(from, 1).toSpliced(to, 0, line);
  const base = draftOf(day);
  const moved = base.tasks.find((task) => task.id === line.step.id);

  if (moved?.kind !== "step") return refused(gone);

  if (line.step.done) return refused(`“${moved.title}” is already checked off, so its place stays.`);

  const steps = order.flatMap((item) => ("step" in item ? [item.step] : []));
  const place = new Map(steps.map((step, index) => [step.id, index]));
  const at = place.get(moved.id) ?? 0;
  const mine = (step: { mealId: string }) => step.mealId === moved.mealId;
  const previous = steps.slice(0, at).findLast(mine)?.id;
  const next = steps.slice(at + 1).find(mine)?.id;

  const relinked = mapSteps(bridge(base.tasks, moved), (step) => {
    if (step.id === moved.id)
      return {
        ...step,
        after: [
          ...new Set([
            ...step.after.filter((id) => (place.get(id) ?? Infinity) < at),
            ...(previous ? [previous] : []),
          ]),
        ].slice(-20),
      };

    const waited = agenda.byId.get(step.id)?.step.after.includes(moved.id);

    if (step.id === next) {
      const own = step.after.filter((id) => base.tasks.some((task) => task.id === id && mine(task)));

      if (previous ? own.includes(previous) : own.length === 0)
        return { ...step, after: [...step.after.filter((id) => id !== previous), moved.id].slice(-20) };
    }

    return waited && !mine(step) && (place.get(step.id) ?? -1) > at
      ? { ...step, after: [...step.after, moved.id].slice(-20) }
      : step;
  });

  // Steps listed at the same moment keep saved order, so the shown steps are saved in the order shown.
  const byId = new Map(relinked.map((task) => [task.id, task]));
  const shown = steps[Symbol.iterator]();

  const tasks = relinked.map((task) =>
    place.has(task.id) ? (byId.get(shown.next().value?.id ?? "") ?? task) : task,
  );

  const minuteOf = (item: AgendaLine | undefined) =>
    item === undefined ? null : "step" in item ? item.step.startAt : item.group.serveAt;

  const timed = (items: readonly AgendaLine[]) => items.flatMap((item) => minuteOf(item) ?? []);
  const spot = order.indexOf(line);
  const earliest = timed(order.slice(0, spot)).at(-1) ?? 0;
  const latest = timed(order.slice(spot + 1))[0] ?? 1439;
  const { startAt } = line.step;

  // An untimed step stays untimed where it can, and takes its neighbour's time between timed steps.
  const starts =
    startAt === null
      ? [null, minuteOf(order[spot + 1]), minuteOf(order[spot - 1])]
      : [Math.max(earliest, Math.min(startAt, latest))];

  let problems: readonly string[] = [];

  for (const start of starts) {
    const fitted = fitDraft(
      { ...base, tasks: tasks.map((task) => (task.id === moved.id ? { ...task, startAt: start } : task)) },
      day,
    );

    if (!fitted.ok) {
      problems = fitted.problems;
      continue;
    }

    const result = resolveDay(previewDay(day, fitted.draft));

    if (!result.ok) continue;
    const keys = agendaLines(result, move.groupId).map(lineKey);
    const index = keys.indexOf(move.source);
    const above = order[spot - 1];
    const below = order[spot + 1];

    if ((!above || keys.indexOf(lineKey(above)) < index) && (!below || keys.indexOf(lineKey(below)) > index))
      return fitted;
  }

  return refused(
    ...(problems.length
      ? problems
      : [
          `“${moved.title}” can’t go there${startAt === null ? "" : ` and still be ready for what follows it`}. Tap it to change its time or what it comes after.`,
        ]),
  );
}

/** Where a dish goes when its serving time is edited: another serving time, one of its own, or off the agenda. */
export const ownServing = "own";

/** See `ownServing`. */
export const noServing = "remove";

/**
 * Renames a serving time, moves it, and sends its dishes elsewhere. Open steps move with their meal; a
 * serving time left without dishes goes.
 */
export function putServing(
  day: CookingDay,
  change: {
    readonly groupId: string;
    readonly label: string;
    readonly serveAt: number;
    readonly dishes: Readonly<Record<string, string>>;
  },
  now: number,
): FitResult {
  const agenda = resolveDay(day);

  if (!agenda.ok) return agenda;
  const group = day.groups.find((item) => item.id === change.groupId);

  if (!group) return refused("That serving time is no longer on this agenda.");

  const adjusted =
    group.serveAt === change.serveAt
      ? { ok: true as const, day }
      : adjustDay(agenda, [{ kind: "serve", groupId: group.id, serveAt: change.serveAt }], now);

  if (!adjusted.ok) return adjusted;
  const base = draftOf(adjusted.day);

  const groups = base.groups.map((item) =>
    item.id === group.id ? { ...item, label: change.label.trim() } : item,
  );

  const dishes = base.dishes.flatMap((dish) => {
    const to = dish.groupId === group.id ? (change.dishes[dish.mealId] ?? group.id) : dish.groupId;

    if (to === noServing) return [];

    if (to !== ownServing) return [{ ...dish, groupId: to }];
    const id = crypto.randomUUID();
    groups.push({ id, label: shorten(dish.title, 60), serveAt: change.serveAt });

    return [{ ...dish, groupId: id }];
  });

  if (!dishes.length) return refused("Keep at least one dish on the agenda.");

  const used = groups.filter((item) => dishes.some((dish) => dish.groupId === item.id));

  if (used.length > dayLimits.groups)
    return refused(`An agenda can hold up to ${dayLimits.groups} serving times.`);

  const servingOf = new Map(
    dishes.map((dish) => [dish.mealId, groups.find((item) => item.id === dish.groupId)?.serveAt]),
  );

  const before = new Map(
    base.dishes.map((dish) => [dish.mealId, groups.find((item) => item.id === dish.groupId)?.serveAt]),
  );

  const done = new Set(day.tasks.filter((task) => task.done).map((task) => task.id));
  const kept = base.tasks.filter((task) => servingOf.has(task.mealId));
  const ids = new Set(kept.map((task) => task.id));

  const tasks = kept.map((task): TaskDraft => {
    if (task.kind === "prep")
      return { ...task, neededBy: task.neededBy != null && ids.has(task.neededBy) ? task.neededBy : null };

    const shift = (servingOf.get(task.mealId) ?? 0) - (before.get(task.mealId) ?? 0);

    return task.startAt == null || done.has(task.id) || shift === 0
      ? task
      : { ...task, startAt: task.startAt + shift };
  });

  return fitDraft(
    withinServings({ ...base, groups: used.toSorted((a, b) => a.serveAt - b.serveAt), dishes, tasks }),
    day,
  );
}

/** The day as it will read once `draft` is saved, with the progress it has now. */
export function previewDay(day: CookingDay, draft: CookingDayDraft): CookingDay {
  const plan = planDay(draft, day);

  if (!plan.ok) return day;
  const tasks = new Map(day.tasks.map((task) => [task.id, task]));
  const statuses = new Map(day.dishes.map((dish) => [dish.mealId, dish.status]));

  return {
    ...day,
    timeZone: draft.timeZone,
    groups: plan.groups,
    dishes: plan.dishes.map((dish) => ({ ...dish, status: statuses.get(dish.mealId) ?? "current" })),
    tasks: plan.tasks.map((task) => {
      const saved = tasks.get(task.id);
      const progress = { done: saved?.done ?? false, doneAt: saved?.doneAt ?? null };

      return task.kind === "prep"
        ? { ...task, ...progress }
        : {
            ...task,
            ...progress,
            timer: saved?.kind === "step" ? saved.timer : null,
            timedOutAt: saved?.kind === "step" ? saved.timedOutAt : null,
          };
    }),
  };
}

/** What a change does to the clock, in one line under the time fields. */
export function timingOf(day: CookingDay, draft: CookingDayDraft, id: string): string {
  const task = draft.tasks.find((item) => item.id === id);

  if (task?.kind !== "step") return "";

  const group = draft.groups.find(
    (item) => item.id === draft.dishes.find((dish) => dish.mealId === task.mealId)?.groupId,
  );

  const before = new Map(day.tasks.map((item) => [item.id, item.kind === "step" ? item.startAt : null]));

  const sooner = draft.tasks.filter((item) => {
    const was = before.get(item.id);

    return (
      item.id !== id && item.kind === "step" && item.startAt != null && was != null && item.startAt < was
    );
  }).length;

  const own =
    task.startAt == null
      ? `No set time. Say how long it takes and it’s timed back from ${group ? `${group.label.toLowerCase()} at ${clock(group.serveAt)}` : "the meal"}.`
      : task.minutes
        ? `${clock(task.startAt)} to ${clock(task.startAt + task.minutes)}.`
        : `Starts ${clock(task.startAt)}.`;

  return sooner
    ? `${own} ${sooner === 1 ? "One other step starts" : `${sooner} other steps start`} sooner to make room.`
    : own;
}
