import { Effect, Schema, Stream } from "effect";
import { Component, Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  compareAisles,
  displayAmount,
  SavedGrocerySchema,
  PackageCountSchema,
  savedOrder,
  ShoppingListItemSchema,
  ShoppingListSchema,
  SavedShoppingOrderSchema,
  type ShoppingItem,
} from "../../domain";
import { icon } from "../../icons";
import { Action, LocationState, OperationId, State } from "../State";
import { Reorder, ReorderList } from "../Reorder";

const Props = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      name: Schema.String,
      grocery: SavedGrocerySchema,
      entry: Schema.optional(ShoppingListItemSchema),
    }),
  ),
  groceries: Schema.Array(SavedGrocerySchema),
  order: SavedShoppingOrderSchema,
  list: ShoppingListSchema,
  mode: LocationState.fields.mode,
  busy: Schema.Boolean,
  result: State.fields.inlineResult,
});

const Draft = UiSchema.TaggedEnum({
  Aisle: { aisle: Schema.String, name: Schema.String, saving: Schema.optional(OperationId) },
  Amount: {
    key: Schema.String,
    expectedPackages: PackageCountSchema,
    value: Schema.String,
    saving: Schema.optional(OperationId),
  },
});

const Message = UiSchema.TaggedEnum({
  Edited: { draft: Draft },
  Canceled: {},
  Reconciled: {},
  Dispatched: { action: Action },
  Moved: { source: Schema.String, target: Schema.String },
});

const FocusInput = Mount.make("FocusShoppingEditor", {}, (input: HTMLInputElement) =>
  Effect.sync(() => {
    input.focus();

    return Component.noop;
  }),
);

const ReturnFocus = Mount.make(
  "ReturnAmountFocus",
  { args: { editing: Schema.Boolean } },
  (root: HTMLDivElement, _, changes) => {
    let trigger: HTMLButtonElement | null = null;

    return Stream.runForEach(changes, ({ editing }) =>
      Effect.sync(() => {
        if (editing) trigger = root.querySelector("button.purchase-amount[aria-expanded=true]");
        else trigger?.focus();
      }),
    ).pipe(Effect.as(Component.noop));
  },
);

const validCount = Schema.is(PackageCountSchema);

const aisleName = (aisle: string) => (aisle ? `Aisle ${aisle}` : "No aisle assigned");

function storeAisles({ groceries, order }: typeof Props.Type) {
  return [...new Set(groceries.map((item) => item.aisle))].sort(
    (a, b) => savedOrder(a, b, order.aisles) || compareAisles(a, b),
  );
}

function movedOrder(props: typeof Props.Type, source: string, target: string) {
  const { mode, groceries, order } = props;
  const key = (item: typeof SavedGrocerySchema.Type) => JSON.stringify(["grocery", item.id]);

  // Even in a filtered aisle, insert relative to the neighbor in the entire store catalog.
  const next =
    mode === "arrange"
      ? storeAisles(props)
      : [...groceries]
          .sort(
            (a, b) =>
              savedOrder(key(a), key(b), order.items) ||
              a.name.localeCompare(b.name) ||
              a.id.localeCompare(b.id),
          )
          .map(key);

  const index = next.indexOf(source);
  const other = next.indexOf(target);
  next.splice(index, 1);
  next.splice(other, 0, source);

  return mode === "arrange" ? { ...order, aisles: next } : { ...order, items: next };
}

type Builder = Html.H<typeof Message.Type>;

function grip(h: Builder, label: string, disabled: boolean) {
  return h.button
    .class("route-drag")
    .attr("aria-label", label)
    .disabled(disabled)
    .children(icon(h, "GripVertical", 18));
}

