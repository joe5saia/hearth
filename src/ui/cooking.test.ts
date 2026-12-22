import { expect, it, vi } from "vitest";
import { Story } from "effect/ui/testing";
import { DateSchema } from "../domain";
import type { CookingDay, StepTask } from "../cooking-contract";
import { freezeSave } from "./saveRace";

vi.stubGlobal("location", new URL("http://localhost/?device=desktop"));

const { Cooking, CookAction, dispatchCooking, agendaWork, snapshotOf, Restore, Remember, UpdateTask } =
  await import("./cooking");

const date = DateSchema.make("2026-12-19");

const tomorrow = DateSchema.make("2026-12-20");

const step: StepTask = {
  kind: "step",
  id: "boil",
  mealId: "soup",
  title: "Boil",
  detail: "",
  steps: [],
  quantities: [],
  done: false,
  doneAt: null,
  minutes: 3,
  bufferMinutes: 0,
  ovenF: null,
  startAt: 900,
  timer: null,
  timerMinutes: 3,
  timedOutAt: null,
  after: [],
  attention: "passive",
};

const neighbor = { ...step, id: "salt", title: "Salt", done: true, doneAt: 1 };

const day: CookingDay = {
  date,
  timeZone: "UTC",
  id: "saturday",
  revision: "initial",
  sequence: 7,
  groups: [{ id: "dinner", label: "Dinner", serveAt: 960 }],
  dishes: [{ mealId: "soup", title: "Soup", groupId: "dinner", revision: "meal", status: "current" }],
  unplannedMealIds: [],
  tasks: [step, neighbor],
};

function start() {
  const s = Story.start(Cooking, {}).resolve(Restore, { _tag: "Restored", days: [] });

  const sync = (saved: CookingDay) =>
    s.send(dispatchCooking(CookAction.Synced({ date: saved.date, snapshot: snapshotOf(saved) })));

  sync(day);
  const view = (saved = day) => agendaWork(s.model, saved);

  return { s, sync, view };
}

it("keeps an unanswered check through older and cached days, then accepts a covering undo", () => {
  const { s, sync, view } = start();
  const requestId = crypto.randomUUID();
  const action = { type: "complete" } as const;
  s.send(
    dispatchCooking(
      CookAction.Acted({
        date,
        requestId,
        taskId: step.id,
        mealId: step.mealId,
        name: step.title,
        now: 100,
        action,
      }),
    ),
  );
  const save = freezeSave(s, UpdateTask);
  s.keepPending("days");
  expect(save.original).toMatchObject({
    owner: date,
    operationId: requestId,
    taskId: step.id,
    mealId: step.mealId,
    action,
  });
  const replacement = { ...step, mealId: "bread" };
  const removed = { ...day, tasks: [replacement, neighbor], sequence: 8 };
  const restored = { ...day, sequence: 9 };
  save.compete(
    () => {
      sync(removed);
      expect(view(removed).day.tasks).toEqual([replacement, neighbor]);
    },
    () => sync(restored),
  );
  save.answer({ _tag: "Unanswered", requestId, date });
  sync(restored);
  sync({ ...day, date: tomorrow, sequence: 40 });
  s.loaded("days", { date }, { day });
  expect(view().day.tasks).toEqual([{ ...step, done: true }, neighbor]);
  expect(view({ ...day, date: tomorrow }).day.tasks).toEqual(day.tasks);
  s.loaded("days", { date }, { day: { ...day, sequence: 10 } });
  expect(view().day.tasks).toEqual(day.tasks);
  s.send({ _tag: "Refused", date, requestId, error: "late refusal" });
  expect(view().error).not.toBe("late refusal");
  save.noReplay();
});

it("uses the server timer instead of the prediction and ignores duplicate and unrelated answers", () => {
  const { s, sync, view } = start();
  const requestId = crypto.randomUUID();
  const action = { type: "startTimer", minutes: 3 } as const;
  s.send(
    dispatchCooking(
      CookAction.Acted({
        date,
        requestId,
        taskId: step.id,
        mealId: step.mealId,
        name: step.title,
        now: 100,
        action,
      }),
    ),
  ).resolve(Remember, undefined);
  const save = freezeSave(s, UpdateTask);
  s.keepPending("days");
  expect(view().timers).toMatchObject([{ id: requestId, endsAt: 180100 }]);
  const timer = { id: requestId, version: 1, status: "running" as const, startedAt: 450, endsAt: 180450 };
  const snapshot = snapshotOf({ ...day, sequence: 8, tasks: [{ ...step, timer }, neighbor] });
  save.answer({ _tag: "Saved", requestId, date, snapshot });
  sync(day);
  expect(view().timers).toMatchObject([timer]);
  s.send({
    _tag: "Saved",
    requestId: crypto.randomUUID(),
    date,
    snapshot: { ...snapshot, sequence: 100, timers: [] },
  });
  expect(view().timers).toMatchObject([timer]);
  s.loaded("days", { date }, { day: { ...day, sequence: 9 } });
  expect(view().timers).toEqual([]);
  expect(view().day.tasks).toEqual(day.tasks);
  save.noReplay();
});
