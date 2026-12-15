import { useEffect, useMemo, useRef, useState } from "react";
import { Schema } from "effect";
import { ArrowRight, Check, Trash2 } from "lucide-react";
import { quantity, matchesRecipeSearch, RecipeSchema, type MealDraft, type Recipe } from "./domain";
import { Photo } from "./Photo";

/** Plans or edits one meal, either a recipe at a serving scale or a note-only entry, on a date and slot. */
export function MealForm({
  meal,
  recipes,
  busy,
  error,
  save,
  remove,
  viewRecipe,
}: {
  meal: MealDraft;
  recipes: readonly Recipe[];
  busy: boolean;
  error: string;
  save: (meal: MealDraft) => Promise<boolean>;
  remove?: (() => Promise<boolean>) | undefined;
  viewRecipe: (recipe: Recipe, meal: MealDraft) => void;
}) {
  const [draft, setDraft] = useState<MealDraft>(meal);
  const [recipeSearch, setRecipeSearch] = useState("");
  const [debouncedRecipeSearch, setDebouncedRecipeSearch] = useState("");
  const [choosingRecipe, setChoosingRecipe] = useState(false);
  const recipeSearchInput = useRef<HTMLInputElement>(null);

  const recipe = draft.recipe
    ? Schema.decodeSync(RecipeSchema)(draft.recipe)
    : recipes.find((entry) => entry.id === draft.recipeId);

  const noteOnly = draft.recipeId === null && !draft.recipe;
  const searching = recipeSearch.trim() !== debouncedRecipeSearch;

  const recipeResults = useMemo(
    () => recipes.filter((entry) => matchesRecipeSearch(entry, debouncedRecipeSearch)),
    [recipes, debouncedRecipeSearch],
  );

  useEffect(() => {
    const timeout = window.setTimeout(() => setDebouncedRecipeSearch(recipeSearch.trim()), 300);

    return () => window.clearTimeout(timeout);
  }, [recipeSearch]);

  return (
    <form
      className="modal-form meal-form"
      onSubmit={(event) => {
        event.preventDefault();

        if (noteOnly ? draft.note.trim() : recipe) save(draft);
      }}
    >
      <div className="meal-form-fields">
        <label>
          Plan type
          <select
            value={noteOnly ? "note" : "recipe"}
            disabled={busy}
            onChange={(event) =>
              setDraft({
                ...draft,
                recipeId: event.target.value === "note" ? null : (meal.recipeId ?? recipes[0]?.id ?? ""),
                recipe: event.target.value === "note" ? null : undefined,
              })
            }
          >
            <option value="recipe">Recipe</option>
            <option value="note">Note only</option>
          </select>
        </label>
        {!noteOnly && (
          <>
            <label>
              Recipe
              <input
                ref={recipeSearchInput}
                type="search"
                placeholder="Name or ingredient…"
                autoComplete="off"
                value={recipeSearch}
                disabled={busy}
                onChange={(event) => setRecipeSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.preventDefault();
                }}
                aria-describedby={
                  choosingRecipe || recipeSearch.trim() ? "meal-recipe-search-status" : undefined
                }
              />
            </label>
            {(choosingRecipe || recipeSearch.trim()) && (
              <div className="meal-recipe-results" aria-busy={searching}>
                <p id="meal-recipe-search-status" role="status">
                  {searching
                    ? "Searching…"
                    : recipeResults.length
                      ? `${recipeResults.length} matching ${recipeResults.length === 1 ? "recipe" : "recipes"}`
                      : "No recipes found. Try another name or ingredient."}
                </p>
                {!searching && recipeResults.length > 0 && (
                  <ul aria-label="Matching recipes">
                    {recipeResults.map((entry) => (
                      <li key={entry.id}>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setDraft({ ...draft, recipeId: entry.id, recipe: undefined });
                            setRecipeSearch("");
                            setDebouncedRecipeSearch("");
                            setChoosingRecipe(false);
                            recipeSearchInput.current?.focus();
                          }}
                        >
                          <span>{entry.title}</span>
                          <small>
                            {entry.minutes} min · {entry.servings} servings
                          </small>
                          {entry.id === draft.recipeId && <Check size={16} aria-label="Selected recipe" />}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            {recipe && (
              <button
                type="button"
                className="selected-recipe"
                disabled={busy}
                onClick={(event) => {
                  if (event.currentTarget.form?.reportValidity()) viewRecipe(recipe, draft);
                }}
              >
                <Photo recipe={recipe} sizes="120px" />
                <span>
                  <strong>{recipe.title}</strong>
                  <small>
                    {recipe.minutes} minutes · View recipe <ArrowRight size={12} />
                  </small>
                </span>
              </button>
            )}
            {recipe && (
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => {
                  setRecipeSearch("");
                  setDebouncedRecipeSearch("");
                  setChoosingRecipe(true);
                  recipeSearchInput.current?.focus();
                }}
              >
                Change recipe
              </button>
            )}
          </>
        )}
        <div className="form-grid">
          <label>
            Date
            <input
              type="date"
              value={draft.date}
              required
              disabled={busy}
              onChange={(event) => setDraft({ ...draft, date: event.target.value })}
            />
          </label>
          <label>
            Meal
            <select
              value={draft.slot}
              disabled={busy}
              onChange={(event) => {
                const slot = event.target.value;

                if (slot === "Breakfast" || slot === "Lunch" || slot === "Dinner")
                  setDraft({ ...draft, slot });
              }}
            >
              <option>Breakfast</option>
              <option>Lunch</option>
              <option>Dinner</option>
            </select>
          </label>
        </div>
        {!noteOnly && (
          <div className="scale-panel">
            <div>
              <label htmlFor="meal-scale">Recipe scale</label>
              <p>
                {recipe
                  ? `${quantity(recipe.servings * draft.scale)} servings · original recipe serves ${recipe.servings}`
                  : "Choose a recipe"}
              </p>
            </div>
            <div className="scale-input">
              <select
                id="meal-scale"
                aria-label="Recipe scale"
                required
                value={draft.scale}
                disabled={busy}
                onChange={(event) => setDraft({ ...draft, scale: Number(event.target.value) })}
              >
                {[...new Set([meal.scale, ...Array.from({ length: 400 }, (_, index) => (index + 1) / 4)])]
                  .sort((a, b) => a - b)
                  .map((value) => (
                    <option key={value} value={value}>
                      {value}×
                    </option>
                  ))}
              </select>
            </div>
          </div>
        )}
        <label>
          {noteOnly ? (
            "What’s the plan?"
          ) : (
            <>
              A note for this meal <span className="muted">(optional)</span>
            </>
          )}
          <textarea
            placeholder={
              noteOnly
                ? "Pizza, leftovers, dinner out…"
                : "Add chicken, save some for lunch, dinner with friends…"
            }
            required={noteOnly}
            maxLength={2000}
            value={draft.note}
            disabled={busy}
            onChange={(event) => setDraft({ ...draft, note: event.target.value })}
          />
        </label>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </div>
      <div className="form-actions">
        {remove && (
          <button type="button" className="danger text-button" disabled={busy} onClick={remove}>
            <Trash2 size={16} /> Remove meal
          </button>
        )}
        <button className="primary" disabled={busy || (noteOnly ? !draft.note.trim() : !recipe)}>
          {busy ? "Saving…" : "Save"}
          <Check size={16} />
        </button>
      </div>
    </form>
  );
}