function rename(h: Builder, draft: typeof Draft.cases.Aisle.Type, busy: boolean) {
  return h.form
    .class("aisle-rename")
    .on("submit", () =>
      busy
        ? undefined
        : Message.Dispatched({
            action: Action.RenamedAisle({
              from: draft.aisle,
              to: draft.name,
              operationId: crypto.randomUUID(),
            }),
          }),
    )
    .on("keydown", ({ key }) => (key === "Escape" && !busy ? Message.Canceled() : undefined), {
      preventDefault: true,
    })
    .children(
      h.input
        .attrs({ "aria-label": "Aisle name", maxlength: "150", required: "", value: draft.name })
        .value(draft.name)
        .disabled(busy)
        .onMount(FocusInput())
        .on("input", ({ value }) => Message.Edited({ draft: { ...draft, name: value } })),
      h.button
        .class("primary")
        .disabled(busy || !draft.name.trim())
        .children("Save"),
      h.button
        .class("secondary")
        .attr("type", "button")
        .disabled(busy)
        .on("click", Message.Canceled())
        .children("Cancel"),
    );
}

function aisleEditor(
  h: Builder,
  aisles: string[],
  busy: boolean,
  draft: typeof Draft.cases.Aisle.Type | null,
) {
  const locked = busy || draft !== null;

  return h.div.class("route-editor aisles-only").children(
    !aisles.length && h.p("Add grocery items to arrange your store route."),
    aisles.map((aisle, index) => {
      const name = aisleName(aisle);

      const move = (direction: -1 | 1) => {
        const target = aisles[index + direction];

        return h.button
          .class("icon-button")
          .attrs({ type: "button", "aria-label": `Move ${name} ${direction < 0 ? "up" : "down"}` })
          .disabled(locked || target === undefined)
          .on("click", () => Message.Moved({ source: aisle, target }))
          .children(icon(h, direction < 0 ? "ArrowUp" : "ArrowDown", 17));
      };

      return h.section
        .key(aisle)
        .class("route-aisle")
        .attrs({
          "data-reorder-aisle": "true",
          "data-reorder-group": "true",
          "aria-label": `Arrange ${name}`,
        })
        .children(
          h.div.class("aisle-heading").children(
            draft?.aisle === aisle ? rename(h, draft, busy) : h.h3.class("aisle-title").children(name),
            h.div.class("aisle-tools").children(
              aisles.length > 1 && grip(h, `Drag ${name}`, locked),
              draft?.aisle !== aisle &&
                h.button
                  .class("icon-button")
                  .attr("aria-label", `Rename ${name}`)
                  .disabled(locked)
                  .on("click", Message.Edited({ draft: Draft.Aisle({ aisle, name: aisle }) }))
                  .children(icon(h, "Pencil", 17)),
              h.div.class("route-move").children(move(-1), move(1)),
            ),
          ),
        );
    }),
  );
}

function amountEditor(
  h: Builder,
  item: ShoppingItem<typeof SavedGrocerySchema.Type>,
  draft: typeof Draft.cases.Amount.Type,
  props: typeof Props.Type,
) {
  const locked = !!draft.saving || props.busy;
  const packages = Number(draft.value);
  const disabled = locked || !item.entry || !validCount(packages);

  return h.form
    .class("purchase-amount-editor")
    .on("submit", () =>
      disabled
        ? undefined
        : Message.Dispatched({
            action: Action.ChangedPackages({
              list: props.list,
              id: item.grocery.id,
              packages,
              expectedPackages: draft.expectedPackages,
              operationId: crypto.randomUUID(),
            }),
          }),
    )
    .on("keydown", ({ key }) => (key === "Escape" && !locked ? Message.Canceled() : undefined), {
      preventDefault: true,
    })
    .children(
      h.label(
        "Packages to buy",
        h.input
          .attrs({
            type: "number",
            min: "1",
            max: "1000000",
            step: "1",
            required: "",
            "aria-label": `Packages to buy for ${item.name}`,
            value: draft.value,
          })
          .value(draft.value)
          .disabled(locked)
          .onMount(FocusInput())
          .on("input", ({ value }) => Message.Edited({ draft: { ...draft, value } })),
      ),
      h.span
        .class("field-hint")
        .children(
          item.entry
            ? `${displayAmount(item.grocery)} per package`
            : "This item is no longer on the list. Cancel to return to List Builder.",
        ),
      h.div(
        h.button
          .class("primary")
          .disabled(disabled)
          .children(draft.saving ? "Saving…" : "Save"),
        h.button
          .class("secondary")
          .attr("type", "button")
          .disabled(locked)
          .on("click", Message.Canceled())
          .children("Cancel"),
      ),
    );
}

