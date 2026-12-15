import type { Household, ShoppingListItem } from "../domain";
import type { ShoppingEdit } from "./State";

type ShoppingState = Pick<Household, "shoppingOrder" | "shoppingItems">;

// Keeps the oldest 50, like the server's merge.
const mergeSources = (a: ShoppingListItem["sources"], b: ShoppingListItem["sources"]) =>
  [...new Map([...a, ...b].map((source) => [JSON.stringify(source), source])).values()].slice(0, 50);

/** Mirrors the server's list writes so optimistic rows match what the refresh will return. */
export function applyShoppingEdit(state: ShoppingState, edit: typeof ShoppingEdit.Type): ShoppingState {
  if (edit.kind === "order") return { ...state, shoppingOrder: edit.order };
  const now = new Date().toISOString();
  const onList = (entry: ShoppingListItem) => entry.listId === edit.listId;

  if (edit.kind === "remove")
    return {
      ...state,
      shoppingItems: state.shoppingItems.filter(
        (entry) => !onList(entry) || !edit.groceryIds.includes(entry.groceryId),
      ),
    };

  if (edit.kind === "item")
    return {
      ...state,
      shoppingItems: state.shoppingItems.map((entry) =>
        onList(entry) && entry.groceryId === edit.groceryId
          ? {
              ...entry,
              checked: edit.checked ?? entry.checked,
              checkedAt:
                edit.checked === undefined || edit.checked === entry.checked
                  ? entry.checkedAt
                  : edit.checked
                    ? now
                    : null,
              packages: edit.packages ?? entry.packages,
            }
          : entry,
      ),
    };

  const items = [...state.shoppingItems];

  for (const addition of edit.items) {
    const index = items.findIndex((entry) => onList(entry) && entry.groceryId === addition.groceryId);
    const prior = items[index];
    const sources = addition.sources ?? [];

    if (!prior)
      items.push({
        listId: edit.listId,
        groceryId: addition.groceryId,
        checked: addition.checked ?? 0,
        packages: addition.packages ?? 1,
        sources,
        addedAt: now,
        checkedAt: addition.checked ? now : null,
      });
    else if (addition.replace)
      items[index] = {
        ...prior,
        checked: addition.checked ?? 0,
        checkedAt:
          (addition.checked ?? 0) === prior.checked ? prior.checkedAt : addition.checked ? now : null,
        packages: addition.packages ?? prior.packages,
        sources: mergeSources(prior.sources, sources),
      };
    else if (!prior.checked && (addition.packages === undefined || addition.packages === prior.packages))
      items[index] = { ...prior, sources: mergeSources(prior.sources, sources) };
  }

  return { ...state, shoppingItems: items };
}
