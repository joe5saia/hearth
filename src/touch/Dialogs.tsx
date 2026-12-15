import { Dialog } from "../Dialog";
import { ShoppingRecipeForm } from "../ShoppingRecipeForm";
import { ShoppingLists } from "../ShoppingLists";
import { GroceryForm } from "../GroceryManager";
import { Pencil, Plus } from "lucide-react";
import { CollectionForm } from "../CollectionForm";
import { MealForm } from "../MealForm";
import { RecipeDetail } from "../RecipeDetail";
import { RecipeImport } from "../RecipeImport";
import { ChatGPTSetup } from "../ChatGPTSetup";
import { FeedbackForm } from "../FeedbackForm";
import { RecipeForm } from "../RecipeForm";
import type { Hearth } from "../App";

// MIGRATION(effect-ui/markup): Each `requestAnimationFrame(() => pageOptions.current?.focus())` below returns
// focus to the page menu after a dialog closes; issue `HtmlCommand.focus` from the closing message instead
// and keep the one-frame delay.
/** iPad and iPhone dialogs: which dialog the current modal route shows, and how. */
export function Dialogs({ hearth }: { hearth: Hearth }) {
  const {
    addFromMeals,
    addMeal,
    aisles,
    busy,
    carryOver,
    conflictPath,
    currentList,
    data,
    deleteCollection,
    deleteEditedMeal,
    deleteGrocery,
    deleteList,
    deleteMeal,
    deleteRecipe,
    editorGeneration,
    error,
    linkGrocery,
    mobileLayout,
    modal,
    openList,
    pageOptions,
    recoverDraft,
    recoverGrocery,
    route,
    saveCollection,
    saveGrocery,
    createExtraGrocery,
    saveList,
    saveMeal,
    saveMealNote,
    saveRecipe,
    setError,
    setModal,
    setTimerDialogHost,
    shoppingPending,
    updateRoute,
    viewedMeal,
    viewedRecipe,
  } = hearth;

  return (
    <>
      {modal?.kind === "shopping-recipes" && currentList && (
        <Dialog
          title="Add from meals"
          fullScreen={mobileLayout}
          close={() => {
            if (busy) return;
            setModal(null);
            setError("");
          }}
        >
          <ShoppingRecipeForm
            recipes={data.recipes}
            meals={data.meals}
            groceries={data.groceries}
            list={currentList}
            items={data.shoppingItems}
            busy={busy}
            error={error}
            cancel={() => {
              setModal(null);
              setError("");
            }}
            save={(additions) => addFromMeals(currentList, additions)}
          />
        </Dialog>
      )}
      {modal?.kind === "shopping-lists" && (
        <Dialog
          title="Shopping lists"
          fullScreen={mobileLayout}
          close={() => {
            if (busy) return;
            setModal(null);
            setError("");
          }}
        >
          <ShoppingLists
            lists={data.shoppingLists}
            items={data.shoppingItems}
            selected={currentList}
            busy={busy || shoppingPending > 0}
            error={error}
            open={openList}
            save={saveList}
            remove={deleteList}
            carryOver={carryOver}
          />
        </Dialog>
      )}
      {modal?.kind === "grocery" && (
        <Dialog
          title="Grocery item"
          recover={recoverDraft}
          fullScreen={mobileLayout}
          close={() => {
            if (busy) return;
            setModal(null);
            setError("");
          }}
        >
          <GroceryForm
            key={`${modal.item.id}:${editorGeneration}`}
            item={modal.item}
            aisles={aisles}
            busy={busy}
            error={error}
            cancel={() => {
              setModal(null);
              setError("");
            }}
            save={(item) => (modal.addToList ? createExtraGrocery(item) : saveGrocery(item, true))}
            remove={
              data.groceries.some((item) => item.id === modal.item.id)
                ? () => deleteGrocery(modal.item)
                : undefined
            }
          />
        </Dialog>
      )}
      {modal?.kind === "collections" && (
        <Dialog
          timerHost={setTimerDialogHost}
          title="Manage collections"
          close={() => {
            setModal(null);
            setError("");
            requestAnimationFrame(() => pageOptions.current?.focus());
          }}
        >
          <div className="modal-form">
            <p className="muted">
              Organize your recipes into collections. Deleting a collection keeps its recipes.
            </p>
            {data.collections.map((collection) => (
              <div className="section-heading collection-row" key={collection.id}>
                <div>
                  <strong>{collection.name}</strong>
                  <p className="muted small">
                    {data.recipes.filter((recipe) => recipe.category === collection.name).length}{" "}
                    {data.recipes.filter((recipe) => recipe.category === collection.name).length === 1
                      ? "recipe"
                      : "recipes"}
                  </p>
                </div>
                <button
                  className="secondary small-button"
                  aria-label={`Edit ${collection.name}`}
                  onClick={() => setModal({ kind: "collection", collection })}
                >
                  <Pencil size={16} /> Edit
                </button>
              </div>
            ))}
            {!data.collections.length && <p>No collections yet. Add one to get started.</p>}
            <button
              className="primary"
              onClick={() =>
                setModal({ kind: "collection", collection: { id: crypto.randomUUID(), name: "" } })
              }
            >
              <Plus size={16} /> Add collection
            </button>
          </div>
        </Dialog>
      )}
      {modal?.kind === "collection" && (
        <Dialog
          recover={recoverDraft}
          timerHost={setTimerDialogHost}
          title={modal.collection.revision ? "Edit collection" : "Add collection"}
          close={() => {
            setModal({ kind: "collections" });
            setError("");
          }}
        >
          <CollectionForm
            key={`${modal.collection.id}:${editorGeneration}`}
            collection={modal.collection}
            busy={busy}
            error={error}
            save={saveCollection}
            remove={
              data.collections.some((collection) => collection.id === modal.collection.id)
                ? () => deleteCollection(modal.collection)
                : undefined
            }
          />
        </Dialog>
      )}
      {modal?.kind === "meal" && (
        <Dialog
          recover={recoverDraft}
          title={modal.meal.revision ? "Edit meal" : "Add a meal"}
          fullScreen={mobileLayout}
          close={() => {
            setModal(null);
            setError("");
          }}
        >
          <MealForm
            key={`${modal.meal.id}:${editorGeneration}`}
            meal={modal.meal}
            recipes={data.recipes}
            busy={busy}
            error={error}
            save={saveMeal}
            remove={
              data.meals.some((meal) => meal.id === modal.meal.id)
                ? () => deleteMeal(modal.meal, true)
                : undefined
            }
            viewRecipe={(recipe, meal) => setModal({ kind: "recipe", recipe, meal, returnToMeal: true })}
          />
        </Dialog>
      )}
      {modal?.kind === "recipe" && viewedRecipe && (
        <Dialog
          recover={recoverDraft}
          timerHost={setTimerDialogHost}
          title={viewedMeal ? "Meal details" : "Recipe details"}
          close={() => {
            setModal(modal.returnToMeal && modal.meal ? { kind: "meal", meal: modal.meal } : null);
            setError("");
          }}
          fullScreen
        >
          <RecipeDetail
            key={`${viewedMeal?.id ?? viewedRecipe.id}:${editorGeneration}`}
            scale={route.scale ?? viewedMeal?.scale ?? 1}
            setScale={(scale) => updateRoute({ scale }, true)}
            recipe={viewedRecipe}
            groceries={data.groceries}
            busy={busy}
            error={error}
            selectGrocery={(index, id) => linkGrocery(viewedRecipe, viewedMeal, index, id)}
            edit={
              modal.returnToMeal
                ? undefined
                : () =>
                    setModal({
                      kind: "editor",
                      recipe: viewedRecipe,
                      meal: viewedMeal,
                    })
            }
            plan={() =>
              modal.meal ? setModal({ kind: "meal", meal: modal.meal }) : addMeal(undefined, modal.recipe.id)
            }
            meal={viewedMeal}
            sourceRecipe={
              viewedMeal ? data.recipes.find((recipe) => recipe.id === viewedMeal.recipeId) : undefined
            }
            openRecipe={(recipe) => setModal({ kind: "recipe", recipe })}
            history={viewedMeal ? [] : data.meals.filter((meal) => meal.recipeId === viewedRecipe.id)}
            openMeal={(meal) => {
              if (meal.recipe) setModal({ kind: "recipe", recipe: meal.recipe, meal });
            }}
            saveNote={
              viewedMeal && !modal.returnToMeal
                ? (note, expectedNote) => saveMealNote(viewedMeal, note, expectedNote)
                : undefined
            }
            returnToMeal={modal.returnToMeal}
          />
        </Dialog>
      )}
      {modal?.kind === "import" && (
        <Dialog
          timerHost={setTimerDialogHost}
          title="Import a recipe"
          close={() => {
            setModal(null);
            requestAnimationFrame(() => pageOptions.current?.focus());
          }}
        >
          <RecipeImport
            imported={(recipe, warnings) => setModal({ kind: "editor", recipe, warnings, isNew: true })}
          />
        </Dialog>
      )}
      {modal?.kind === "chatgpt" && (
        <Dialog
          title="Use Hearth in ChatGPT"
          close={() => {
            setModal(null);
            requestAnimationFrame(() => pageOptions.current?.focus());
          }}
        >
          <ChatGPTSetup />
        </Dialog>
      )}
      {modal?.kind === "feedback" && (
        <Dialog
          title="File a ticket"
          shareable={false}
          close={() => {
            setModal(null);
            requestAnimationFrame(() => pageOptions.current?.focus());
          }}
        >
          <FeedbackForm
            context={modal.context}
            close={() => {
              setModal(null);
              requestAnimationFrame(() => pageOptions.current?.focus());
            }}
          />
        </Dialog>
      )}
      {modal?.kind === "editor" && (
        <Dialog
          recover={conflictPath === "groceries" ? undefined : recoverDraft}
          // Adding a recipe starts from a link, so its header keeps only Close.
          timerHost={modal.isNew ? undefined : setTimerDialogHost}
          shareable={!modal.isNew}
          title={modal.meal ? "Edit meal" : modal.isNew ? "Add a recipe" : "Edit recipe"}
          close={() => {
            setModal(null);
            setError("");
          }}
          wide
          fullScreen={mobileLayout}
        >
          <RecipeForm
            key={`${modal.meal?.id ?? modal.recipe.id}:${editorGeneration}`}
            fullScreen={mobileLayout}
            recipe={modal.recipe}
            meal={modal.meal}
            collections={data.collections}
            groceries={data.groceries}
            aisles={aisles}
            saveGrocery={(item) => saveGrocery(item, false)}
            recoverGrocery={recoverDraft && conflictPath === "groceries" ? recoverGrocery : undefined}
            warnings={modal.warnings}
            busy={busy}
            error={error}
            save={(recipe, meal) => saveRecipe(recipe, meal, modal.isNew)}
            imported={
              modal.isNew && !modal.meal
                ? (recipe, warnings) => setModal({ kind: "editor", recipe, warnings, isNew: true })
                : undefined
            }
            remove={
              modal.meal
                ? () => deleteEditedMeal(modal.meal)
                : data.recipes.some((recipe) => recipe.id === modal.recipe.id)
                  ? () => deleteRecipe(modal.recipe)
                  : undefined
            }
          />
        </Dialog>
      )}
    </>
  );
}
