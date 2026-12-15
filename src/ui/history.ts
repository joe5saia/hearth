import { Effect, Schema } from "effect";
import { Command, Router } from "effect/ui";
import type { Route } from "../navigation";
import { destination, routeHash } from "../navigation";
import { Routes, type Modal } from "./State";
import type { Commands, Next } from "./model";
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

const Focus = Command.make("RestoreFocus", { args: { selector: Schema.String } }, ({ selector }) =>
  Effect.sync(() => {
    requestAnimationFrame(() => document.querySelector<HTMLElement>(selector)?.focus());
  }),
);

/** Restore focus after the dialog is gone and the background is no longer inert. */
export const focusExtra = Focus.make({ selector: ".extra-form input" }).pipe(Command.asNoop);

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

/** A push displaces the forward stack. Entry generations also distinguish a replacement branch at the same index. */
export function go(m: Next, commands: Commands, patch: Partial<Route>, replace = false, canonical = false) {
  const prior = m.route;
  const next = { ...prior, ...patch };
  m.route = next;

  if (next.page !== "shopping" || next.mode !== "builder") m.debouncedBuilderSearch = "";
  const hash = routeHash(next);
  const changed = routeHash(prior) !== hash;

  if (!replace && changed) {
    m.index++;
    m.entry++;
    m.drafts = Object.fromEntries(Object.entries(m.drafts).filter(([key]) => Number(key) < m.index));
    m.entries = Object.fromEntries(Object.entries(m.entries).filter(([key]) => Number(key) < m.index));
  }

  m.entries = { ...m.entries, [m.index]: next };

  if (!canonical && !changed) return;
  const target = destination(next);

  if (canonical || prior.page !== next.page) {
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

    if (replace) commands.push(ShowAddress.make({ hash }).pipe(Command.asNoop));
  }
}

/** A texted dialog has no previous entry. Insert the safe page below it exactly once. */
export function openInitial(m: Next, commands: Commands) {
  const route = m.route;

  if (route.view && m.index === 0) {
    go(m, commands, base, true, true);
    go(m, commands, route);
  } else go(m, commands, {}, true, true);
  restore(m);
}

/** Change dialogs without serializing transient feedback or unsaved meal previews. */
export function open(m: Next, commands: Commands, modal: Modal | null) {
  const previous = m.modal;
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
    case "recipe":
      patch.id = modal.recipe.id;

      if (modal.meal && m.data.meals.some((meal) => meal.id === modal.meal?.id)) patch.meal = modal.meal.id;

      if (modal.returnToMeal && modal.meal) m.drafts = { ...m.drafts, [m.index]: modal.meal };
      break;
    case "editor":
      if (!modal.isNew) patch.id = modal.recipe.id;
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

  if (!modal || (m.busy && ["shopping-lists", "shopping-recipes", "grocery"].includes(modal.kind))) return;

  if (["feedback", "chatgpt", "import", "collections"].includes(modal.kind))
    commands.push(Focus.make({ selector: ".page-options summary" }).pipe(Command.asNoop));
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
