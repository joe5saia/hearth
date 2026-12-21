import { defaultShoppingList, newGrocery, nextDinnerDate, snapshotRecipe } from "../domain";
import type { Route } from "../navigation";
import type { Modal, State, mealDraft } from "./State";

/** `undefined` means a deleted destination, `null` a page without a dialog. */
export function resolveModal(
  next: Route,
  household: State["data"],
  mealDrafts: Readonly<Record<number, typeof mealDraft.Type>>,
  index: number,
): Modal | null | undefined {
  const missing = () => undefined;

  const recipe = household.recipes.find((recipe) => recipe.id === next.id);

  switch (next.view) {
    case "recipe": {
      const draft = mealDrafts[index - 1];
      const draftRecipe = (draft && snapshotRecipe(draft)) ?? recipe;

      if (draftRecipe && draft)
        return {
          kind: "recipe",
          recipe: draftRecipe,
          meal: draft,
          returnToMeal: true,
        };

      if (next.meal) {
        const meal = household.meals.find((meal) => meal.id === next.meal);

        return meal?.recipe ? { kind: "recipe", recipe: meal.recipe, meal } : missing();
      }

      return recipe ? { kind: "recipe", recipe } : missing();
    }

    case "editor": {
      if (next.meal) {
        const meal = household.meals.find((meal) => meal.id === next.meal);

        return meal?.recipe
          ? { kind: "editor", recipe: meal.recipe, meal, expectedRevision: meal.revision }
          : missing();
      }

      if (next.id) return recipe ? { kind: "editor", recipe, expectedRevision: recipe.revision } : missing();

      return {
        kind: "editor",
        expectedRevision: null,
        recipe: {
          id: crypto.randomUUID(),
          title: "",
          description: "",
          servings: 4,
          minutes: 30,
          category: household.collections.find((collection) => collection.id === next.collection)?.name ?? "",
          photo: "",
          source: "",
          ingredients: [{ name: "", quantity: 1, unit: "each" }],
          instructions: [""],
        },
      };
    }

    case "meal": {
      const draft = mealDrafts[index];
      const meal = next.id ? household.meals.find((meal) => meal.id === next.id) : undefined;

      if (
        (next.id && !meal) ||
        (next.recipe && !household.recipes.some((recipe) => recipe.id === next.recipe))
      )
        return missing();

      return {
        kind: "meal",
        meal: draft ??
          meal ?? {
            id: crypto.randomUUID(),
            revision: null,
            recipeId: next.recipe ?? household.recipes[0]?.id ?? null,
            date: next.date ?? nextDinnerDate(household.meals, next.week),
            slot: "Dinner",
            scale: 1,
            note: "",
          },
      };
    }

    case "grocery": {
      const item = household.groceries.find((item) => item.id === next.id);

      return next.id
        ? item
          ? { kind: "grocery", item }
          : missing()
        : { kind: "grocery", item: newGrocery() };
    }

    case "collection": {
      const collection = household.collections.find((collection) => collection.id === next.id);

      return next.id
        ? collection
          ? { kind: "collection", collection }
          : missing()
        : { kind: "collection", collection: { id: crypto.randomUUID(), name: "", revision: null } };
    }

    case "collections":
    case "import":
    case "chatgpt":
    case "shopping-lists":
      return { kind: next.view };

    case "shopping-recipes": {
      const list = next.list
        ? household.shoppingLists.find((item) => item.id === next.list)
        : defaultShoppingList(household.shoppingLists);

      return list ? { kind: next.view, list } : next.list ? missing() : null;
    }

    default:
      return null;
  }
}
