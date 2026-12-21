import { Dialog } from "./Dialog";
import { Action, type Builder, type State } from "./State";
import { GroceryBody } from "./groceries";
import { ShoppingLists, ShoppingRecipeForm } from "./lists";
import { MealForm } from "./plan";
import { CollectionForm, Collections, RecipeDetail } from "./recipes";
import { TimersPanel } from "./timers";
import { ChatGPTSetup, FeedbackForm } from "./support";
import { RecipeEditor, RecipeForm, RecipeImport } from "./editor";

/** Both layouts share the same modal destinations. Only the narrow layout expands editors. */
export function Dialogs(h: Builder, state: State) {
  const { modal, mobileLayout: fullScreen, conflictPath, busy: loading } = state;

  if (!modal) return;
  const close = Action.Closed();
  const recover = conflictPath ? Action.Recovered() : undefined;

  switch (modal.kind) {
    case "import":
      return Dialog(h, {
        title: "Import a recipe",
        close,
        timer: TimersPanel(h, state),
        children: RecipeImport(h, state),
      });
    case "editor":
      return RecipeEditor(h, {
        view: () =>
          Dialog(h, {
            title: modal.meal
              ? "Edit meal"
              : modal.expectedRevision === null
                ? "Add a recipe"
                : "Edit recipe",
            close,
            fullScreen,
            wide: true,
            shareable: modal.expectedRevision !== null,
            loading,
            timer: modal.expectedRevision !== null && TimersPanel(h, state),
            recover: conflictPath === "groceries" ? undefined : recover,
            children: RecipeForm(h, state),
          }),
      });
    case "chatgpt":
      return Dialog(h, { title: "Use Hearth in ChatGPT", close, children: ChatGPTSetup(h, state) });
    case "feedback":
      return Dialog(h, { title: "File a ticket", shareable: false, close, children: FeedbackForm(h, state) });
    case "shopping-lists":
      return Dialog(h, { title: "Shopping lists", close, fullScreen, children: ShoppingLists(h, state) });
    case "shopping-recipes":
      return Dialog(h, {
        title: "Add from meals",
        close,
        fullScreen,
        children: ShoppingRecipeForm(h, state, modal.list),
      });
    case "grocery":
      return Dialog(h, {
        title: "Grocery item",
        close,
        fullScreen,
        recover,
        loading,
        children: GroceryBody(h, state),
      });
    case "meal":
      return Dialog(h, {
        title: modal.meal.revision ? "Edit meal" : "Add a meal",
        close,
        fullScreen,
        recover,
        loading,
        children: MealForm(h, state),
      });
    case "collections":
      return Dialog(h, {
        title: "Manage collections",
        close,
        timer: TimersPanel(h, state),
        children: Collections(h, state),
      });
    case "collection":
      return Dialog(h, {
        title: modal.collection.revision ? "Edit collection" : "Add collection",
        close,
        recover,
        loading,
        timer: TimersPanel(h, state),
        children: CollectionForm(h, state),
      });
    case "recipe":
      return Dialog(h, {
        title: modal.meal ? "Meal details" : "Recipe details",
        close,
        fullScreen: true,
        recover,
        loading,
        timer: TimersPanel(h, state),
        children: RecipeDetail(h, state),
      });
  }
}
