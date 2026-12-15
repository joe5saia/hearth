import { Schema } from "effect";
import { newGrocery, nextDinnerDate, RecipeSchema, type Household, type MealDraft } from "../domain";
import type { Route } from "../navigation";
import type { Modal } from "./State";

/** `undefined` means a deleted destination, `null` a page without a dialog. */
export function resolveModal(
  next: Route,
  household: Household,
  mealDrafts: Readonly<Record<number, MealDraft>>,
  index: number,
): Modal | null | undefined {
  const missing = () => undefined;

  const recipe = household.recipes.find((recipe) => recipe.id === next.id);

  switch (next.view) {
    case "recipe": {
      const draft = mealDrafts[index - 1];
      const draftRecipe = draft?.recipe ? Schema.decodeSync(RecipeSchema)(draft.recipe) : recipe;

      if (draftRecipe && draft)
        return {
          kind: "recipe",
          recipe: draftRecipe,
          meal: draft,
          returnToMeal: true,
        };
      const meal = next.meal ? household.meals.find((meal) => meal.id === next.meal) : undefined;
      const content = meal?.recipe ?? recipe;

      if (!content || (next.meal && !meal)) return missing();

      return { kind: "recipe", recipe: content, meal };
    }

    case "editor": {
      if (next.meal) {
        const meal = household.meals.find((meal) => meal.id === next.meal);

        return meal?.recipe ? { kind: "editor", recipe: meal.recipe, meal } : missing();
      }

      if (next.id) return recipe ? { kind: "editor", recipe } : missing();

      return {
        kind: "editor",
        isNew: true,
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
        : { kind: "collection", collection: { id: crypto.randomUUID(), name: "" } };
    }

    case "collections":
    case "import":
    case "chatgpt":
    case "shopping-lists":
      return { kind: next.view };

    // Add from meals always targets the list chosen on the shopping tab, so it needs one to exist.
    case "shopping-recipes":
      return household.shoppingLists.length ? { kind: next.view } : null;
    default:
      return null;
  }
}
