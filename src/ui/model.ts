import { Schema, Struct } from "effect";
import type { Command, Component, Router } from "effect/ui";
import type { Household } from "../domain";
import { MealSchema } from "../domain";
import type { Arrive } from "./history";
import { Pending, Recovery, type Message, type Refresh, type Write } from "./Household";
import { LocationState, State } from "./State";

/**
 * Private provider state. The household lives in the query cache, not here, and no draft or pending write goes
 * into history.
 */
export const Model = Schema.Struct({
  ...Struct.omit(State.fields, ["data", "busy", "shoppingPending"]),
  index: Schema.Number,
  entry: Schema.Number,
  entries: Schema.Record(Schema.String, LocationState),
  drafts: Schema.Record(Schema.String, Schema.toEncoded(MealSchema)),
  resuming: Schema.Boolean,
  issued: Schema.Number,
  pending: Schema.Array(Pending),
  recovery: Schema.NullOr(Recovery),
});

// A closing form and an optimistic shopping edit can finish on acknowledgement alone. Other editors need
// the new record or revision. An unknown write always needs a read before the editor can submit again.
export function needsRead({ job, receipt }: typeof Pending.Type) {
  return !!receipt && (receipt.outcome === "unknown" || (!receipt.close && !("edit" in job)));
}

/** A failed read leaves no write in flight, so it must not keep the unload or dialog guard up. */
export function saving({ pending, recovery }: typeof Model.Type) {
  const running = pending.filter(({ receipt }) => !receipt);

  return {
    busy: !!recovery || running.some(({ job }) => !("edit" in job) || job.action._tag === "AddedFromMeals"),
    shoppingPending: running.filter(({ job }) => "edit" in job).length,
  };
}

/** Keep a failed read actionable even if navigation or another save clears the page error. */
export function shared(model: typeof Model.Type) {
  const active = saving(model);

  const waiting =
    model.pending.find(({ receipt }) => receipt?.outcome === "unknown") ??
    model.pending.find(({ receipt }) => receipt);

  const busy = active.busy || model.pending.some(needsRead);

  const retryRead = waiting
    ? waiting.receipt?.error ||
      ("edit" in waiting.job
        ? "Your shopping change was saved, but the household could not be refreshed. Retry to refresh the list."
        : "Your change was saved, but the household could not be refreshed. Retry to refresh the list.")
    : "";

  return {
    ...model,
    shoppingPending: active.shoppingPending,
    busy,
    retryRead,
    error: model.error || (model.modal ? "" : retryRead),
  };
}

/**
 * The fresh top-level copy one update may change, with the cached household it reads. Nested values belong to
 * previous snapshots.
 */
export type Next = { -readonly [K in keyof typeof Model.Type]: (typeof Model.Type)[K] } & {
  readonly data: Household;
};

/** Commands issued together by one transition, after its model has been published. */
export type Commands = Command.Command<
  typeof Message.Type | Component.Noop,
  Write | Refresh | Arrive | Router.Services
>[];
