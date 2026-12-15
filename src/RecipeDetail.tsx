import { Fragment, useState } from "react";
import {
  ArrowRight,
  BookOpen,
  CalendarDays,
  Check,
  ChevronLeft,
  Clock3,
  Plus,
  Users,
  ExternalLink,
  Pencil,
} from "lucide-react";
import {
  displayAmount,
  quantity,
  ingredientSections,
  type Household,
  type MealDraft,
  type GroceryId,
  type Recipe,
  type GroceryItem,
} from "./domain";
import { readableDate } from "./format";
import { Photo } from "./Photo";

/** Shows a recipe or a planned meal's recipe snapshot at its serving scale, with notes and grocery links. */
export function RecipeDetail({
  recipe,
  scale,
  setScale,
  groceries,
  busy,
  error,
  selectGrocery,
  edit,
  plan,
  meal,
  sourceRecipe,
  openRecipe,
  history,
  openMeal,
  saveNote,
  returnToMeal = false,
}: {
  recipe: Recipe;
  scale: number;
  setScale: (scale: number) => void;
  groceries: readonly GroceryItem[];
  busy: boolean;
  error: string;
  selectGrocery: (index: number, id: GroceryId) => Promise<boolean>;
  edit?: (() => void) | undefined;
  plan: () => void;
  meal?: MealDraft | undefined;
  sourceRecipe?: Recipe | undefined;
  openRecipe: (recipe: Recipe) => void;
  history: Household["meals"];
  openMeal: (meal: Household["meals"][number]) => void;
  saveNote?: ((note: string, expectedNote: string) => Promise<boolean>) | undefined;
  returnToMeal?: boolean | undefined;
}) {
  return (
    <div
      className={`recipe-detail${meal ? " meal-detail" : ""}`}
      tabIndex={0}
      role="region"
      aria-label={`${recipe.title} ${meal ? "meal" : "recipe"}`}
    >
      <div className="detail-title">
        <div className="meal-heading">
          <h1>{recipe.title}</h1>
          {meal && <Photo recipe={recipe} className="meal-heading-photo" sizes="240px" />}
        </div>
        <div className="detail-meta">
          {meal && (
            <span>
              <CalendarDays size={16} />
              {readableDate(meal.date, { weekday: "short", month: "short", day: "numeric", year: "numeric" })}
            </span>
          )}
          {meal && <span>{meal.slot}</span>}
          <span>
            <Clock3 size={16} />
            {recipe.minutes} min
          </span>
          <span>
            <Users size={16} />
            {quantity(recipe.servings * scale)} servings
          </span>
          {edit && (
            <button className="text-button" aria-label={meal ? "Edit meal" : "Edit recipe"} onClick={edit}>
              <Pencil size={14} /> {meal ? "Edit meal" : "Edit recipe"}
            </button>
          )}
        </div>
        <div className="recipe-section-nav">
          <a
            href="#recipe-steps"
            onClick={(event) => {
              event.preventDefault();
              const section = document.getElementById("recipe-steps");
              section?.scrollIntoView({ block: "start" });
              section?.focus({ preventScroll: true });
            }}
          >
            Steps
          </a>
          {!meal && history.length > 0 && (
            <a
              href="#meal-history"
              onClick={(event) => {
                event.preventDefault();
                document.getElementById("meal-history")?.scrollIntoView({ block: "start" });
                document.getElementById("meal-history")?.focus({ preventScroll: true });
              }}
            >
              Meal history ({history.length})
            </a>
          )}
          {sourceRecipe && !returnToMeal && (
            <button className="text-button meal-source-link" onClick={() => openRecipe(sourceRecipe)}>
              <BookOpen size={16} /> View recipe <ArrowRight size={14} />
            </button>
          )}
          {(returnToMeal || !meal) && (
            <button className="primary" onClick={plan}>
              {returnToMeal ? <ChevronLeft size={16} /> : <Plus size={16} />}{" "}
              {returnToMeal ? "Back to meal" : "Add to meal plan"}
            </button>
          )}
        </div>
      </div>
      {meal && <MealNote key={meal.id} note={meal.note} save={saveNote} busy={busy} />}
      <div className="detail-columns">
        <section>
          <div className="ingredients-heading">
            <h2>Ingredients</h2>
            <select
              aria-label="Preview recipe scale"
              value={scale}
              onChange={(event) => setScale(Number(event.target.value))}
            >
              {[...new Set([0.5, 1, 1.5, 2, 3, scale])]
                .sort((a, b) => a - b)
                .map((value) => (
                  <option key={value} value={value}>
                    {value}×
                  </option>
                ))}
            </select>
          </div>
          {ingredientSections(recipe.ingredients).map(({ section, items }) => (
            <Fragment key={section ?? ""}>
              {section !== undefined && <h3 className="ingredient-section">{section}</h3>}
              <ul className="ingredient-list">
                {items.map(({ item, index }) => {
                  const grocery = groceries.find((entry) => entry.id === item.groceryItemId);

                  const suggestions = (item.grocerySuggestions ?? []).flatMap((id) => {
                    const product = groceries.find((entry) => entry.id === id);

                    return product ? [product] : [];
                  });

                  return (
                    <li key={index}>
                      <span>
                        {item.name}
                        {grocery ? (
                          grocery.url ? (
                            <a
                              className="ingredient-product-link"
                              href={grocery.url}
                              target="_blank"
                              rel="noreferrer"
                            >
                              {grocery.name}
                            </a>
                          ) : (
                            <span className="ingredient-product-link">{grocery.name}</span>
                          )
                        ) : (
                          <span className="ingredient-product-link unlinked">No grocery item linked</span>
                        )}
                      </span>
                      <strong>{displayAmount({ ...item, quantity: item.quantity * scale })}</strong>
                      {!!suggestions.length && (
                        <div
                          className="ingredient-suggestions"
                          role="group"
                          aria-label={`Potential matches for ${item.name}`}
                        >
                          <span>
                            Potential matches <small>Choose the product you use</small>
                          </span>
                          {suggestions.map((product) => (
                            <button
                              key={product.id}
                              type="button"
                              disabled={busy || returnToMeal}
                              aria-pressed={item.groceryItemId === product.id}
                              onClick={() => selectGrocery(index, product.id)}
                            >
                              <span>
                                {product.name}
                                <small>{displayAmount(product)} per package</small>
                              </span>
                              {item.groceryItemId === product.id ? <Check size={16} /> : <Plus size={16} />}
                            </button>
                          ))}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </Fragment>
          ))}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
        </section>
        <section id="recipe-steps" tabIndex={-1}>
          <h2>Let’s make it</h2>
          <ol className="instructions">
            {recipe.instructions.map((step, index) => (
              <li key={index}>
                <span>{index + 1}</span>
                <p>{step}</p>
              </li>
            ))}
          </ol>
          <p className="field-hint">
            Instruction text is kept as written; use the scaled ingredient amounts.
          </p>
        </section>
      </div>
      {!meal && (
        <section id="meal-history" className="meal-history" tabIndex={-1}>
          <h2>
            Meal history <span>{history.length}</span>
          </h2>
          {history.length ? (
            <div className="meal-history-list">
              {[...history]
                .sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id))
                .map((entry) => (
                  <button key={entry.id} onClick={() => openMeal(entry)} className="meal-history-entry">
                    <time dateTime={entry.date}>
                      <span>{readableDate(entry.date, { month: "short" })}</span>
                      <strong>{readableDate(entry.date, { day: "numeric" })}</strong>
                    </time>
                    <span className="meal-history-content">
                      <strong>{entry.recipe?.title}</strong>
                      <span>
                        {entry.slot} · {readableDate(entry.date, { weekday: "long", year: "numeric" })}
                      </span>
                      {entry.note && <p>{entry.note}</p>}
                    </span>
                    <ArrowRight size={18} />
                  </button>
                ))}
            </div>
          ) : (
            <p className="muted">No meals planned yet.</p>
          )}
        </section>
      )}
      <details className="recipe-about">
        <summary>{meal ? "About this meal" : "About this recipe"}</summary>
        <Photo recipe={recipe} className="detail-hero" sizes="(min-width: 960px) 960px, 100vw" />
        <p>{recipe.description}</p>
      </details>
      <div className="detail-footer">
        {recipe.source ? (
          <a className="text-button" href={recipe.source} target="_blank" rel="noreferrer">
            Recipe source <ExternalLink size={16} />
          </a>
        ) : (
          <span>From our kitchen</span>
        )}
      </div>
    </div>
  );
}

function MealNote({
  note,
  save,
  busy,
}: {
  note: string;
  save?: ((note: string, expectedNote: string) => Promise<boolean>) | undefined;
  busy: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(note);
  const [expectedNote, setExpectedNote] = useState(note);

  return (
    <div className={`meal-detail-note${note || editing ? " has-note" : ""}`}>
      {editing && save ? (
        <form
          onSubmit={async (event) => {
            event.preventDefault();

            if (await save(draft, expectedNote)) setEditing(false);
          }}
        >
          <textarea
            aria-label="Meal note"
            autoFocus
            maxLength={2000}
            value={draft}
            disabled={busy}
            onChange={(event) => setDraft(event.target.value)}
          />
          <div className="meal-note-actions">
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => {
                setDraft(note);
                setEditing(false);
              }}
            >
              Cancel
            </button>
            <button className="primary" disabled={busy}>
              {busy ? "Saving…" : "Save note"}
            </button>
          </div>
        </form>
      ) : (
        <>
          {note && <p>{note}</p>}
          {save && (
            <button
              className="text-button"
              aria-label={note ? "Edit meal note" : "Add meal note"}
              disabled={busy}
              onClick={() => {
                setDraft(note);
                setExpectedNote(note);
                setEditing(true);
              }}
            >
              {note ? (
                <Pencil size={16} />
              ) : (
                <>
                  <Plus size={16} /> Add a note
                </>
              )}
            </button>
          )}
        </>
      )}
    </div>
  );
}
