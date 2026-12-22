import { describe, expect, it, vi } from "vitest";
import { Schema } from "effect";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";
import { freezeSave } from "./saveRace";

// The telemetry module reads the page address when it loads.
vi.stubGlobal("location", new URL("http://localhost/?device=desktop"));

const { readRoute } = await import("../navigation");

const { dispatch, Hearth, Measure } = await import("./Hearth");

const { Arrive } = await import("./history");

const { emptyHousehold, householdView, Job, Message, RecordSave, Refresh, Write } =
  await import("./Household");

const { Action } = await import("./State");

const { shared } = await import("./model");

const { DateSchema, GroceryId } = await import("../domain");

const data = { ...emptyHousehold, shoppingOrder: { aisles: [], items: [], revision: "order-1" } };

const list = {
  revision: "list-1",
  id: "6f1c1a52-6f43-4c39-a8f6-1d2d1e0a9b11",
  date: DateSchema.make("2026-12-16"),
  label: "",
};

const start = () =>
  Story.start(Hearth, { device: "desktop", mobileLayout: false, route: readRoute("#/shopping") })
    .loaded("household", { data, through: 0 })
    .resolve(Measure, undefined)
    .resolve(Arrive, Component.noop)
    .resolve(Measure, undefined);

const writeArgs = Schema.Struct({ job: Job });

const jobs = (s: Story.Steps<typeof Hearth>) =>
  s.pending
    .filter((run) => run.command.name === "Hearth/Write")
    .map((run) => Schema.decodeUnknownSync(writeArgs)(run.command.args).job);

const rows = (s: Story.Steps<typeof Hearth>) =>
  householdView(s.queries.household, shared(s.model).pending).shoppingItems;

const receipt = (job: typeof Job.Type, outcome: "accepted" | "rejected" | "unknown") => ({
  operationId: job.operationId,
  path: "shopping-lists",
  close: false,
  toast: "",
  dequeued: 0,
  written: 0,
  outcome,
  error: outcome === "accepted" ? "" : `Rejected ${job.action._tag}`,
});

