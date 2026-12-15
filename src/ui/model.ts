import { Schema } from "effect";
import type { Command, Component, Router } from "effect/ui";
import { HouseholdSchema, MealSchema } from "../domain";
import { Job, type Load, type Write, type Message } from "./Household";
import { LocationState, State } from "./State";

/** Private provider state. In particular no draft, household snapshot or pending write goes into history. */
export const Model = Schema.Struct({
  ...State.fields,
  index: Schema.Number,
  entry: Schema.Number,
  entries: Schema.Record(Schema.String, LocationState),
  drafts: Schema.Record(Schema.String, Schema.toEncoded(MealSchema)),
  sequence: Schema.Number,
  epoch: Schema.Number,
  revision: Schema.Number,
  resuming: Schema.Boolean,
  pending: Schema.Array(Job),
  confirmed: Schema.Struct({
    shoppingOrder: HouseholdSchema.fields.shoppingOrder,
    shoppingItems: HouseholdSchema.fields.shoppingItems,
  }),
});

/** Only the fresh top-level copy for this update is writable. Nested values belong to previous snapshots. */
export type Next = { -readonly [K in keyof typeof Model.Type]: (typeof Model.Type)[K] };

/** Commands issued together by one transition, after its model has been published. */
export type Commands = Command.Command<
  typeof Message.Type | Component.Noop,
  Load | Write | Router.Services
>[];
