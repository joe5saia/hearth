import { Effect, Schema } from "effect";
import { Command, Router } from "effect/ui";
import type { Route } from "../navigation";
import { destination, readRoute, routeHash } from "../navigation";
import { LocationState, Routes, type Modal } from "./State";
import { type Commands, type Next, saving } from "./model";
import { resolveModal } from "./resolve";

/** Fields that belong only to the top dialog. */
export const base = {
  view: undefined,
  id: undefined,
  meal: undefined,
  recipe: undefined,
  date: undefined,
  scale: undefined,
};

/** Asks the component that renders `target` to focus it; the provider has no elements of its own. */
export function refocus(m: Next, target: "extra" | "options") {
  m.focus = { target, sequence: (m.focus?.sequence ?? 0) + 1 };
}

// BrowserRouter batches same-page replacements for 200 ms. A link copied immediately after
// changing scale or clearing a filter must already include that change. Keep the router's entry.
const ShowAddress = Command.make("ShowAddress", { args: { hash: Schema.String } }, ({ hash }) =>
  Effect.sync(() => {
    if (location.hash !== hash) history.replaceState(history.state, "", hash);
  }),
);

/** Resolve a URL without ever replacing an in-progress editor from an ordinary household refresh. */
export function restore(m: Next) {
  const modal = resolveModal(m.route, m.data, m.drafts, m.index);
  m.modal = modal ?? null;
  m.conflictPath = "";
  m.error =
    modal === undefined
      ? "This item is no longer available. It may have been deleted from your household."
      : "";
}

/**
 * Makes the address of the first household canonical, and puts the page below a dialog opened from a link.
 *
 * The Model's route is a copy of the router's. When the browser has moved since `index` and `route` were
 * read, such as a navigation link tapped as the household arrived, nothing is written: writing would send
 * the address back to the page the reader just left, and that move's `Visited` message corrects the Model.
 */
export class Arrive extends Command.Service<Arrive>()("Hearth/Arrive", {
  args: { index: Schema.Number, route: LocationState },
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Router.Router,
      (router) =>
        ({ index, route }) =>
          Effect.suspend(() => {
            const now = router.location();

            if (now.index !== index || routeHash(readRoute(now.url)) !== routeHash(route)) return Effect.void;

            return route.view && index === 0
              ? Effect.andThen(
                  router.replace(destination({ ...route, ...base })),
                  router.push(destination(route)),
                )
              : router.replace(destination(route));
          }),
    ),
  );
}

/** A push displaces the forward stack. Entry generations also distinguish a replacement branch at the same index. */
function record(m: Next, patch: Partial<Route>, replace: boolean) {
  const prior = m.route;
  const next = { ...prior, ...patch };
  m.route = next;

  if (next.page !== "shopping" || next.mode !== "builder") m.debouncedBuilderSearch = "";
  const changed = routeHash(prior) !== routeHash(next);

  if (!replace && changed) {
    m.index++;
    m.entry++;
    m.drafts = Object.fromEntries(Object.entries(m.drafts).filter(([key]) => Number(key) < m.index));
    m.entries = Object.fromEntries(Object.entries(m.entries).filter(([key]) => Number(key) < m.index));
  }

  m.entries = { ...m.entries, [m.index]: next };

  return { prior, next, changed };
}

/** Moves the Model and the router together; a patch that prints the same address does nothing more. */
export function go(m: Next, commands: Commands, patch: Partial<Route>, replace = false) {
  const { prior, next, changed } = record(m, patch, replace);

  if (!changed) return;
  const target = destination(next);

  if (prior.page !== next.page) {
    commands.push(
      (replace ? Router.replace(Routes, target) : Router.push(Routes, target)).pipe(Command.asNoop),
    );
  } else {
    // A patch must explicitly remove absent fields, including those of the previous dialog.
    commands.push(
      Router.patchSearch(
        Routes,
        target,
        {
          ...base,
          week: undefined,
          mode: undefined,
          list: undefined,
          collection: undefined,
          search: undefined,
          sort: undefined,
          ...target.search,
        },
        { history: replace ? "replace" : "push" },
      ).pipe(Command.asNoop),
    );

    if (replace) commands.push(ShowAddress.make({ hash: routeHash(next) }).pipe(Command.asNoop));
  }
}

/** A texted dialog has no previous entry. Insert the safe page below it exactly once. */
export function openInitial(m: Next, commands: Commands) {
  const route = m.route;
  commands.push(Arrive.make({ index: m.index, route }).pipe(Command.asNoop));

  if (route.view && m.index === 0) {
    record(m, base, true);
    record(m, route, false);
  } else record(m, {}, true);
  restore(m);
}

/** Change dialogs without serializing transient feedback or unsaved meal previews. */
export function open(m: Next, commands: Commands, modal: Modal | null) {
  const previous = m.modal;
  m.editorGeneration++;
  m.conflictPath = "";
  m.error = "";
  m.modal = modal;

  if (modal?.kind === "feedback" || (!modal && previous?.kind === "feedback")) return;

  if (!modal) {
    // A pasted hash can have an index but no matching parent in this tab's Hearth session.
    if (m.route.view && m.entries[m.index - 1]?.page === m.route.page)
      commands.push(Router.Back.make().pipe(Command.asNoop));
    else go(m, commands, base, true);

    return;
  }

  if (
    (modal.kind === "meal" || modal.kind === "collections") &&
    m.entries[m.index - 1]?.view === modal.kind
  ) {
    commands.push(Router.Back.make().pipe(Command.asNoop));

    return;
  }

  const patch: Partial<Route> = { ...base, view: modal.kind };

  switch (modal.kind) {
    case "shopping-recipes":
      patch.list = modal.list.id;
      break;
    case "recipe":
      patch.id = modal.recipe.id;

      if (modal.meal && m.data.meals.some((meal) => meal.id === modal.meal?.id)) patch.meal = modal.meal.id;

      if (modal.returnToMeal && modal.meal) m.drafts = { ...m.drafts, [m.index]: modal.meal };
      break;
    case "editor":
      if (modal.expectedRevision !== null) patch.id = modal.recipe.id;
      patch.meal = modal.meal?.id;
      break;
    case "meal":
      if (m.data.meals.some((meal) => meal.id === modal.meal.id)) patch.id = modal.meal.id;
      else {
        patch.date = modal.meal.date;
        patch.recipe = modal.meal.recipeId ?? undefined;
      }

      break;
    case "grocery":
      if (m.data.groceries.some((item) => item.id === modal.item.id)) patch.id = modal.item.id;
      break;
    case "collection":
      if (m.data.collections.some((item) => item.id === modal.collection.id)) patch.id = modal.collection.id;
      break;
  }

  go(m, commands, patch);
}

/** The close button and Escape have the same parent and busy rules as the dialog's cancel action. */
export function close(m: Next, commands: Commands) {
  const modal = m.modal;

  if (!modal || (saving(m).busy && ["shopping-lists", "shopping-recipes", "grocery"].includes(modal.kind)))
    return;

  if (["feedback", "chatgpt", "import", "collections"].includes(modal.kind)) refocus(m, "options");
  open(
    m,
    commands,
    modal.kind === "collection"
      ? { kind: "collections" }
      : modal.kind === "recipe" && modal.returnToMeal && modal.meal
        ? { kind: "meal", meal: modal.meal }
        : null,
  );
}
