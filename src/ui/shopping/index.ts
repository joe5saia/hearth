import { dateKey, shoppingList, type ShoppingList } from "../../domain";
import { icon } from "../../icons";
import { Action, currentList, type Builder, type State } from "../State";
import { ListSwitcher } from "../lists";
import { Extras } from "./Extras";
import { ShoppingItems } from "./ShoppingItems";
import "../../shopping.css";

function summary(h: Builder, state: State, list: ShoppingList, total: number, completed: number) {
  const {
    device,
    route: { mode },
    shoppingPending,
    busy,
  } = state;

  const touch = device === "touch";
  const shop = mode === "focus";
  const builder = mode === "builder";
  const saving = shoppingPending > 0;

  const status = h.div
    .attr("role", "status")
    .class((builder || shop) && "sr-only")
    .children(
      h.strong
        .class(saving && "shopping-save-status")
        .children(
          saving
            ? "Saving…"
            : total === 0
              ? "Empty list"
              : !shop
                ? `${total} ${total === 1 ? "item" : "items"}`
                : completed === total
                  ? "All done!"
                  : `${total - completed} left`,
        ),
      shop && h.span(`${completed} of ${total} checked`),
    );

  const shopButton =
    !builder &&
    h.button
      .class(shop ? "primary" : "secondary")
      .attrs({ "aria-label": shop ? "Exit shopping mode" : "Shopping mode", "aria-pressed": `${shop}` })
      .on("click", Action.ChangedRoute({ patch: { mode: shop ? "list" : "focus" } }))
      .children(icon(h, "ShoppingBasket", 16), shop ? "Exit" : !touch && "Shop Mode");

  const builderButton =
    !shop &&
    h.button
      .class(builder ? "primary" : "secondary")
      .attrs({ "aria-label": builder ? "Exit List Builder" : "List Builder", "aria-pressed": `${builder}` })
      .on("click", Action.ChangedRoute({ patch: { mode: builder ? "list" : "builder", search: "" } }))
      .children(icon(h, "ListChecks", 16));

  const controls =
    mode !== "arrange" &&
    h.div.class("shopping-controls").children(
      !builder &&
        !shop &&
        h.button
          .class("secondary")
          .attr("aria-label", touch ? "Add from meals" : undefined)
          .disabled(busy || saving)
          .on("click", Action.Opened({ modal: { kind: "shopping-recipes", list } }))
          .children(
            touch
              ? h.span
                  .class("book-to-list")
                  .attr("aria-hidden", "true")
                  .children(icon(h, "BookOpen", 16), icon(h, "ArrowRight", 12), icon(h, "List", 16))
              : [icon(h, "BookOpen", 16), " Add from meals"],
          ),
      touch ? [builderButton, shopButton] : [shopButton, builderButton],
    );

  return h.div
    .class("shopping-summary", touch && "summary-row")
    .children(touch ? [controls, status] : [status, controls]);
}

/** The tab chooses one dated list for the builder, plan and shop views. Store order spans all lists. */
export function ShoppingPage(h: Builder, state: State) {
  const { data, busy, route, shoppingPending, debouncedBuilderSearch, extra, inlineResult, focus } = state;
  const list = currentList(state);

  if (!list || !data.shoppingOrder)
    return h.div.class("empty-state").children(
      icon(h, "ShoppingBasket", 32),
      h.h2("No shopping lists yet"),
      h.p("Create a list for the day you plan to shop, then add groceries from your meals."),
      h.button
        .class("primary")
        .disabled(busy)
        .on("click", () =>
          Action.SubmittedList({
            operationId: crypto.randomUUID(),
            list: { id: crypto.randomUUID(), date: dateKey(new Date()), label: "", revision: null },
          }),
        )
        .children(icon(h, "Plus", 16), " Start a list for today"),
      h.button
        .class("text-button")
        .on("click", Action.Opened({ modal: { kind: "shopping-lists" } }))
        .children("Choose another date ", icon(h, "ArrowRight", 15)),
    );

  const touch = state.device === "touch";
  const builder = route.mode === "builder";
  const arranging = route.mode === "arrange";
  const { groceries, shoppingOrder: order } = data;
  const entries = data.shoppingItems.filter((entry) => entry.listId === list.id);
  const catalog = shoppingList(groceries, order, entries);
  const listed = catalog.filter((item) => item.entry);

  const items = builder
    ? catalog.filter((item) => item.name.toLowerCase().includes(debouncedBuilderSearch))
    : listed;

  const extras =
    !arranging &&
    route.mode !== "focus" &&
    Extras(h, {
      props: {
        listId: list.id,
        extra,
        groceries,
        entries,
        busy,
        pending: shoppingPending > 0,
        refocus: focus?.target === "extra" ? focus.sequence : 0,
      },
      onEmit: (action) => action,
    });

  const panel = h.section
    .class("shopping-panel")
    .attr("aria-label", "Grocery shopping list")
    .children(
      ShoppingItems(h, {
        key: JSON.stringify([list.id, route.mode]),
        props: {
          items,
          groceries,
          order,
          list,
          result: inlineResult,
          mode: route.mode,
          busy: busy || (arranging && shoppingPending > 0),
        },
        onEmit: (action) => action,
      }),
      !arranging &&
        items.length === 0 &&
        (builder && catalog.length > 0
          ? h.div
              .class("empty-state")
              .attr("role", "status")
              .children(
                icon(h, "Search", 32),
                h.h2("No grocery items found"),
                h.p("Try another item name or clear your search."),
              )
          : h.div.class("empty-state").children(
              icon(h, "ShoppingBasket", 32),
              h.h2("Nothing on this list yet"),
              h.p(
                catalog.length
                  ? `Add groceries from your meals, open List Builder, or add an item ${touch ? "above" : "at the right"}.`
                  : "Add grocery items to build your shopping list.",
              ),
              h.button
                .class("text-button")
                .on(
                  "click",
                  catalog.length
                    ? Action.ChangedRoute({ patch: { mode: "builder" } })
                    : Action.Navigated({ page: "groceries" }),
                )
                .children(
                  catalog.length ? "Open List Builder" : "Add grocery items",
                  " ",
                  icon(h, "ArrowRight", 15),
                ),
            )),
    );

  return [
    !builder && route.mode !== "focus" && ListSwitcher(h, state),
    summary(h, state, list, listed.length, listed.filter((item) => item.entry?.checked === 1).length),
    builder &&
      h.div.class("builder-toolbar").children(
        h.p
          .class("field-hint builder-hint")
          .id("builder-hint")
          .children("Tap + to add a grocery to this list, or ✓ to take it off."),
        h.label.class("search-box").children(
          icon(h, "Search", 18),
          h.input
            .attrs({
              type: "search",
              "aria-label": "Search grocery items",
              "aria-describedby": "builder-hint",
              placeholder: "Search grocery items",
              value: route.search,
            })
            .value(route.search)
            .on("input", ({ value }) => Action.ChangedRoute({ patch: { search: value }, replace: true })),
        ),
      ),
    h.div
      .key("shopping-layout")
      .class("shopping-layout", touch && "add-first", arranging && "is-arranging")
      .children(touch ? [extras, panel] : [panel, extras]),
  ];
}
