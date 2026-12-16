import { describe, expect, it, vi } from "vitest";
import { Story } from "effect/ui/testing";
import type { Job } from "./Household";

// The telemetry module reads the page address when it loads.
vi.stubGlobal("location", new URL("http://localhost/?device=desktop"));

const { readRoute } = await import("../navigation");

const { dispatch, Hearth, Measure } = await import("./Hearth");

const { Message, RecordSave, Write } = await import("./Household");

const { Action } = await import("./State");

const { DateSchema } = await import("../domain");

const list = {
  id: "6f1c1a52-6f43-4c39-a8f6-1d2d1e0a9b11",
  revision: "r1",
  date: DateSchema.make("2026-12-16"),
  label: "",
};

// Saves run one at a time behind each other; any of them can be rejected after another was accepted.
const written = (job: typeof Job.Type, acknowledged: boolean) =>
  Message.Written({
    receipt: {
      operationId: "00000000-0000-4000-8000-000000000000",
      path: "x",
      close: false,
      toast: "",
      dequeued: 0,
      written: 0,
      acknowledged,
      status: acknowledged ? undefined : 409,
      error: acknowledged ? "" : `Rejected ${job.action._tag}`,
    },
  });

describe("Hearth", () => {
  it("reports every save against the change that made it, in any order of results", () => {
    Story.explore(
      Hearth,
      { device: "desktop", mobileLayout: false, route: readRoute("#/shopping") },
      {
        messages: [
          dispatch(Action.DeletedList({ list })),
          dispatch(Action.RenamedAisle({ from: "Dairy", to: "Fridge" })),
        ],
        commands: [
          [Write, { success: ({ job }) => [written(job, true), written(job, false)] }],
          // Telemetry only; it never answers.
          [Measure, {}],
          [RecordSave, {}],
        ],
        invariant: ({ model, pending }) => {
          const writes = pending.filter((run) => run.command.name === "Hearth/Write");

          // The provider's queue is exactly the saves still running, oldest first.
          expect(model.pending.map((job) => job.action)).toEqual(
            // SAFETY: only Write runs are named "Hearth/Write", and Write's args are `{ job }`.
            writes.map((run) => (run.command.args as { job: typeof Job.Type }).job.action),
          );
          expect(model.busy).toBe(model.pending.length > 0);
        },
        // Each result completes the oldest save and shows that save's outcome.
        transition: ({ before, after, message }) => {
          if (message._tag !== "Written") return;
          const [oldest] = before.pending;
          expect(after.result?.action).toBe(oldest?.action._tag);

          if (message.receipt.acknowledged) expect(after.error).not.toMatch(/^Rejected/);
          else expect(after.error).toBe(`Rejected ${oldest?.action._tag}`);
        },
        depth: 5,
      },
    );
  });
});