describe("Hearth", () => {
  it("leaves the reopened meal draft alone when the previous visit's save arrives", () => {
    const s = start();
    const route = { ...readRoute("#/plan"), view: "meal" as const };

    const visit = (index: number) =>
      s
        .send(Message.Visited({ action: "pop", route: index === 1 ? route : readRoute("#/plan"), index }))
        .resolve(Measure, undefined);

    const draft = () => shared(s.model).modal;
    visit(1);
    const opened = draft();

    if (opened?.kind !== "meal") throw new Error("Expected a meal draft");
    const meal = { ...opened.meal, note: "Soup" };
    s.send(dispatch(Action.SubmittedMeal({ meal })));
    const save = freezeSave(s, Write);
    const { job } = Schema.decodeUnknownSync(writeArgs)(save.original);
    expect(job.action).toMatchObject({ meal });
    save.compete(
      () => visit(2),
      () => visit(1),
    );
    const reopened = draft();
    expect(reopened).toMatchObject({ kind: "meal", meal: { note: "" } });
    expect(reopened).not.toEqual(opened);
    save.answer(Message.Written({ receipt: { ...receipt(job, "accepted"), close: true } }));
    s.resolve(RecordSave, undefined);
    expect(draft()).toEqual(reopened);
    save.noReplay();
  });

  it("shows a mixed receipt over an older read, beneath later edits, until a covering read", () => {
    const beans = GroceryId.make("beans"),
      oil = GroceryId.make("oil");

    const prior = {
      listId: list.id,
      groceryId: beans,
      packages: 3,
      checked: 0 as const,
      checkedAt: null,
      addedAt: "before",
      sources: [],
    };

    const sources = [{ title: "Stew" }];
    const neighbor = { ...prior, listId: crypto.randomUUID(), packages: 11 };
    const snapshot = { ...data, shoppingLists: [list], shoppingItems: [prior, neighbor] };
    const s = start().loaded("household", { data: snapshot, through: 0 }).resolve(Measure, undefined);
    s.send(
      dispatch(
        Action.AddedFromMeals({
          list,
          additions: [
            { groceryId: beans, packages: 2, replace: true, expectedPurchase: prior, sources },
            { groceryId: oil, sources },
          ],
        }),
      ),
    )
      .keepPending(Write)
      .resolve(Measure, undefined);
    const save = freezeSave(s, Write);
    const { job } = Schema.decodeUnknownSync(writeArgs)(save.original);
    const kept = { ...prior, packages: 5 };
    const inserted = { ...prior, groceryId: oil, packages: 1, sources, addedAt: "after" };

    const additions = {
      added: [oil],
      updated: [],
      unchanged: [],
      conflicts: [kept],
      items: [kept, inserted],
    };

    const answer = { ...receipt(job, "accepted"), additions };
    expect(rows(s)).toMatchObject([{ packages: 2 }, neighbor, { groceryId: oil }]);
    save.compete(
      () => {
        s.loaded(
          "household",
          { data: { ...snapshot, shoppingItems: [kept, neighbor] }, through: 0 },
          { patched: true },
        ).resolve(Measure, undefined);
        expect(rows(s)[0]).toEqual(kept);
      },
      () =>
        s.loaded("household", { data: snapshot, through: 0 }, { patched: true }).resolve(Measure, undefined),
    );
    save.answer(Message.Written({ receipt: answer }));
    s.resolve(RecordSave, undefined);
    expect(rows(s)).toEqual([kept, neighbor, inserted]);
    s.loaded("household", { data: snapshot, through: 0 }).resolve(Measure, undefined);
    s.send(Message.Written({ receipt: receipt(job, "rejected") }));
    expect(rows(s)).toEqual([kept, neighbor, inserted]);
    save.noReplay();
    s.send(dispatch(Action.ToggledChecked({ id: beans })));
    s.keepPending(Write).resolve(Measure, undefined);
    expect(rows(s)).toMatchObject([{ packages: 5, checked: 1 }, neighbor, inserted]);

    s.loaded(
      "household",
      {
        data: { ...snapshot, shoppingItems: [{ ...prior, packages: 7 }, neighbor] },
        through: 1,
      },
      { patched: true },
    );

    expect(rows(s)).toMatchObject([{ packages: 7, checked: 1 }, neighbor]);
  });

  it.each(["unknown", "rejected"] as const)(
    "reconciles a package change (%s) without resending it",
    (outcome) => {
      const id = GroceryId.make("rice");

      const item = {
        listId: list.id,
        groceryId: id,
        packages: 3,
        checked: 0 as const,
        checkedAt: null,
        addedAt: "before",
        sources: [],
      };

      const other = { ...item, groceryId: GroceryId.make("milk"), packages: 9 };
      const s = start();

      const load = (items: (typeof item)[], through = 0, patched = false) =>
        s
          .loaded(
            "household",
            { data: { ...data, shoppingLists: [list], shoppingItems: items }, through },
            { patched },
          )
          .resolve(Measure, undefined);

      load([item, other]);
      s.send(
        dispatch(
          Action.ChangedPackages({
            list,
            id,
            expectedPackages: 3,
            packages: 2,
            operationId: crypto.randomUUID(),
          }),
        ),
      ).resolve(Measure, undefined);
      const save = freezeSave(s, Write);
      const { job } = Schema.decodeUnknownSync(writeArgs)(save.original);
      expect(job).toMatchObject({
        edit: { listId: list.id, groceryId: id, expectedPackages: 3, packages: 2 },
      });
      save.compete(
        () => {
          load([other], 0, true);
          expect(rows(s)).toEqual([other]);
        },
        () => load([item, other], 0, true),
      );
      expect(rows(s)).toEqual([{ ...item, packages: 2 }, other]);
      save.answer(Message.Written({ receipt: receipt(job, outcome) }));
      s.resolve(RecordSave, undefined);
      s.send(Message.Written({ receipt: receipt(job, "accepted") }));
      load([item, other]);
      expect(rows(s)).toEqual([{ ...item, packages: outcome === "unknown" ? 2 : 3 }, other]);
      s.send(dispatch(Action.Retried())).resolve(Refresh, Component.noop);
      load([{ ...item, packages: 6 }, other], 1);
      expect(rows(s)).toEqual([{ ...item, packages: 6 }, other]);
      save.noReplay();
    },
  );

  it("reports only the matching operation, even for reversed, duplicate and unrelated receipts", () => {
    const s = start();

    for (const [id, packages] of [
      ["milk", 2],
      ["rice", 7],
    ] as const) {
      s.send(
        dispatch(
          Action.ChangedPackages({
            list,
            id: GroceryId.make(id),
            packages,
            expectedPackages: 1,
            operationId: crypto.randomUUID(),
          }),
        ),
      )
        .keepPending(Write)
        .resolve(Measure, undefined);
    }

    const [milk, rice] = jobs(s);
    const rejected = receipt(rice, "rejected");
    const accepted = receipt(milk, "accepted");
    s.send(Message.Written({ receipt: rejected }))
      .expectHas(RecordSave.make({ job: rice, receipt: rejected, refreshFailed: false }))
      .keepPending(RecordSave)
      .send(Message.Written({ receipt: rejected }))
      .send(Message.Written({ receipt: { ...rejected, operationId: crypto.randomUUID() } }))
      .send(Message.Written({ receipt: accepted }))
      .expectHas(RecordSave.make({ job: milk, receipt: accepted, refreshFailed: true }));
    expect(s.pending.filter((run) => run.command.name === "RecordSave")).toHaveLength(2);
  });

  it("does not open a created list on an older read or issue another write on Retry", () => {
    const s = start().send(
      dispatch(Action.SubmittedList({ list: { ...list, revision: null }, operationId: crypto.randomUUID() })),
    );

    const [job] = jobs(s);
    const answer = receipt(job, "accepted");
    s.resolve(Write, Message.Written({ receipt: answer }))
      .waitExpired(Write)
      .expectHas(RecordSave.make({ job, receipt: answer, refreshFailed: true }))
      .resolve(RecordSave, undefined);
    const previous = { ...list, id: crypto.randomUUID() };
    s.loaded("household", { data: { ...data, shoppingLists: [previous] }, through: 0 })
      .resolve(Measure, undefined)
      .expectNone();
    s.send(dispatch(Action.Retried())).expectExact(Refresh).resolve(Refresh, Component.noop);
    s.loaded("household", { data: { ...data, shoppingLists: [previous, list] }, through: 1 });
    expect(s.pending.find((run) => run.command.name === "ShowAddress")?.command.args).toEqual({
      hash: expect.stringContaining(list.id),
    });
  });
});
