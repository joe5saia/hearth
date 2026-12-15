import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { GroceryItemSchema } from "../../domain";
import { Dialog } from "../Dialog";
import { GroceryForm } from "../groceries";
import { Action } from "../State";

const item = Schema.toEncoded(GroceryItemSchema);

const product = Schema.Struct({ index: Schema.Number, item });

/** A grocery draft belongs to one ingredient, even when multiple rows link the same product. */
export const Product = UiSchema.TaggedEnum({ Opened: product.fields, Closed: {} });

/** Scope this provider to the outer dialog so the two native forms are siblings. */
export const RecipeEditor = Html.component({
  name: "RecipeEditor",
  restore: false,
  model: Schema.NullOr(product),
  message: Product,
  shares: { value: ({ model }) => model, receives: ["Opened", "Closed"] },
}).make({
  init: () => null,
  update: {
    Opened: (_, { index, item }) => ({ index, item }),
    Closed: () => null,
  },
});

const Message = UiSchema.TaggedEnum({ Submitted: { item }, Cancelled: {}, Recovered: { id: Schema.String } });

/** Nested writes leave the parent draft mounted and report their result through household state. */
export const ProductDialog = Html.component({
  name: "ProductDialog",
  props: Schema.Struct({
    fullScreen: Schema.Boolean,
    aisles: Schema.Array(Schema.String),
    busy: Schema.Boolean,
    error: Schema.String,
    recover: Schema.Boolean,
  }),
  model: Schema.Null,
  reads: { product: RecipeEditor },
  message: Message,
  events: Action,
}).make({
  init: () => null,
  update: {
    Submitted: ($, { item }) => $.emit(Action.SubmittedGrocery({ item, nested: true })),
    Cancelled: ($) => $.send(RecipeEditor, Product.Closed()),
    Recovered: ($, { id }) => $.emit(Action.RecoveredGrocery({ id })),
  },
  view: (h) => {
    if (!h.reads.product) return h.text("");
    const { item } = h.reads.product;
    const { fullScreen, aisles, busy, error, recover } = h.props;

    return Dialog(h, {
      title: "Grocery item for ingredient",
      fullScreen,
      close: Message.Cancelled(),
      recover: recover ? Message.Recovered({ id: item.id }) : undefined,
      loading: busy,
      children: [
        GroceryForm(h, {
          key: `${item.id}:${item.revision ?? "new"}`,
          props: { item, aisles, busy, error, removable: false },
          onEmit: {
            Submitted: ({ item }) => Message.Submitted({ item }),
            Cancelled: () => Message.Cancelled(),
            Removed: () => undefined,
          },
        }),
      ],
    });
  },
});
