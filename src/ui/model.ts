import { Schema, Struct } from "effect";
import type { Command, Component, Router } from "effect/ui";
import type { Household } from "../domain";
import { MealSchema } from "../domain";
import type { Arrive } from "./history";
import { Job, type Message, type Refresh, type Write } from "./Household";
import { LocationState, State } from "./State";

/**
 * Private provider state. The household lives in the query cache, not here, and no draft or pending write goes
 * into history.
 */
export const Model = Schema.Struct({
  ...Struct.omit(State.fields, ["data"]),
  index: Schema.Number,
  entry: Schema.Number,
  entries: Schema.Record(Schema.String, LocationState),
  drafts: Schema.Record(Schema.String, Schema.toEncoded(MealSchema)),
  resuming: Schema.Boolean,
  pending: Schema.Array(Job),
});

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
