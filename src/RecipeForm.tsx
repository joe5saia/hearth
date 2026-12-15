import { Fragment, useEffect, useRef, useState } from "react";
import { Schema } from "effect";
import { GroceryForm } from "./GroceryManager";
import { matchGrocery } from "./groceries";
import {
  MatchReportSchema,
  displayAmount,
  units,
  ingredientSections,
  RecipeSchema,
  UnitSchema,
  type Collection,
  type IngredientDraft,
  type MealDraft,
  type RecipeDraft,
  type GroceryDraft,
  type GroceryItem,
  newGrocery,
} from "./domain";
import { Check, Clock3, Plus, Search, Trash2, Users, X, Pencil } from "lucide-react";
import { ApiError, api } from "./api";
import { Dialog } from "./Dialog";
import { fetchImportedRecipe } from "./RecipeImport";

function IngredientMatch({
  item,
  groceries,
  index,
  change,
  createProduct,
  busy,
}: {
  item: IngredientDraft;
  groceries: readonly GroceryItem[];
  index: number;
  change: (item: IngredientDraft) => void;
  createProduct: () => void;
  busy: boolean;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const matcher = useRef<HTMLDivElement>(null);

  // Same rule as data-dismiss menus (src/dismiss.ts): a press outside closes the results.
  useEffect(() => {
    if (!open) return;

    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !matcher.current?.contains(event.target)) setOpen(false);
    };

    document.addEventListener("pointerdown", outside);

    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  const automatic = item.groceryItemId === undefined ? matchGrocery(item.name, groceries) : undefined;
  const linked = groceries.find((grocery) => grocery.id === (item.groceryItemId ?? automatic?.id));

  const suggestions = (item.grocerySuggestions ?? []).flatMap((id) => {
    const grocery = groceries.find((entry) => entry.id === id);

    return grocery ? [grocery] : [];
  });

  const search = query.trim().toLowerCase();

  const results = [
    ...suggestions,
    ...groceries.filter((grocery) => !suggestions.some((suggestion) => suggestion.id === grocery.id)),
  ].filter((grocery) =>
    [grocery.name, ...grocery.aliases].some((name) => name.toLowerCase().includes(search)),
  );

  const select = (id: IngredientDraft["groceryItemId"]) => {
    change({
      ...item,
      groceryItemId: id,
      grocerySuggestions: id === undefined ? item.grocerySuggestions : undefined,
    });
    setQuery("");
    setOpen(false);
  };

  return (
    <div ref={matcher} className="ingredient-match">
      {(item.groceryItemId !== undefined || automatic) && (
        <p className="ingredient-match-status">
          {item.groceryItemId === undefined && automatic
            ? `Auto-match: ${automatic.name}`
            : linked
              ? `Linked: ${linked.name}`
              : "Leave unlinked (manual review)"}
        </p>
      )}
      <label className="ingredient-match-search">
        <Search size={18} aria-hidden="true" />
        <input
          type="search"
          aria-label={`Grocery item for ingredient ${index + 1}`}
          placeholder="Search grocery items"
          value={query}
          spellCheck={false}
          onFocus={() => setOpen(true)}
          onChange={(event) => {
            setQuery(event.target.value);
            setOpen(true);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.preventDefault();

            if (event.key === "Escape" && open) {
              event.preventDefault();
              event.stopPropagation();
              setOpen(false);
            }
          }}
        />
      </label>
      {open && (
        <div
          className="ingredient-match-results"
          role="region"
          aria-label={`Matches for ingredient ${index + 1}`}
        >
          <button
            type="button"
            className="ingredient-create"
            disabled={busy || !item.name.trim()}
            onClick={() => {
              setOpen(false);
              createProduct();
            }}
          >
            <Plus size={16} /> New Product
          </button>
          {results.map((grocery) => (
            <button type="button" key={grocery.id} onClick={() => select(grocery.id)}>
              <strong>{grocery.name}</strong>
              <span>
                {displayAmount(grocery)}
                {suggestions.some((item) => item.id === grocery.id) ? " · Potential match · Jev" : ""}
              </span>
            </button>
          ))}
          {!results.length && (
            <p role="status">
              No grocery items match “{query}”. Try another search or choose New Product above.
            </p>
          )}
          <button type="button" onClick={() => select(undefined)}>
            Auto-match on save
          </button>
          <button type="button" onClick={() => select(null)}>
            Leave unlinked (manual review)
          </button>
        </div>
      )}
    </div>
  );
}

// MIGRATION(effect-ui/controlled-dom): The draft lives in this component's Model, seeded from props in
// `init`, and survives a save conflict; a new `editorGeneration` key restarts it. React's `onChange` fires
// per keystroke, so bind the `input` event, not `change`. Keep number fields as the text the user typed until
// it parses, and take the composing flag from the key payload wherever a handler checks
// `nativeEvent.isComposing` today.
/** Edits a saved recipe or a planned meal's own recipe snapshot; the draft survives save conflicts. */
export function RecipeForm({
  fullScreen,
  recipe,
  meal,
  collections,
  groceries,
  aisles,
  saveGrocery,
  recoverGrocery,
  warnings,
  busy,
  error,
  save,
  remove,
  imported,
}: {
  fullScreen: boolean;
  recipe: RecipeDraft;
  meal?: MealDraft | undefined;
  collections: readonly Collection[];
  groceries: readonly GroceryItem[];
  aisles: readonly string[];
  saveGrocery: (item: GroceryDraft) => Promise<boolean>;
  recoverGrocery?: ((id: string) => Promise<GroceryItem | undefined>) | undefined;
  warnings?: readonly string[] | undefined;
  busy: boolean;
  error: string;
  save: (recipe: RecipeDraft, meal?: MealDraft) => Promise<boolean>;
  remove?: (() => Promise<boolean>) | undefined;
  /**
   * Shows the source link first and imports from it on Enter. Receives the imported draft, which
   * keeps this draft's collection when the page names none; the caller replaces this form with it.
   */
  imported?: ((recipe: RecipeDraft, warnings: readonly string[]) => void) | undefined;
}) {
  const [draft, setDraft] = useState<RecipeDraft>({
    ...recipe,
    category:
      meal || collections.some((collection) => collection.name === recipe.category) ? recipe.category : "",
  });

  const [plannedMeal, setPlannedMeal] = useState(meal);

  const [photoError, setPhotoError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [groceryEditor, setGroceryEditor] = useState<{ item: GroceryDraft; index: number } | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState("");
  const [syncFailed, setSyncFailed] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState("");
  const focusSection = useRef<number | null>(null);

  // Each ingredient's section id. Ids are independent of section names, so typing a name that
  // matches a neighbor, or clearing one, never merges sections mid-edit. Saving groups equal names.
  const [runIds, setRunIds] = useState(() => {
    const ids: number[] = [];

    recipe.ingredients.forEach((item, index) =>
      ids.push(index && item.section === recipe.ingredients[index - 1].section ? ids[index - 1] : index),
    );

    return ids;
  });

  const nextRunId = useRef(recipe.ingredients.length);

  const syncIngredients = async () => {
    if (syncing || busy) return;
    setSyncing(true);
    setSyncMessage("");
    setSyncFailed(false);

    try {
      const response = await api("recipes/match", "POST", draft);

      const result = Schema.decodeUnknownSync(
        Schema.Struct({ recipe: RecipeSchema, report: MatchReportSchema }),
      )(await response.json());

      setDraft((current) => ({ ...current, ingredients: result.recipe.ingredients }));
      setSyncFailed(result.report.failed > 0);
      setSyncMessage(
        `${result.report.matched} linked · ${result.report.unmatched} need review · ${result.report.failed} failed. Existing links and exclusions were kept. Save recipe to keep these changes.`,
      );
    } catch (failure) {
      setSyncFailed(true);
      setSyncMessage(
        failure instanceof ApiError
          ? failure.message
          : "Ingredient suggestions couldn’t be loaded. Try syncing again or choose groceries manually; save the recipe to keep your choices.",
      );
    } finally {
      setSyncing(false);
    }
  };

  const importLink = async () => {
    if (importing || !imported || !draft.source.trim()) return;
    setImporting(true);
    setImportError("");

    try {
      const result = await fetchImportedRecipe(draft.source.trim());

      imported({ ...result.recipe, category: result.recipe.category || draft.category }, result.warnings);
    } catch (failure) {
      setImportError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setImporting(false);
    }
  };

  const updateIngredient = (index: number, ingredient: IngredientDraft) =>
    setDraft({
      ...draft,
      ingredients: draft.ingredients.map((item, position) => (position === index ? ingredient : item)),
    });

  const sectionRuns = draft.ingredients.reduce<
    { id: number; section?: string | undefined; indices: number[] }[]
  >((runs, item, index) => {
    const last = runs.at(-1);

    if (last && last.id === runIds[index]) last.indices.push(index);
    else runs.push({ id: runIds[index], section: item.section, indices: [index] });

    return runs;
  }, []);

  // Ingredient changes that add, remove, or regroup rows keep section ids aligned with them.
  const setIngredients = (ingredients: IngredientDraft[], ids: number[]) => {
    setDraft({ ...draft, ingredients });
    setRunIds(ids);
  };

  const sectioned = draft.ingredients.some((item) => item.section !== undefined);

  const setSection = (indices: readonly number[], section: string | undefined) =>
    setDraft({
      ...draft,
      ingredients: draft.ingredients.map((item, position) =>
        indices.includes(position) ? { ...item, section } : item,
      ),
    });

  const addSection = (form: HTMLFormElement | null) => {
    const last = sectionRuns.length - 1;

    if (!sectioned) {
      focusSection.current = sectionRuns[0].id;
      setSection(
        draft.ingredients.map((_, index) => index),
        "",
      );

      return;
    }

    const blank = form?.elements.namedItem(`section-${last}`);

    if (!sectionRuns[last].section?.trim() && blank instanceof HTMLInputElement) {
      blank.reportValidity();

      return;
    }

    const id = nextRunId.current++;

    focusSection.current = id;
    setIngredients(
      [...draft.ingredients, { name: "", quantity: 1, unit: "each", section: "" }],
      [...runIds, id],
    );
  };

  const emptySection = (run: number) =>
    sectionRuns.length > 1 &&
    sectionRuns[run].indices.every((index) => !draft.ingredients[index].name.trim());

  // Removing a heading keeps its ingredients in the neighboring section, or ungroups the list.
  // A section whose ingredients are all still blank, such as one just added, disappears.
  const removeSection = (run: number) => {
    const { indices } = sectionRuns[run];
    const neighbor = sectionRuns[run - 1] ?? sectionRuns[run + 1];

    if (emptySection(run))
      setIngredients(
        draft.ingredients.filter((_, position) => !indices.includes(position)),
        runIds.filter((_, position) => !indices.includes(position)),
      );
    else
      setIngredients(
        draft.ingredients.map((item, position) =>
          indices.includes(position) ? { ...item, section: neighbor?.section } : item,
        ),
        runIds.map((id, position) => (indices.includes(position) && neighbor ? neighbor.id : id)),
      );
  };

  const upload = async (file?: File) => {
    if (!file) return;

    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 1_200_000) {
      setPhotoError("Choose a JPG, PNG, or WebP photo smaller than 1.2 MB.");

      return;
    }

    setPhotoError("");
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result && !(reader.result instanceof ArrayBuffer))
        setDraft((current) => ({ ...current, photo: reader.result?.toString() ?? "" }));
    };

    reader.onerror = () => setPhotoError("That photo couldn’t be read. Please try another.");
    reader.readAsDataURL(file);
  };

  return (
    <>
      <form
        className="modal-form recipe-form"
        aria-busy={syncing}
        onSubmit={(event) => {
          event.preventDefault();

          const ingredients = draft.ingredients.map((item) =>
            item.section === undefined ? item : { ...item, section: item.section.trim() },
          );

          if (!syncing)
            save(
              {
                ...draft,
                ingredients: ingredientSections(ingredients).flatMap(({ items }) =>
                  items.map(({ item }) => item),
                ),
              },
              plannedMeal,
            );
        }}
      >
        <div className="recipe-fields">
          <fieldset className="recipe-fields-content" disabled={busy || syncing || importing}>
            {imported && (
              <label className="recipe-link-field">
                Paste a recipe link and press Enter to import it
                <input
                  type="url"
                  inputMode="url"
                  enterKeyHint="go"
                  maxLength={4000}
                  placeholder="https://"
                  value={draft.source}
                  onChange={(event) => setDraft({ ...draft, source: event.target.value })}
                  onKeyDown={(event) => {
                    // Enter imports here; it must not submit the recipe form below.
                    if (event.key !== "Enter") return;
                    event.preventDefault();
                    importLink();
                  }}
                />
              </label>
            )}
            {importing && <p role="status">Importing the recipe. This can take up to 20 seconds.</p>}
            {importError && (
              <p className="error" role="alert">
                {importError}
              </p>
            )}
            {warnings && (
              <div className="field-hint" role="status">
                Review the imported recipe, quantities, and collection before saving. Timing follows the
                source; marinating or resting may be additional.
                {warnings.map((warning) => (
                  <p key={warning}>{warning}</p>
                ))}
              </div>
            )}
            <div className="detail-title recipe-edit-title">
              <label className="recipe-title-field">
                <span className="sr-only">{meal ? "Meal name" : "Recipe name"}</span>
                <textarea
                  aria-label={meal ? "Meal name" : "Recipe name"}
                  data-select-on-focus
                  rows={1}
                  required
                  maxLength={150}
                  placeholder="Grandma’s Sunday pasta"
                  value={draft.title}
                  onChange={(event) => setDraft({ ...draft, title: event.target.value })}
                />
              </label>
              <div className="detail-meta recipe-edit-meta">
                <label>
                  <Users size={16} />
                  <span className="sr-only">Servings</span>
                  <input
                    aria-label="Servings"
                    type="number"
                    min="0.5"
                    max="100"
                    step="0.5"
                    required
                    value={draft.servings}
                    onChange={(event) => setDraft({ ...draft, servings: event.target.valueAsNumber })}
                  />
                  <span>servings</span>
                </label>
                <label>
                  <Clock3 size={16} />
                  <span className="sr-only">Time (minutes)</span>
                  <input
                    aria-label="Time (minutes)"
                    type="number"
                    min="1"
                    max="10000"
                    required
                    value={draft.minutes}
                    onChange={(event) => setDraft({ ...draft, minutes: event.target.valueAsNumber })}
                  />
                  <span>min</span>
                </label>
                <label>
                  <span className="sr-only">Collection</span>
                  <select
                    value={draft.category}
                    onChange={(event) => setDraft({ ...draft, category: event.target.value })}
                  >
                    <option value="">Uncollected</option>
                    {meal &&
                      draft.category &&
                      !collections.some((collection) => collection.name === draft.category) && (
                        <option value={draft.category}>{draft.category}</option>
                      )}
                    {collections.map((collection) => (
                      <option key={collection.id} value={collection.name}>
                        {collection.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {!meal && (
                <p className="field-hint recipe-edit-hint">
                  Select any field to edit. Save recipe to keep your changes. Amounts are for one batch.
                </p>
              )}
            </div>
            {plannedMeal && (
              <div className="meal-edit-plan">
                <div className="form-grid">
                  <label>
                    Date
                    <input
                      type="date"
                      required
                      value={plannedMeal.date}
                      onChange={(event) => setPlannedMeal({ ...plannedMeal, date: event.target.value })}
                    />
                  </label>
                  <label>
                    Meal
                    <select
                      aria-label="Meal"
                      value={plannedMeal.slot}
                      onChange={(event) => {
                        const slot = event.target.value;

                        if (slot === "Breakfast" || slot === "Lunch" || slot === "Dinner")
                          setPlannedMeal({ ...plannedMeal, slot });
                      }}
                    >
                      <option>Breakfast</option>
                      <option>Lunch</option>
                      <option>Dinner</option>
                    </select>
                  </label>
                  <label>
                    Scale
                    <input
                      type="number"
                      required
                      min="0.01"
                      max="100"
                      step="any"
                      value={plannedMeal.scale}
                      onChange={(event) =>
                        setPlannedMeal({ ...plannedMeal, scale: event.target.valueAsNumber })
                      }
                    />
                  </label>
                </div>
                <label>
                  Meal note
                  <textarea
                    aria-label="Meal note"
                    maxLength={2000}
                    value={plannedMeal.note}
                    onChange={(event) => setPlannedMeal({ ...plannedMeal, note: event.target.value })}
                  />
                </label>
              </div>
            )}
            <div className="detail-columns recipe-edit-columns">
              <section className="editor-section">
                <div className="ingredients-heading">
                  <h2>Ingredients</h2>
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || syncing}
                    onClick={(event) => {
                      if (event.currentTarget.form?.reportValidity()) void syncIngredients();
                    }}
                  >
                    {syncing ? "Syncing ingredients…" : "Start Grocery Linking"}
                  </button>
                </div>
                {syncMessage && (
                  <p className={syncFailed ? "error" : "field-hint"} role={syncFailed ? "alert" : "status"}>
                    {syncMessage}
                  </p>
                )}
                {sectionRuns.map((run, runIndex) => (
                  <Fragment key={run.id}>
                    {run.section !== undefined && (
                      <div className="ingredient-section-editor">
                        <input
                          name={`section-${runIndex}`}
                          aria-label={`Section ${runIndex + 1} name`}
                          placeholder="Section name, such as Sauce"
                          maxLength={100}
                          required
                          pattern=".*\S.*"
                          title="Enter a section name, such as Sauce."
                          value={run.section}
                          ref={(element) => {
                            if (element && focusSection.current === run.id) {
                              focusSection.current = null;
                              element.focus();
                            }
                          }}
                          onChange={(event) => setSection(run.indices, event.target.value)}
                        />
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={
                            emptySection(runIndex)
                              ? `Remove empty section ${runIndex + 1}`
                              : `Remove section ${runIndex + 1} heading and keep its ingredients`
                          }
                          title={
                            emptySection(runIndex)
                              ? "Remove empty section"
                              : "Remove heading (keeps ingredients)"
                          }
                          onClick={() => removeSection(runIndex)}
                        >
                          <X size={16} />
                        </button>
                      </div>
                    )}
                    {run.indices.map((index) => {
                      const item = draft.ingredients[index];

                      const automatic =
                        item.groceryItemId === undefined ? matchGrocery(item.name, groceries) : undefined;

                      const linked = groceries.find(
                        (entry) => entry.id === (item.groceryItemId ?? automatic?.id),
                      );

                      return (
                        <div className="ingredient-editor" key={index}>
                          <textarea
                            rows={1}
                            data-select-on-focus
                            aria-label={`Ingredient ${index + 1} name`}
                            placeholder="Ingredient"
                            maxLength={150}
                            required
                            value={item.name}
                            onChange={(event) =>
                              updateIngredient(index, {
                                ...item,
                                name: event.target.value,
                                originalText: undefined,
                                groceryItemId: undefined,
                                grocerySuggestions: undefined,
                              })
                            }
                          />
                          <input
                            aria-label={`Ingredient ${index + 1} quantity`}
                            type="number"
                            min="0.01"
                            max="1000000"
                            step="any"
                            required
                            value={item.quantity}
                            onChange={(event) =>
                              updateIngredient(index, { ...item, quantity: event.target.valueAsNumber })
                            }
                          />
                          <select
                            aria-label={`Ingredient ${index + 1} unit`}
                            value={item.unit}
                            onChange={(event) =>
                              updateIngredient(index, {
                                ...item,
                                unit: Schema.decodeUnknownSync(UnitSchema)(event.target.value),
                              })
                            }
                          >
                            {units.map((unit) => (
                              <option key={unit}>{unit}</option>
                            ))}
                          </select>
                          <button
                            type="button"
                            className="icon-button"
                            aria-label={`Remove ingredient ${index + 1}`}
                            disabled={draft.ingredients.length === 1}
                            onClick={() =>
                              setIngredients(
                                draft.ingredients.filter((_, position) => position !== index),
                                runIds.filter((_, position) => position !== index),
                              )
                            }
                          >
                            <X size={16} />
                          </button>
                          <details className="ingredient-link-editor">
                            <summary>{linked?.name ?? "No grocery item linked"}</summary>
                            <IngredientMatch
                              item={item}
                              groceries={groceries}
                              index={index}
                              change={(ingredient) => updateIngredient(index, ingredient)}
                              createProduct={() =>
                                setGroceryEditor({ item: newGrocery(item.name, item.unit), index })
                              }
                              busy={busy}
                            />
                            {linked && (
                              <button
                                type="button"
                                className="text-button"
                                disabled={busy}
                                onClick={() => setGroceryEditor({ item: linked, index })}
                              >
                                <Pencil size={13} /> Edit product
                              </button>
                            )}
                          </details>
                        </div>
                      );
                    })}
                    <div className="ingredient-editor-actions">
                      <button
                        type="button"
                        className="text-button"
                        aria-label={
                          run.section === undefined
                            ? undefined
                            : `Add ingredient to ${run.section.trim() || `section ${runIndex + 1}`}`
                        }
                        onClick={() => {
                          const after = run.indices[run.indices.length - 1] + 1;

                          setIngredients(
                            draft.ingredients.toSpliced(after, 0, {
                              name: "",
                              quantity: 1,
                              unit: "each",
                              section: run.section,
                            }),
                            runIds.toSpliced(after, 0, run.id),
                          );
                        }}
                      >
                        <Plus size={15} /> Add ingredient
                      </button>
                      {runIndex === sectionRuns.length - 1 && (
                        <button
                          type="button"
                          className="text-button"
                          onClick={(event) => addSection(event.currentTarget.form)}
                        >
                          <Plus size={15} /> Add section
                        </button>
                      )}
                    </div>
                  </Fragment>
                ))}
              </section>
              <section className="editor-section">
                <h2>Let’s make it</h2>
                {draft.instructions.map((step, index) => (
                  <div className="instruction-editor" key={index}>
                    <span>{index + 1}</span>
                    <textarea
                      rows={1}
                      required
                      aria-label={`Step ${index + 1}`}
                      maxLength={10000}
                      placeholder="What happens next?"
                      value={step}
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          instructions: draft.instructions.map((value, position) =>
                            position === index ? event.target.value : value,
                          ),
                        })
                      }
                    />
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Remove step ${index + 1}`}
                      disabled={draft.instructions.length === 1}
                      onClick={() =>
                        setDraft({
                          ...draft,
                          instructions: draft.instructions.filter((_, position) => position !== index),
                        })
                      }
                    >
                      <X size={16} />
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  className="text-button"
                  onClick={() => setDraft({ ...draft, instructions: [...draft.instructions, ""] })}
                >
                  <Plus size={15} /> Add step
                </button>
              </section>
            </div>
            <details className="form-details recipe-edit-about">
              <summary>About this recipe</summary>
              <label>
                A few words about it
                <textarea
                  maxLength={2000}
                  placeholder="What makes this one a keeper?"
                  value={draft.description}
                  onChange={(event) => setDraft({ ...draft, description: event.target.value })}
                />
              </label>
              <details className="form-details">
                <summary>{imported ? "Photo (optional)" : "Source & photo (optional)"}</summary>
                {!imported && (
                  <label>
                    Source URL <span className="muted">(optional)</span>
                    <input
                      type="url"
                      placeholder="https://…"
                      value={draft.source}
                      onChange={(event) => setDraft({ ...draft, source: event.target.value })}
                    />
                  </label>
                )}
                <div className="photo-fields">
                  <label>
                    Photo URL <span className="muted">(or upload below)</span>
                    <input
                      placeholder="https://…"
                      value={/^(data:|\/photos\/upload-)/.test(draft.photo) ? "Uploaded photo" : draft.photo}
                      readOnly={/^(data:|\/photos\/upload-)/.test(draft.photo)}
                      onChange={(event) => setDraft({ ...draft, photo: event.target.value })}
                    />
                  </label>
                  <label className="file-label">
                    Upload a photo
                    <input
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      onChange={(event) => upload(event.target.files?.[0])}
                    />
                  </label>
                  {draft.photo && (
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => setDraft({ ...draft, photo: "" })}
                    >
                      Remove photo
                    </button>
                  )}
                  {photoError && <p className="error">{photoError}</p>}
                </div>
              </details>
            </details>
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            {confirmDelete && (
              <div className="delete-confirm">
                <p>Delete this recipe permanently? Your meals will be kept.</p>
                <button type="button" className="danger text-button" disabled={busy} onClick={remove}>
                  Yes, delete recipe
                </button>
                <button type="button" className="text-button" onClick={() => setConfirmDelete(false)}>
                  Keep recipe
                </button>
              </div>
            )}
          </fieldset>
        </div>
        <div className="form-actions">
          {remove && (
            <button
              type="button"
              className="danger text-button"
              disabled={busy || syncing}
              onClick={() => (meal ? remove() : setConfirmDelete(true))}
            >
              <Trash2 size={15} /> {meal ? "Remove meal" : "Delete recipe"}
            </button>
          )}
          <button className="primary" disabled={busy || syncing}>
            {busy ? "Saving…" : meal ? "Save meal" : "Save recipe"}
            <Check size={16} />
          </button>
        </div>
      </form>
      {groceryEditor && (
        <Dialog
          title="Grocery item for ingredient"
          fullScreen={fullScreen}
          close={() => setGroceryEditor(null)}
          recover={
            recoverGrocery
              ? async () => {
                  try {
                    const item = await recoverGrocery(groceryEditor.item.id);
                    setGroceryEditor(item ? { ...groceryEditor, item } : null);
                  } catch {
                    // Keep both drafts open; the existing conflict still offers a safe retry.
                  }
                }
              : undefined
          }
        >
          <GroceryForm
            key={`${groceryEditor.item.id}:${groceryEditor.item.revision ?? "new"}`}
            item={groceryEditor.item}
            aisles={aisles}
            busy={busy}
            error={error}
            cancel={() => setGroceryEditor(null)}
            save={async (item) => {
              if (!(await saveGrocery(item))) return false;
              setDraft((current) => ({
                ...current,
                ingredients: current.ingredients.map((ingredient, index) =>
                  index === groceryEditor.index ? { ...ingredient, groceryItemId: item.id } : ingredient,
                ),
              }));
              setGroceryEditor(null);

              return true;
            }}
          />
        </Dialog>
      )}
    </>
  );
}