function row(
  h: Builder,
  props: typeof Props.Type,
  item: ShoppingItem<typeof SavedGrocerySchema.Type>,
  reorderable: boolean,
  draft: typeof Draft.cases.Amount.Type | null,
) {
  const { entry, grocery, key, name } = item;
  const shop = props.mode === "focus";
  const builder = props.mode === "builder";
  const checked = shop && entry?.checked === 1;
  const packages = entry?.packages ?? 1;
  const locked = props.busy || draft !== null;
  const id = `shopping-check-${grocery.id}`;
  const offList = builder && !entry;

  return h.div
    .key(key)
    .class(
      `purchase-row ${offList ? "off-list" : checked ? "checked" : ""}${shop ? " no-details" : ""}${reorderable ? " has-drag" : ""}`,
    )
    .attr("data-reorder-row", "true")
    .children(
      reorderable && grip(h, `Drag ${name} within ${aisleName(grocery.aisle)}`, locked),
      h.div.class("shopping-item").children(
        shop
          ? [
              h.input
                .id(id)
                .attrs({
                  type: "checkbox",
                  "aria-label": `Picked up ${name}`,
                  checked: checked ? "" : undefined,
                })
                .checked(checked)
                .disabled(locked)
                .on("change", Message.Dispatched({ action: Action.ToggledChecked({ id: grocery.id }) })),
              h.label
                .class("custom-check")
                .attr("for", id)
                .children(icon(h, "Check", 15)),
            ]
          : h.button
              .class("membership-button", builder && !!entry && "on-list")
              .attrs({
                type: "button",
                "aria-label": entry ? `Remove ${name} from this list` : `Add ${name} to this list`,
                "aria-pressed": builder ? `${!!entry}` : undefined,
              })
              .disabled(builder ? props.busy : locked)
              .on(
                "click",
                Message.Dispatched({
                  action: entry
                    ? Action.RemovedFromList({ entry, name })
                    : Action.AddedToList({ item: grocery }),
                }),
              )
              .children(icon(h, builder ? (entry ? "Check" : "Plus") : "X", 16)),
        h.span.class("item-info").children(
          h.span.class("item-heading").children(
            shop ? h.label.attr("for", id).children(h.strong(name)) : h.strong(name),
            offList
              ? h.span.class("purchase-amount").children(displayAmount(grocery))
              : h.button
                  .class("purchase-amount")
                  .attrs({
                    "aria-label": `Edit amount for ${name}`,
                    "aria-expanded": `${draft?.key === key}`,
                  })
                  .disabled(locked || checked)
                  .on(
                    "click",
                    Message.Edited({
                      draft: Draft.Amount({ key, expectedPackages: packages, value: String(packages) }),
                    }),
                  )
                  .children(
                    packages > 1 && `${packages} × `,
                    displayAmount(grocery),
                    !checked && icon(h, "Pencil", 13),
                  ),
          ),
          !builder &&
            !!entry?.sources.length &&
            h.small
              .class("purchase-sources")
              .children(entry.sources.map((source) => source.title).join(" · ")),
        ),
      ),
      draft?.key === key && amountEditor(h, item, draft, props),
      !shop &&
        h.details.class("purchase-details").children(
          h.summary.attr("aria-label", `Details for ${name}`).children(icon(h, "ChevronDown", 18)),
          h.div.class("purchase-links").children(
            grocery.url &&
              h.a
                .attrs({ href: grocery.url, target: "_blank", rel: "noreferrer" })
                .children("Store product ", icon(h, "ExternalLink", 13)),
            h.button
              .class("text-button")
              .disabled(draft !== null)
              .on(
                "click",
                Message.Dispatched({ action: Action.Opened({ modal: { kind: "grocery", item: grocery } }) }),
              )
              .children(icon(h, "Pencil", 13), " Edit product"),
          ),
        ),
    );
}

