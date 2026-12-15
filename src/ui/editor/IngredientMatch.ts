import { Schema, Stream } from "effect";
import { Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { displayAmount, GroceryItemSchema, newGrocery, UnitSchema } from "../../domain";
import { matchGrocery } from "../../groceries";
import { icon } from "../../icons";

const Message = UiSchema.TaggedEnum({
  Focused: {},
  Searched: { value: Schema.String },
  Dismissed: {},
  PressedEnter: {},
  Selected: { id: Schema.NullishOr(Schema.String) },
  Edited: { item: Schema.toEncoded(GroceryItemSchema) },
});

const Events = UiSchema.TaggedEnum({
  Selected: { id: Schema.NullishOr(Schema.String) },
  Edited: { item: Schema.toEncoded(GroceryItemSchema) },
});

// Only the open results own a document listener. The search box is inside the matcher too.
const Outside = Mount.makeStream("editor/OutsideMatch", {}, (results: HTMLDivElement) =>
  Stream.fromEventListener<PointerEvent>(document, "pointerdown").pipe(
    Stream.filter(({ target }) => target instanceof Node && !results.parentElement?.contains(target)),
    Stream.map(() => Message.Dismissed()),
  ),
);

/** A row keeps its own search even after dismissal. Selecting a link clears it. */
export const IngredientMatch = Html.component({
  name: "IngredientMatch",
  restore: false,
  props: Schema.Struct({
    index: Schema.Number,
    item: Schema.Struct({
      name: Schema.String,
      unit: UnitSchema,
      groceryItemId: Schema.optional(Schema.NullOr(Schema.String)),
      grocerySuggestions: Schema.optional(Schema.Array(Schema.String)),
    }),
    groceries: Schema.Array(GroceryItemSchema),
    busy: Schema.Boolean,
  }),
  model: Schema.Struct({ query: Schema.String, open: Schema.Boolean }),
  message: Message,
  events: Events,
}).make({
  init: () => ({ query: "", open: false }),
  update: {
    Focused: ($) => $.evolve({ open: true }),
    Searched: ($, { value }) => $.evolve({ query: value, open: true }),
    Dismissed: ($) => $.evolve({ open: false }),
    PressedEnter: ($) => $.model,
    Selected: ($, message) => $.evolve({ query: "", open: false }).emit(message),
    Edited: ($, message) => $.evolve({ open: false }).emit(message),
  },
  view: (h, { query, open }) => {
    const { item, groceries, index, busy } = h.props;
    const automatic = item.groceryItemId === undefined ? matchGrocery(item.name, groceries) : undefined;
    const linked = automatic ?? groceries.find((entry) => entry.id === item.groceryItemId);

    const suggestions = (item.grocerySuggestions ?? []).flatMap(
      (id) => groceries.find((entry) => entry.id === id) ?? [],
    );

    const search = query.trim().toLowerCase();

    const results = open
      ? [...suggestions, ...groceries.filter((entry) => !suggestions.includes(entry))].filter((grocery) =>
          [grocery.name, ...grocery.aliases].some((name) => name.toLowerCase().includes(search)),
        )
      : [];

    return h.details.class("ingredient-link-editor").children(
      h.summary(linked?.name ?? "No grocery item linked"),
      h.div.class("ingredient-match").children(
        (item.groceryItemId !== undefined || !!automatic) &&
          h.p
            .class("ingredient-match-status")
            .children(
              automatic
                ? `Auto-match: ${automatic.name}`
                : linked
                  ? `Linked: ${linked.name}`
                  : "Leave unlinked (manual review)",
            ),
        h.label
          .key("search")
          .class("ingredient-match-search")
          .children(
            icon(h, "Search", 18),
            h.input
              .attrs({
                type: "search",
                "aria-label": `Grocery item for ingredient ${index + 1}`,
                placeholder: "Search grocery items",
                spellcheck: "false",
              })
              .value(query)
              .on("focus", Message.Focused())
              .on("input", ({ value }) => Message.Searched({ value }))
              .on(
                "keydown",
                ({ key }) =>
                  key === "Enter"
                    ? Message.PressedEnter()
                    : key === "Escape" && open
                      ? Message.Dismissed()
                      : undefined,
                { preventDefault: true },
              ),
          ),
        open &&
          h.div
            .class("ingredient-match-results")
            .attrs({ role: "region", "aria-label": `Matches for ingredient ${index + 1}` })
            .onMount(Outside())
            .children(
              h.button
                .attr("type", "button")
                .class("ingredient-create")
                .disabled(busy || !item.name.trim())
                .on("click", () => Message.Edited({ item: newGrocery(item.name, item.unit) }))
                .children(icon(h, "Plus", 16), " New Product"),
              results.map((entry) =>
                h.button
                  .key(entry.id)
                  .attr("type", "button")
                  .on("click", Message.Selected({ id: entry.id }))
                  .children(
                    h.strong(entry.name),
                    h.span(
                      displayAmount(entry),
                      suggestions.includes(entry) ? " · Potential match · Jev" : "",
                    ),
                  ),
              ),
              !results.length &&
                h.p
                  .attr("role", "status")
                  .children(
                    `No grocery items match “${query}”. Try another search or choose New Product above.`,
                  ),
              h.button
                .attr("type", "button")
                .on("click", Message.Selected({ id: undefined }))
                .children("Auto-match on save"),
              h.button
                .attr("type", "button")
                .on("click", Message.Selected({ id: null }))
                .children("Leave unlinked (manual review)"),
            ),
      ),
      linked &&
        h.button
          .attr("type", "button")
          .class("text-button")
          .disabled(busy)
          .on("click", Message.Edited({ item: linked }))
          .children(icon(h, "Pencil", 13), " Edit product"),
    );
  },
});
