import { Story } from "effect/ui/testing";
import { expect, it, vi } from "vitest";
import type { CookingDay } from "../../cooking-contract";
import { DateSchema } from "../../domain";
import { attempt, expectRetry, freezeSave } from "../saveRace";

vi.stubGlobal("location", new URL("http://localhost/?device=desktop"));

const { Agenda, ApplyDay, AdjustDay } = await import("./Agenda");

const { Cooking, dispatchCooking, CookAction, snapshotOf } = await import("../cooking");

const date = DateSchema.make("2026-12-19");

const meal = {
  id: "soup",
  date,
  recipeId: null,
  slot: "Dinner" as const,
  scale: 1,
  note: "Soup",
  revision: "meal",
};

const bread = { ...meal, id: "bread", note: "Bread" };

const dinner = { id: "dinner", label: "Dinner", serveAt: 1080 };

const day: CookingDay = {
  date,
  id: "sat",
  timeZone: "UTC",
  revision: "initial",
  sequence: 7,
  groups: [dinner],
  dishes: [{ mealId: "soup", title: "Soup", groupId: "dinner", revision: "meal", status: "current" }],
  tasks: [],
  unplannedMealIds: ["bread"],
};

function start(initial: CookingDay | null) {
  const s = Story.start(Agenda, { date, meals: [meal, bread] });

  const read = (day: CookingDay | null) =>
    s
      .loaded("day", { day })
      .sent(Cooking, dispatchCooking(CookAction.Synced({ date, snapshot: snapshotOf(day) })));

  read(initial);

  return { s, read };
}

it.each(["setup", "reconcile"])(
  "retries the reviewed %s, then waits for a covering day before allowing a new write",
  (kind) => {
    const initial = kind === "setup" ? null : day;
    const { s, read } = start(initial);

    const send = () =>
      kind === "setup"
        ? s.send({ _tag: "SubmittedSetup", timeZone: "UTC", requestId: crypto.randomUUID() })
        : s.send({ _tag: "Reconciled", requestId: crypto.randomUUID() });

    if (!initial) s.send({ _tag: "ToggledDish", mealId: bread.id });
    send();
    const save = freezeSave(s, ApplyDay);
    const first = attempt(save.original);
    expect(first.proposal).toMatchObject({
      date,
      expectedRevision: initial?.revision ?? null,
      draft: { dishes: initial ? [{ mealId: meal.id }, { mealId: bread.id }] : [{ mealId: meal.id }] },
    });
    save.compete(
      () => read(initial ? null : day),
      () => read(initial),
    );
    save.answer({
      _tag: "Answered",
      operationId: first.operationId,
      outcome: "unknown",
      day: null,
      error: "Not confirmed",
    });
    send();
    const retry = freezeSave(s, ApplyDay);
    const operationId = expectRetry(first, attempt(retry.original));
    s.send({
      _tag: "Answered",
      operationId: first.operationId,
      outcome: "rejected",
      day: null,
      error: "Old refusal",
    });
    const confirmed = { ...day, sequence: 9, revision: "new" };
    retry.answer({ _tag: "Answered", operationId, outcome: "accepted", day: confirmed, error: "" });
    read({ ...day, sequence: 8 });
    s.send({ _tag: "Reconciled", requestId: crypto.randomUUID() });
    retry.noReplay();
    read(confirmed);
    s.send({ _tag: "SubmittedSetup", timeZone: "UTC", requestId: crypto.randomUUID() });
    retry.noReplay();
    s.send({ _tag: "Reconciled", requestId: crypto.randomUUID() });
    const next = attempt(freezeSave(s, ApplyDay).original);
    expect(next.identity).not.toBe(first.identity);
    expect(next.proposal).toMatchObject({ expectedRevision: "new" });
  },
);

it("keeps a reopened serving time when a previous move settles and rejects a stale answer during retry", () => {
  const { s, read } = start(day);

  const open = (by: number) =>
    s
      .send({
        _tag: "OpenedServe",
        groupId: dinner.id,
        serveAt: dinner.serveAt,
        schedule: JSON.stringify([day.groups, []]),
      })
      .send({ _tag: "NudgedServe", by });

  const send = () => s.send({ _tag: "SubmittedServe", requestId: crypto.randomUUID() });
  open(15);
  send();
  const save = freezeSave(s, AdjustDay);
  const first = attempt(save.original);
  expect(first.proposal).toMatchObject({
    date,
    expectedRevision: "initial",
    adjustments: [{ groupId: "dinner", serveAt: 1095 }],
  });
  save.compete(
    () => read(null),
    () => read(day),
  );
  save.answer({
    _tag: "Answered",
    operationId: first.operationId,
    outcome: "unknown",
    day: null,
    error: "Not confirmed",
  });
  send();
  const retry = freezeSave(s, AdjustDay);
  const operationId = expectRetry(first, attempt(retry.original));
  s.send({
    _tag: "Answered",
    operationId: first.operationId,
    outcome: "rejected",
    day: null,
    error: "Old refusal",
  });
  send();
  retry.compete(
    () => s.send({ _tag: "ClosedDialog" }),
    () => open(30),
  );
  retry.answer({ _tag: "Answered", operationId, outcome: "accepted", day, error: "" });
  send();
  const next = attempt(freezeSave(s, AdjustDay).original);
  expect(next.identity).not.toBe(first.identity);
  expect(next.proposal).toMatchObject({ adjustments: [{ groupId: "dinner", serveAt: 1110 }] });
});