function groups(h: Builder, props: typeof Props.Type, draft: typeof Draft.cases.Amount.Type | null) {
  const { items, mode } = props;
  const aisles = [...new Set(items.map((item) => item.grocery.aisle))];

  return h.div
    .class("purchase-groups")
    .onMount(ReturnFocus({ editing: draft !== null }))
    .children(
      aisles.map((aisle) => {
        const all = items.filter((item) => item.grocery.aisle === aisle);
        const name = aisleName(aisle);

        return h.section
          .key(aisle)
          .class("purchase-group")
          .attrs({ "data-reorder-group": "true", "aria-label": name })
          .children(
            h.div
              .class("aisle-heading")
              .children(
                h.h3(name),
                h.span(
                  mode === "builder"
                    ? `${all.filter((item) => item.entry).length} on list`
                    : mode === "focus"
                      ? `${all.filter((item) => item.entry?.checked !== 1).length} left`
                      : String(all.length),
                ),
              ),
            all.map((item) => row(h, props, item, all.length > 1, draft)),
          );
      }),
    );
}

// A filtered row has no Cancel button. List Builder can still show a removed item's draft for recovery.
function visibleDraft(props: typeof Props.Type, draft: typeof Draft.Type | null) {
  if (!draft) return null;

  if (draft._tag === "Aisle")
    return props.groceries.some((item) => item.aisle === draft.aisle) ? draft : null;

  return props.items.some((item) => item.key === draft.key) ? draft : null;
}

/** A list and mode own one visible editor. Only its own result can settle a pending submission. */
export const ShoppingItems = Html.component({
  name: "ShoppingItems",
  props: Props,
  model: Schema.Struct({ draft: Schema.NullOr(Draft) }),
  message: Message,
  events: Action,
  restore: false,
}).make({
  init: () => ({ draft: null }),
  onPropsChange: () => Message.Reconciled(),
  update: {
    Edited: ($, { draft }) => $.evolve({ draft }),
    Canceled: ($) => $.evolve({ draft: null }),
    Reconciled: ($) => {
      const { result } = $.props;
      const draft = visibleDraft($.props, $.model.draft);

      if (draft && result && draft.saving === result.operationId)
        return $.evolve({ draft: result.ok ? null : { ...draft, saving: undefined } });

      return draft === $.model.draft ? $.model : $.evolve({ draft });
    },
    Dispatched: ($, { action }) => {
      const { draft } = $.model;

      if (draft && (action._tag === "ChangedPackages" || action._tag === "RenamedAisle"))
        return $.evolve({ draft: { ...draft, saving: action.operationId } }).emit(action);

      return $.emit(action);
    },
    Moved: ($, { source, target }) =>
      $.emit(Action.Reordered({ order: movedOrder($.props, source, target) })),
  },
  view: (h, model) => {
    const { mode, items, order, busy } = h.props;
    const draft = visibleDraft(h.props, model.draft);
    const aisles = mode === "arrange" ? storeAisles(h.props) : null;
    const keys = aisles ?? items.map((item) => item.key);

    return ReorderList(h)
      .style({ display: "block" })
      .on("reordered", Message.Moved)
      .onMount(Reorder({ keys, mode, order: JSON.stringify([order.aisles, order.items]), direct: false }))
      .children(
        aisles
          ? aisleEditor(h, aisles, busy, draft?._tag === "Aisle" ? draft : null)
          : groups(h, h.props, draft?._tag === "Amount" ? draft : null),
      );
  },
});
