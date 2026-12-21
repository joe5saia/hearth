import type { GroceryId, GroceryItem, Meal, Recipe, ShoppingNeed, ShoppingSource, Unit } from "./domain";
import { matchGrocery } from "./groceries";

// US customary volume; oz is weight, not fluid ounces. Counts combine only with the same unit.
const conversions: Partial<Record<Unit, { base: Unit; factor: number }>> = {
  g: { base: "g", factor: 1 },
  kg: { base: "g", factor: 1000 },
  oz: { base: "g", factor: 28.349523125 },
  lb: { base: "g", factor: 453.59237 },
  ml: { base: "ml", factor: 1 },
  l: { base: "ml", factor: 1000 },
  tsp: { base: "ml", factor: 4.92892159375 },
  tbsp: { base: "ml", factor: 14.78676478125 },
  cup: { base: "ml", factor: 236.5882365 },
};

function conversion(unit: Unit) {
  return conversions[unit] ?? { base: unit, factor: 1 };
}

type ResolvedRecipe = {
  source: ShoppingSource;
  linked: { item: GroceryItem; quantity: number; unit: Unit }[];
  unlinked: number;
};

/** Resolve against one catalog snapshot. Only omitted links allow name or alias matching. */
export function ingredientResolver(groceries: readonly GroceryItem[]) {
  const byId = new Map(groceries.map((item) => [item.id, item]));

  return ({ title, ingredients }: Recipe, meal: Meal | undefined): ResolvedRecipe => {
    const linked = ingredients.flatMap(({ groceryItemId, name, quantity, unit }) => {
      const item =
        groceryItemId === undefined
          ? matchGrocery(name, groceries)
          : groceryItemId === null
            ? undefined
            : byId.get(groceryItemId);

      return item ? [{ item, quantity: quantity * (meal?.scale ?? 1), unit }] : [];
    });

    return {
      source: meal ? { title, mealId: meal.id, date: meal.date } : { title },
      linked,
      unlinked: ingredients.length - linked.length,
    };
  };
}

/**
 * Count every scaled line but attribute each grocery only once per selected meal or recipe.
 * Incompatible dimensions stay separate and cannot suggest packages.
 */
export function ingredientTotals(chosen: readonly ResolvedRecipe[]) {
  const rows = new Map<
    GroceryId,
    {
      item: GroceryItem;
      amounts: Map<Unit, { quantity: number; correction: number; unit: Unit }>;
      sources: Set<ShoppingSource>;
    }
  >();

  // Unplanned recipes establish display units first, even though meal labels appear first.
  for (const { linked, source } of chosen.toSorted(
    (a, b) => Number(!!a.source.mealId) - Number(!!b.source.mealId),
  )) {
    for (const { item, quantity, unit } of linked) {
      const row = rows.get(item.id) ?? {
        item,
        amounts: new Map<Unit, { quantity: number; correction: number; unit: Unit }>(),
        sources: new Set<ShoppingSource>(),
      };

      const { base, factor } = conversion(unit);
      const amount = row.amounts.get(base);
      // Kahan summation carries each addition's rounding error into the next line in this dimension.
      const previous = amount?.quantity ?? 0;
      const increment = quantity * factor - (amount?.correction ?? 0);
      const total = previous + increment;
      // Among recipe units in one dimension, keep the first US customary unit over metric.
      const metric = (unit: Unit) => ["g", "kg", "ml", "l"].includes(unit);
      row.amounts.set(base, {
        quantity: total,
        correction: total - previous - increment,
        unit: !amount || (metric(amount.unit) && !metric(unit)) ? unit : amount.unit,
      });
      row.sources.add(source);
      rows.set(item.id, row);
    }
  }

  return [...rows.values()]
    .sort((a, b) => a.item.name.localeCompare(b.item.name))
    .map(({ item, amounts: totals, sources }) => {
      const amounts: ShoppingNeed[] = [...totals].map(([base, total]) => {
        const unit = conversion(item.unit).base === base ? item.unit : total.unit;

        return { name: item.name, quantity: total.quantity / conversion(unit).factor, unit };
      });

      const ratio =
        amounts.length === 1 && amounts[0].unit === item.unit ? amounts[0].quantity / item.quantity : null;

      // Conversion roundoff at an exact package boundary must not suggest an extra package.
      const packages =
        ratio === null ? null : Math.max(1, Math.ceil(ratio - Number.EPSILON * Math.max(1, ratio) * 8));

      return {
        item,
        amounts,
        packages,
        sources: [...sources].sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "")),
      };
    });
}
