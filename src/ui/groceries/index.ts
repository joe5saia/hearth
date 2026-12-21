import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { displayAmount, SavedGrocerySchema, SavedRecipeSchema } from "../../domain";
import { icon } from "../../icons";
import { Action, aisles, type Builder, OperationId, State } from "../State";
import { GroceryForm } from "./GroceryForm";
import "../../grocery-manager.css";

export { GroceryForm };

/** Both presentation families share the catalog and its route-owned search. */
export function GroceriesPage(h: Builder, state: State) {
  return GroceryManager(h, {
    props: {
      groceries: state.data.groceries,
      recipes: state.data.recipes,
      search: state.route.search,
      busy: state.busy,
      result: state.result,
    },
    onEmit: (action) => action,
  });
}

/** The enclosing dialog owns recovery; replacing a conflicted draft starts a fresh editor. */
export function GroceryBody(h: Builder, state: State) {
  const { modal, busy, error, editorGeneration } = state;

  if (modal?.kind !== "grocery") return null;

  return GroceryForm(h, {
    key: `${modal.item.id}:${editorGeneration}`,
    props: {
      item: modal.item,
      aisles: aisles(state),
      busy,
      error,
      removable: state.data.groceries.some((item) => item.id === modal.item.id),
    },
    onEmit: {
      Submitted: ({ item }) => Action.SubmittedGrocery({ item, operationId: crypto.randomUUID() }),
      Cancelled: () => Action.Closed(),
      Removed: () =>
        modal.item.revision === null
          ? Action.Closed()
          : Action.DeletedGrocery({ id: modal.item.id, expectedRevision: modal.item.revision }),
    },
  });
}

const Message = UiSchema.TaggedEnum({
  ChangedSearch: { search: Schema.String },
  EditedItem: { item: SavedGrocerySchema },
  EditedRecipe: { recipe: SavedRecipeSchema },
  RequestedMatch: {},
  CompletedMatch: {},
});

