import { Effect, Schema, Stream } from "effect";
import { Component, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { GroceryItemSchema, newGrocery, ShoppingListItemSchema, type GroceryItem } from "../../domain";
import { icon } from "../../icons";
import { GrocerySearch } from "../../ingredient-matching";
import { Action } from "../State";

function findExtraMatches(groceries: readonly GroceryItem[], text: string) {
  const name = text.trim();
  const normalize = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();
  const key = normalize(name);

  const exact = groceries.filter((item) =>
    [item.name, ...item.aliases].some((alias) => normalize(alias) === key),
  );

  const matches = [...new Set([...exact, ...new GrocerySearch(groceries).candidates(name, name)])].slice(
    0,
    4,
  );

  return { exact: exact[0], matches };
}

const Search = Html.ref("HouseholdItem", "input");

const Message = UiSchema.TaggedEnum({
  ChangedSearch: {},
  PausedTyping: {},
  Refocused: {},
  Dispatched: { action: Action },
});

/** Delay suggestions, but Enter always resolves the current name or alias immediately. */
export const Extras = Html.component({
  name: "ShoppingExtras",
  props: Schema.Struct({
    listId: ShoppingListItemSchema.fields.listId,
    extra: Schema.String,
    groceries: Schema.Array(GroceryItemSchema),
    entries: Schema.Array(ShoppingListItemSchema),
    busy: Schema.Boolean,
    pending: Schema.Boolean,
    /** Changes when the household asks for the name field again, such as after adding from a dialog. */
    refocus: Schema.Number,
  }),
  model: Schema.Struct({
    generation: Schema.Number,
    found: Schema.NullOr(
      Schema.Struct({ exact: Schema.optional(GroceryItemSchema), matches: Schema.Array(GroceryItemSchema) }),
    ),
  }),
  message: Message,
  events: Action,
  restore: false,
}).make({
  init: () => ({ generation: 0, found: null }),
  onPropsChange: (props, previous) =>
    props.refocus && props.refocus !== previous.refocus
      ? Message.Refocused()
      : props.extra !== previous.extra || props.groceries !== previous.groceries
        ? Message.ChangedSearch()
        : undefined,
  subscriptions: ({ props, model }) => [
    !!props.extra.trim() &&
      Subscription.make("extra-search", model.generation, () =>
        Stream.fromEffect(Effect.as(Effect.sleep(200), Message.PausedTyping())),
      ),
  ],
  update: {
    ChangedSearch: ($) =>
      $.evolve({ generation: (n) => n + 1, found: $.props.extra.trim() ? $.model.found : null }),
    PausedTyping: ($) => $.evolve({ found: findExtraMatches($.props.groceries, $.props.extra) }),
    // Clearing the name also resets the suggestions.
    Refocused: ($) =>
      $.evolve({ generation: (n) => n + 1, found: null }).run(
        HtmlCommand.focus(Search, () => Component.noop),
      ),
    Dispatched: ($, { action }) =>
      action._tag === "AddedExisting"
        ? $.run(HtmlCommand.focus(Search, () => Component.noop)).emit(action)
        : $.emit(action),
  },
  view: (h, { found }) => {
    const { extra, groceries, entries, busy, pending } = h.props;

    const create = () =>
      Message.Dispatched({
        action: Action.Opened({
          modal: { kind: "grocery", item: newGrocery(extra.trim()), addToList: h.props.listId },
        }),
      });

    const add = (item: GroceryItem) => Message.Dispatched({ action: Action.AddedExisting({ item }) });

    return h.aside.class("shopping-side").children(
      h.section.class("extras-panel").children(
        h.h2("Add an item"),
        h.form
          .class("extra-form")
          .on("submit", () => {
            if (pending) return;
            const { exact } = findExtraMatches(groceries, extra);

            return exact ? add(exact) : create();
          })
          .children(
            h.input
              .ref(Search)
              .attrs({
                "aria-label": "New household item",
                type: "search",
                enterkeyhint: "go",
                placeholder: "Search or add, e.g. coffee",
                required: "",
                maxlength: "150",
                value: extra,
              })
              .value(extra)
              .on("input", ({ value }) => Message.Dispatched({ action: Action.EditedExtra({ value }) })),
            h.button
              .class("primary")
              .attr("aria-label", "Add household item")
              .disabled(busy || pending || !extra.trim())
              .children(icon(h, "Plus", 18)),
          ),
        found &&
          h.div
            .class("extra-matches")
            .attrs({ role: "group", "aria-label": "Matching groceries" })
            .children(
              found.matches.map((item, index) => {
                const included = entries.some((entry) => entry.groceryId === item.id);

                return h.button
                  .key(item.id)
                  .class("extra-match")
                  .attrs({
                    type: "button",
                    "aria-label": `Use existing ${item.name}`,
                    "aria-describedby": `extra-match-${index}`,
                  })
                  .disabled(busy)
                  .on("click", add(item))
                  .children(
                    h.span(
                      h.strong(item.name),
                      h.small
                        .id(`extra-match-${index}`)
                        .children(
                          item.aisle ? `Aisle ${item.aisle}` : "No aisle",
                          included && " · On this list",
                        ),
                    ),
                    h.span.class("extra-match-use").children("Add"),
                  );
              }),
              !found.exact &&
                h.div.class("extra-match-actions").children(
                  h.button
                    .attr("type", "button")
                    .class("secondary")
                    .disabled(busy || pending)
                    .on("click", create)
                    .children(icon(h, "Plus", 16), ` Create “${extra.trim()}”`),
                ),
            ),
      ),
    );
  },
});
