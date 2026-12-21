import { decideShoppingAddition, type Household, type ShoppingListItem } from "../domain";
import type { ShoppingAdditionResultSchema } from "../household-api";
import type { ShoppingEdit } from "./State";

type ShoppingState = Pick<Household, "shoppingOrder" | "shoppingItems">;

// Keeps the oldest 50, like the server's merge.
const mergeSources = (a: ShoppingListItem["sources"], b: ShoppingListItem["sources"]) =>
  [...new Map([...a, ...b].map((source) => [JSON.stringify(source), source])).values()].slice(0, 50);

/** Mirrors the server's list writes so optimistic rows match what the refresh will return. */
export function applyShoppingEdit(
  state: ShoppingState,
  edit: typeof ShoppingEdit.Type,
  receipt?: typeof ShoppingAdditionResultSchema.Type,
): ShoppingState {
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
  const rows = new Map(receipt?.items?.map((row) => [row.groceryId, row]));

  for (const addition of edit.items) {
    const index = items.findIndex((entry) => onList(entry) && entry.groceryId === addition.groceryId);
    const saved = rows.get(addition.groceryId);

    if (saved) {
      items[index < 0 ? items.length : index] = saved;
      continue;
    }

    // Older Workers return only the purchase on conflict, never the rejected sources.
    const kept = receipt?.conflicts.find((row) => row.groceryId === addition.groceryId);

    if (kept) {
      const prior = items[index];
      items[index < 0 ? items.length : index] = {
        ...kept,
        listId: edit.listId,
        sources: prior?.sources ?? [],
        addedAt: prior?.addedAt ?? now,
        checkedAt: kept.checked ? (prior?.checkedAt ?? now) : null,
      };
      continue;
    }

    const decision = decideShoppingAddition(addition, items[index]);
    const sources = addition.sources ?? [];

    if (decision.kind === "conflict") {
      if (!decision.prior) return state;
      continue;
    }

    if (decision.kind === "insert") {
      items.push({
        listId: edit.listId,
        groceryId: addition.groceryId,
        checked: decision.checked,
        packages: decision.packages,
        sources,
        addedAt: now,
        checkedAt: decision.checked ? now : null,
      });
      continue;
    }

    const { prior } = decision;
    const { checked, packages } = decision.kind === "replace" ? decision : prior;
    items[index] = {
      ...prior,
      checked,
      checkedAt: checked === prior.checked ? prior.checkedAt : checked ? now : null,
      packages,
      sources: mergeSources(prior.sources, sources),
    };
  }

  return { ...state, shoppingItems: items };
}