const GroceryManager = Html.component({
  name: "GroceryManager",
  restore: false,
  props: Schema.Struct({
    groceries: Schema.Array(SavedGrocerySchema),
    recipes: Schema.Array(SavedRecipeSchema),
    search: Schema.String,
    busy: Schema.Boolean,
    result: State.fields.result,
  }),
  model: Schema.Struct({
    matching: Schema.NullOr(OperationId),
    matchMessage: Schema.String,
    matchFailed: Schema.Boolean,
  }),
  message: Message,
  events: Action,
}).make({
  init: () => ({ matching: null, matchMessage: "", matchFailed: false }),
  onPropsChange: ({ result }, previous) =>
    result?.action === "RequestedMatch" && result.operationId !== previous.result?.operationId
      ? Message.CompletedMatch()
      : undefined,
  update: {
    ChangedSearch: ($, { search }) => $.emit(Action.ChangedRoute({ patch: { search }, replace: true })),
    EditedItem: ($, { item }) => $.emit(Action.Opened({ modal: { kind: "grocery", item } })),
    EditedRecipe: ($, { recipe }) =>
      $.emit(Action.Opened({ modal: { kind: "editor", recipe, expectedRevision: recipe.revision } })),
    RequestedMatch: ($) => {
      if ($.props.busy || $.model.matching) return $.model;
      const operationId = crypto.randomUUID();

      return $.evolve({ matching: operationId, matchMessage: "" }).emit(
        Action.RequestedMatch({ operationId }),
      );
    },
    CompletedMatch: ($) => {
      const result = $.props.result;

      if (!result || $.model.matching !== result.operationId) return $.model;
      const report = result.ok && result.report;

      return {
        matching: null,
        matchFailed: !report || report.failed > 0 || report.conflicts > 0,
        matchMessage: report
          ? `Matching completed: ${report.matched} linked · ${report.unmatched} need review · ${report.failed} failed · ${report.conflicts} skipped because data changed. Existing links and manual exclusions were kept.${report.failed ? " Review ingredient links for the failed matches." : ""}`
          : "Could not confirm the ingredient matching result. Refresh recipes to check their current links.",
      };
    },
  },
  view: (h, { matching, matchMessage, matchFailed }) => {
    const { groceries, recipes, search, busy } = h.props;
    const locked = busy || !!matching;
    const byId = new Set(groceries.map((item) => item.id));
    const uses = new Map<string, number>();

    const coverage = recipes.map((recipe) => {
      const unlinked = recipe.ingredients.filter(({ groceryItemId }) => {
        if (!groceryItemId || !byId.has(groceryItemId)) return true;
        uses.set(groceryItemId, (uses.get(groceryItemId) ?? 0) + 1);

        return false;
      });

      return { recipe, unlinked, linked: recipe.ingredients.length - unlinked.length };
    });

    const total = recipes.reduce((count, recipe) => count + recipe.ingredients.length, 0);
    const linked = coverage.reduce((count, row) => count + row.linked, 0);
    const linkedProducts = groceries.filter((item) => uses.has(item.id));
    const missingAisle = linkedProducts.filter((item) => !item.aisle.trim()).length;
    const missingUrl = linkedProducts.filter((item) => !item.url.trim()).length;
    const query = search.trim().toLowerCase();

    const visible = groceries.filter((item) =>
      [item.name, item.aisle, ...item.aliases].join(" ").toLowerCase().includes(query),
    );

    return h.div.class("grocery-manager").children(
      matchMessage &&
        h.p
          .class(matchFailed ? "error" : "grocery-note")
          .attr("role", matchFailed ? "alert" : "status")
          .children(matchMessage),
      h.section
        .key("catalog")
        .attr("aria-label", "Grocery catalog")
        .class("grocery-catalog")
        .children(
          h.label.class("grocery-search").children(
            h.span.class("sr-only").children("Search grocery items"),
            h.div(
              icon(h, "Search", 18),
              h.input
                .attrs({ type: "search", placeholder: "Product, ingredient name, or aisle" })
                .value(search)
                .on("input", ({ value }) => Message.ChangedSearch({ search: value })),
            ),
          ),
          h.p
            .class("grocery-note")
            .attr("role", "status")
            .children(`${visible.length} of ${groceries.length} grocery items`),
          visible.length === 0
            ? h.p
                .class("grocery-empty")
                .children(
                  groceries.length
                    ? "No grocery items match your search."
                    : "Your catalog is empty. Add a store product, then match it to recipe ingredients.",
                )
            : h.ul.class("grocery-items").children(
                visible.map((item) => {
                  const count = uses.get(item.id) ?? 0;

                  return h.li
                    .key(item.id)
                    .class("grocery-item")
                    .children(
                      h.div
                        .class("grocery-product")
                        .children(
                          h.h2(item.name),
                          h.div
                            .class("grocery-metadata")
                            .children(
                              h.span(`Package: ${displayAmount(item)}${item.unit === "each" ? " each" : ""}`),
                              item.aisle.trim()
                                ? h.span(`Aisle: ${item.aisle}`)
                                : h.span.class("grocery-gap").children("Missing aisle"),
                              h.span
                                .class("grocery-link-status")
                                .children(
                                  icon(h, "Link2", 14),
                                  count
                                    ? `Linked: ${count} ingredient${count === 1 ? "" : "s"}`
                                    : "Not linked",
                                ),
                            ),
                        ),
                      h.button
                        .class("secondary grocery-edit")
                        .attrs({ type: "button", "aria-label": `Edit grocery item ${item.name}` })
                        .disabled(locked)
                        .on("click", Message.EditedItem({ item }))
                        .children(icon(h, "Pencil", 15)),
                    );
                }),
              ),
        ),
      h.details
        .key("coverage")
        .class("grocery-coverage")
        .children(
          h.summary(
            h.span("Recipe coverage"),
            h.span.class("grocery-note").children(`${total - linked} unlinked`),
          ),
          h.div.class("grocery-coverage-content").children(
            h.div.class("grocery-actions").children(
              h.p.class("grocery-note").children(`${linked} / ${total} ingredients linked`),
              h.button
                .attr("type", "button")
                .class("secondary")
                .disabled(locked)
                .on("click", Message.RequestedMatch())
                .children(icon(h, "RefreshCw", 16), matching ? "Matching…" : "Match ingredients"),
            ),
            h.p
              .class("grocery-note")
              .children(
                `Linked products with setup gaps: ${missingAisle} missing aisle · ${missingUrl} missing URL. A product may have both gaps.`,
              ),
            h.p
              .class("grocery-note")
              .children(
                "Match ingredients uses AI to search product and alternate names, then chooses a suitable product using the original ingredient and recipe instructions. Uncertain matches stay unlinked. Edit a recipe to review or change its links.",
              ),
            !recipes.length
              ? h.p.class("grocery-empty").children("Add recipes to see ingredient coverage here.")
              : h.ul.class("grocery-recipe-list").children(
                  coverage.map(({ recipe, unlinked, linked: count }) =>
                    h.li.key(recipe.id).children(
                      h.div(
                        h.h3(recipe.title),
                        h.p(`${count} / ${recipe.ingredients.length} ingredients linked`),
                        unlinked.length
                          ? h.p
                              .class("grocery-unlinked")
                              .children(
                                `Unlinked: ${unlinked.map((ingredient) => ingredient.name).join(", ")}`,
                              )
                          : h.p
                              .class("grocery-note")
                              .children(
                                recipe.ingredients.length ? "All ingredients linked" : "No ingredients yet",
                              ),
                      ),
                      h.button
                        .class("secondary")
                        .attrs({ type: "button", "aria-label": `Edit recipe ${recipe.title}` })
                        .disabled(locked)
                        .on("click", Message.EditedRecipe({ recipe }))
                        .children(icon(h, "Pencil", 15), "Edit recipe"),
                    ),
                  ),
                ),
          ),
        ),
    );
  },
});
