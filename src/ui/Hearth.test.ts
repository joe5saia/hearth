import { describe, expect, it, vi } from "vitest";
import { Story } from "effect/ui/testing";
import type { Job } from "./Household";

// The telemetry module reads the page address when it loads.
vi.stubGlobal("location", new URL("http://localhost/?device=desktop"));

const { readRoute } = await import("../navigation");

const { dispatch, Hearth, Measure } = await import("./Hearth");

const { Arrive } = await import("./history");

const { Message, RecordSave, Write, WriteRejected } = await import("./Household");

const { Action } = await import("./State");

const { DateSchema, GroceryId } = await import("../domain");

const list = {
  id: "6f1c1a52-6f43-4c39-a8f6-1d2d1e0a9b11",
  revision: "r1",
  date: DateSchema.make("2026-12-16"),
  label: "",
};

const receipt = (job: typeof Job.Type, acknowledged: boolean, status?: number) => ({
  operationId: "00000000-0000-4000-8000-000000000000" as const,
  path: "x",
  close: false,
  toast: "",
  dequeued: 0,
  written: 0,
  acknowledged,
  status,
  error: acknowledged ? "" : `Rejected ${job.action._tag}`,
});

// Saves run one at a time behind each other; any of them can be accepted, rejected after a reread (a conflict),
// or rejected at once (a failure that fails the run).
const written = (job: typeof Job.Type, acknowledged: boolean) =>
  Message.Written({ receipt: receipt(job, acknowledged, acknowledged ? undefined : 409) });

const unanswered = (jobs: ReadonlyArray<typeof Job.Type>) =>
  jobs.flatMap((job) => ("edit" in job ? [job.edit] : []));

describe("Hearth", () => {
  it("reports every save against the change that made it, in any order of results", () => {
    Story.explore(
      Hearth,
      { device: "desktop", mobileLayout: false, route: readRoute("#/shopping") },
      {
        messages: [
          dispatch(Action.ChangedPackages({ list, id: GroceryId.make("milk"), packages: 2 })),
          dispatch(Action.RenamedAisle({ from: "Dairy", to: "Fridge" })),
          Message.Loaded(),
        ],
        commands: [
          [
            Write,
            {
              success: ({ job }) => [written(job, true), written(job, false)],
              error: ({ job }) => [new WriteRejected({ receipt: receipt(job, false, 500) })],
            },
          ],
          // Telemetry only; it never answers.
          [Measure, {}],
          [RecordSave, {}],
          // The first household opens the route's dialog in place.
          [Arrive, {}],
        ],
        invariant: ({ model, pending }) => {
          const writes = pending.filter((run) => run.command.name === "Hearth/Write");

          // The provider's queue is exactly the saves still running, oldest first.
          expect(model.pending.map((job) => job.action)).toEqual(
            // SAFETY: only Write runs are named "Hearth/Write", and Write's args are `{ job }`.
            writes.map((run) => (run.command.args as { job: typeof Job.Type }).job.action),
          );
          // Shopping taps never block the page; other saves do until they're reported.
          expect(model.busy).toBe(model.pending.some((job) => !("edit" in job)));
          // Shopping edits still on their way are what the overlay ends with, so a failed reread still shows them.
          const pendingEdits = unanswered(model.pending);
          expect(model.unconfirmed.slice(model.unconfirmed.length - pendingEdits.length)).toEqual(
            pendingEdits,
          );
        },
        // Each result completes the oldest save and shows that save's outcome.
        transition: ({ before, after, message }) => {
          // A household read holds every accepted edit, so only those still unanswered stay.
          if (message._tag === "Loaded") expect(after.unconfirmed).toEqual(unanswered(before.pending));

          if (message._tag !== "Written") return;
          const [oldest] = before.pending;

          // An accepted edit stays shown until a household read holds it; a rejected one leaves at once.
          if (oldest && "edit" in oldest)
            expect(after.unconfirmed.length).toBe(
              before.unconfirmed.length - (message.receipt.acknowledged ? 0 : 1),
            );

          expect(after.result?.action).toBe(oldest?.action._tag);

          // A later tap on the same item supersedes a rejected one, which then shows no error of its own.
          const superseded = !!oldest && "edit" in oldest && unanswered(before.pending).length > 1;

          // An accepted save adds no rejection; one shown earlier stays until the next change is made.
          if (message.receipt.acknowledged) {
            if (after.error.startsWith("Rejected")) expect(after.error).toBe(before.error);
          } else if (!superseded) expect(after.error).toBe(`Rejected ${oldest?.action._tag}`);
        },
        depth: 5,
      },
    );
  });
});
