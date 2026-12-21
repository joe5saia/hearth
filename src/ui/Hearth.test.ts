import { describe, expect, it, vi } from "vitest";
import { Schema } from "effect";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";

// The telemetry module reads the page address when it loads.
vi.stubGlobal("location", new URL("http://localhost/?device=desktop"));

const { readRoute } = await import("../navigation");

const { dispatch, Hearth, Measure } = await import("./Hearth");

const { Arrive } = await import("./history");

const { emptyHousehold, Job, Message, RecordSave, Refresh, Write } = await import("./Household");

const { Action } = await import("./State");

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

const receipt = (job: typeof Job.Type, outcome: "accepted" | "rejected") => ({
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
