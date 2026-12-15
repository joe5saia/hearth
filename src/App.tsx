import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { Schema } from "effect";
import { listName } from "./ShoppingLists";
import { readRoute, recipeSorts, routeHash, type Page, type Route } from "./navigation";
import { device } from "./device";
import { DesktopApp } from "./desktop/DesktopApp";
import { TouchApp } from "./touch/TouchApp";
import { feedbackURL, type FeedbackInput } from "./feedback-contract";
import { browserEvent, browserOperation, browserResponse, measureCommit } from "./browser-observability";
import { GrocerySearch } from "./ingredient-matching";
import {
  MatchReportSchema,
  dateKey,
  defaultShoppingList,
  shoppingList,
  weekStart,
  nextDinnerDate,
  matchesRecipeSearch,
  RecipeSchema,
  HouseholdSchema,
  type CalendarDate,
  type Household,
  type Collection,
  type MealDraft,
  type RecipeDraft,
  type GroceryDraft,
  type GroceryId,
  type Recipe,
  type GroceryItem,
  type ShoppingAddition,
  type ShoppingItem,
  type ShoppingList,
  type ShoppingListItem,
  type ShoppingListSchema,
  type ShoppingOrder,
  newGrocery,
} from "./domain";
import { ApiError, api } from "./api";
import { readableDate } from "./format";

const mobileViewport = "(max-width: 850px), (pointer: coarse) and (max-height: 500px)";

type ShoppingEdit =
  | { kind: "order"; order: ShoppingOrder }
  | { kind: "item"; listId: string; groceryId: GroceryId; checked?: 0 | 1; packages?: number }
  | { kind: "add"; listId: string; items: readonly ShoppingAddition[] }
  | { kind: "remove"; listId: string; groceryIds: readonly GroceryId[] };

type ShoppingState = Pick<Household, "shoppingOrder" | "shoppingItems">;

// Keeps the oldest 50, like the server's merge.
const mergeSources = (a: ShoppingListItem["sources"], b: ShoppingListItem["sources"]) =>
  [...new Map([...a, ...b].map((source) => [JSON.stringify(source), source])).values()].slice(0, 50);

// MIGRATION(effect-ui/shopping-queue): Keep `applyShoppingEdit` and `mergeSources` as they are: pure
// functions the provider's `update` calls. Do not replace them with `Query` optimistic patches during the
// port.
// Mirrors the server's list writes so optimistic rows match what the refresh will return.
function applyShoppingEdit(state: ShoppingState, edit: ShoppingEdit): ShoppingState {
  if (edit.kind === "order") return { ...state, shoppingOrder: edit.order };
  const now = new Date().toISOString();
  const onList = (entry: ShoppingListItem) => entry.listId === edit.listId;

  if (edit.kind === "remove")
    return {
      ...state,
      shoppingItems: state.shoppingItems.filter(
        (entry) => !onList(entry) || !edit.groceryIds.includes(entry.groceryId),
      ),
    };

  if (edit.kind === "item")
    return {
      ...state,
      shoppingItems: state.shoppingItems.map((entry) =>
        onList(entry) && entry.groceryId === edit.groceryId
          ? {
              ...entry,
              checked: edit.checked ?? entry.checked,
              checkedAt:
                edit.checked === undefined || edit.checked === entry.checked
                  ? entry.checkedAt
                  : edit.checked
                    ? now
                    : null,
              packages: edit.packages ?? entry.packages,
            }
          : entry,
      ),
    };

  const items = [...state.shoppingItems];

  for (const addition of edit.items) {
    const index = items.findIndex((entry) => onList(entry) && entry.groceryId === addition.groceryId);
    const prior = items[index];
    const sources = addition.sources ?? [];

    if (!prior)
      items.push({
        listId: edit.listId,
        groceryId: addition.groceryId,
        checked: addition.checked ?? 0,
        packages: addition.packages ?? 1,
        sources,
        addedAt: now,
        checkedAt: addition.checked ? now : null,
      });
    else if (addition.replace)
      items[index] = {
        ...prior,
        checked: addition.checked ?? 0,
        checkedAt:
          (addition.checked ?? 0) === prior.checked ? prior.checkedAt : addition.checked ? now : null,
        packages: addition.packages ?? prior.packages,
        sources: mergeSources(prior.sources, sources),
      };
    else if (!prior.checked && (addition.packages === undefined || addition.packages === prior.packages))
      items[index] = { ...prior, sources: mergeSources(prior.sources, sources) };
  }

  return { ...state, shoppingItems: items };
}

type Modal =
  | { kind: "collections" }
  | { kind: "shopping-recipes" }
  | { kind: "shopping-lists" }
  | { kind: "chatgpt" }
  | { kind: "feedback"; context: FeedbackInput["context"] }
  /** `addToList` puts a new grocery on the open shopping list when it is saved. */
  | { kind: "grocery"; item: GroceryDraft; addToList?: boolean }
  | { kind: "collection"; collection: Collection }
  | { kind: "meal"; meal: MealDraft }
  | { kind: "recipe"; recipe: Recipe; meal?: MealDraft | undefined; returnToMeal?: boolean }
  | { kind: "import" }
  | {
      kind: "editor";
      recipe: RecipeDraft;
      meal?: MealDraft | undefined;
      isNew?: boolean;
      warnings?: readonly string[];
    };

const emptyHousehold: Household = {
  collections: [],
  recipes: [],
  recipesAdded: [],
  meals: [],
  shoppingLists: [],
  shoppingItems: [],
  groceries: [],
  shoppingOrder: { aisles: [], items: [] },
};

// MIGRATION(effect-ui/state): This hook becomes one `Hearth` provider component hosted on the root with
// `Component.provide`; both UI families read it with `reads` and act with `$.send`. Every `useState` and
// every `useRef` that holds data (`shoppingEdits`, `shoppingRevision`, `mutationEpoch`, `refreshSequence`,
// `confirmedShopping`, `mealDrafts`) becomes a Model field; each returned action becomes a past-tense
// message. Refs to DOM nodes (`planStart`, `planEnd`, `planToolbar`, `pageOptions`, `extraInput`) become
// mounts or `HtmlCommand.focus` targets. Port it whole first and split it into feature components only after
// the golden suite passes.
/**
 * Owns household browser state, queued shopping writes, API synchronization, and hash navigation
 * for every UI family. Returns the state and actions the desktop and touch views render.
 */
export function useHearth() {
  const [route, setRoute] = useState(readRoute);
  const routeRef = useRef(route);
  const entries = useRef(new Map<string, Route>());
  const lastHistoryEvent = useRef("");
  const { page, week, search, collection: collectionFilter, sort: recipeSort } = route;
  const [planWindow, setPlanWindow] = useState({ week, before: 0, count: 1 });
  const planStart = useRef<HTMLButtonElement>(null);
  const planEnd = useRef<HTMLButtonElement>(null);
  const planToolbar = useRef<HTMLDivElement>(null);
  const planAnchor = useRef<{ element: Element; top: number; week: Route["week"] } | null>(null);

  if (planWindow.week !== week) setPlanWindow({ week, before: 0, count: 1 });

  const loadEarlierPlanWeek = useCallback(() => {
    const firstWeek = document.querySelector(".plan-week");

    if (!firstWeek || planAnchor.current) return;
    planAnchor.current = { element: firstWeek, top: firstWeek.getBoundingClientRect().top, week };
    setPlanWindow((current) => ({ ...current, before: current.before + 1 }));
  }, [week]);

  const shoppingMode = route.mode === "focus";
  const listBuilder = route.mode === "builder";
  const arranging = route.mode === "arrange";
  const [mobileLayout, setMobileLayout] = useState(() => window.matchMedia(mobileViewport).matches);
  const [data, setData] = useState<Household>(emptyHousehold);

  const aisles = useMemo(
    () =>
      [...new Set(data.groceries.map((item) => item.aisle.trim()).filter(Boolean))].sort((a, b) =>
        a.localeCompare(b, undefined, { numeric: true }),
      ),
    [data.groceries],
  );

  const [loaded, setLoaded] = useState(false);
  const previous = useRef({ loaded, recipes: data.recipes, items: data.shoppingItems });
  const { view, mode, list } = route;
  useLayoutEffect(() => {
    const prior = previous.current;
    previous.current = { loaded, recipes: data.recipes, items: data.shoppingItems };
    measureCommit(
      { page, view, mode },
      !loaded
        ? "loading"
        : !prior.loaded
          ? "initial"
          : prior.recipes !== data.recipes
            ? "refresh"
            : prior.items !== data.shoppingItems
              ? "shopping-edit"
              : "navigation",
    );
  }, [loaded, page, view, mode, list, week, data.recipes, data.shoppingItems]);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [undo, setUndo] = useState<{ message: string; run: () => void } | null>(null);
  const [busy, setBusy] = useState(false);
  const [modal, setModalState] = useState<Modal | null>(null);
  const [conflictEntry, setConflictEntry] = useState<string>();
  const [conflictPath, setConflictPath] = useState("");
  const [editorGeneration, setEditorGeneration] = useState(0);
  // Only transient nested meal previews keep a draft, in memory, never in URLs/history storage.
  const mealDrafts = useRef(new Map<string, MealDraft>());
  const routeLoaded = useRef(false);
  const [extra, setExtra] = useState("");
  const extraInput = useRef<HTMLInputElement>(null);
  const builderSearch = search;
  const [debouncedBuilderSearch, setDebouncedBuilderSearch] = useState("");
  const [shoppingPending, setShoppingPending] = useState(0);
  const shoppingEdits = useRef<ShoppingEdit[]>([]);
  const shoppingWrites = useRef<Promise<boolean | void>>(Promise.resolve());
  const shoppingRevision = useRef(0);
  const confirmedShopping = useRef<ShoppingState>(emptyHousehold);
  const [timerHeaderHost, setTimerHeaderHost] = useState<HTMLDivElement | null>(null);
  const [timerDialogHost, setTimerDialogHost] = useState<HTMLDivElement | null>(null);
  const [jumpDate, setJumpDate] = useState<CalendarDate | null>(null);
  const [selectedPlanDate, setSelectedPlanDate] = useState<CalendarDate | null>(null);
  const pageOptions = useRef<HTMLElement>(null);
  const initialLoad = useRef(true);
  const refreshSequence = useRef(0);
  const mutationEpoch = useRef(0);

  // MIGRATION(effect-ui/routing): `updateRoute`, `setModal`, `finishEditing` and the `popstate` effect below
  // define when a change pushes, replaces, or goes Back, and they build a Back destination for a texted deep
  // link. `BrowserRouter` takes over `history.state`, so re-express `history.state.hearth` (`key`, `parent`,
  // `parentHash`) with the Router's location index and entry state, using `Router.push` for page changes and
  // `Router.patchSearch` (quiet, with `history: "push"` for dialogs) for everything else. Build the Router
  // with `scroll`, `focus` and `announce` off: today only a page change scrolls to the top, and nothing is
  // announced or refocused. Unverified: that closing a dialog can still choose Back or replace from the
  // Router's location alone.
  const updateRoute = (patch: Partial<Route>, replace = false) => {
    lastHistoryEvent.current = "";
    const next = { ...routeRef.current, ...patch };
    const hash = routeHash(next);

    if (hash !== routeHash(routeRef.current)) {
      const state = {
        hearth: {
          key: crypto.randomUUID(),
          parent: history.state?.hearth?.key,
          parentHash: routeHash(routeRef.current),
        },
      };

      if (replace) history.replaceState(history.state, "", hash);
      else history.pushState(state, "", hash);
    }

    if (history.state?.hearth?.key) entries.current.set(history.state.hearth.key, next);
    routeRef.current = next;
    setRoute(next);
  };

  const baseView = {
    view: undefined,
    id: undefined,
    meal: undefined,
    recipe: undefined,
    date: undefined,
    scale: undefined,
  };

  const setWeek = (week: string) => updateRoute({ week });
  const setSearch = (search: string) => updateRoute({ search }, true);
  const setCollectionFilter = (collection: string) => updateRoute({ collection });

  const setRecipeSort = (sort: string) =>
    updateRoute({ sort: recipeSorts.find((candidate) => candidate === sort) ?? "az" });

  const setModal = (next: Modal | null) => {
    setConflictEntry(undefined);

    // Feedback is transient, not a shareable view. Do not rewrite its originating URL.
    if (next?.kind === "feedback" || (!next && modal?.kind === "feedback")) {
      setModalState(next);

      return;
    }

    if (!next) {
      // Only go Back to a known Hearth parent, including the safe page behind a direct link.
      if (routeRef.current.view && entries.current.has(history.state?.hearth?.parent)) history.back();
      else updateRoute(baseView, true);
      setModalState(null);

      return;
    }

    const parent = entries.current.get(history.state?.hearth?.parent);

    if (parent?.view === next.kind && (next.kind === "meal" || next.kind === "collections")) {
      history.back();
      setModalState(next);

      return;
    }

    const patch: Partial<Route> = { ...baseView, view: next.kind };

    switch (next.kind) {
      case "recipe":
        patch.id = next.recipe.id;

        if (next.meal && data.meals.some((meal) => meal.id === next.meal?.id)) patch.meal = next.meal.id;

        if (next.returnToMeal && next.meal && history.state?.hearth?.key)
          mealDrafts.current.set(history.state.hearth.key, next.meal);
        break;
      case "editor":
        if (!next.isNew) patch.id = next.recipe.id;

        if (next.meal) patch.meal = next.meal.id;
        break;
      case "meal":
        if (data.meals.some((meal) => meal.id === next.meal.id)) patch.id = next.meal.id;
        else {
          patch.date = next.meal.date;

          if (next.meal.recipeId) patch.recipe = next.meal.recipeId;
        }

        break;
      case "grocery":
        if (data.groceries.some((item) => item.id === next.item.id)) patch.id = next.item.id;
        break;
      case "collection":
        if (data.collections.some((collection) => collection.id === next.collection.id))
          patch.id = next.collection.id;
        break;
    }

    updateRoute(patch);
    setModalState(next);
  };

  const resolveModal = useCallback(
    (next: Route, household = data): Modal | null => {
      const missing = () => {
        setError("This item is no longer available. It may have been deleted from your household.");

        return null;
      };

      const recipe = household.recipes.find((recipe) => recipe.id === next.id);

      switch (next.view) {
        case "recipe": {
          const draft = mealDrafts.current.get(history.state?.hearth?.parent);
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
              category:
                household.collections.find((collection) => collection.id === next.collection)?.name ?? "",
              photo: "",
              source: "",
              ingredients: [{ name: "", quantity: 1, unit: "each" }],
              instructions: [""],
            },
          };
        }

        case "meal": {
          const draft = mealDrafts.current.get(history.state?.hearth?.key);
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
    },
    [data],
  );

  // MIGRATION(effect-ui/shopping-queue): `refresh`, `saveShoppingEdit` and `mutate` hold the write contract
  // in docs/coding-standards.md ("Shared mutable state"): one write at a time in order, pending edits
  // replayed over the last confirmed state, a read dropped when a newer read or write started after it, and a
  // 409 or 404 that keeps the draft for explicit recovery. Issue each write as a Command with `mode: "queue"`
  // whose result message carries the sequence, epoch and revision it started with, and let `update` discard
  // stale results. Keep the household in the Model; moving it into a `Query` is a separate later change.
  // Cover `update` with `Story.explore` over every order of edits, acknowledgements, failures and refreshes;
  // `tools/state-smoke.ts` stays the two-device check.
  const refresh = useCallback(async (operationId = crypto.randomUUID()) => {
    const started = performance.now();
    const revision = shoppingRevision.current;
    const sequence = ++refreshSequence.current;
    const epoch = mutationEpoch.current;
    const response = await api("household", "GET", undefined, operationId);
    const body = await response.text();
    const downloaded = performance.now();
    let household: Household;

    try {
      household = Schema.decodeUnknownSync(HouseholdSchema)(JSON.parse(body));
    } catch (failure) {
      browserEvent("browser_household", {
        outcome: "error",
        reason: "decode_error",
        durationMs: performance.now() - started,
        ...browserResponse(response, operationId),
      });
      throw failure;
    }

    const decoded = performance.now();

    // Resume reads can overlap saves and other reads. Never apply a response from before a newer one.
    if (sequence !== refreshSequence.current || epoch !== mutationEpoch.current) return household;
    const initial = initialLoad.current;
    initialLoad.current = false;

    // A refresh started before a shopping edit must not replace newer acknowledged/optimistic state.
    if (revision === shoppingRevision.current) {
      confirmedShopping.current = {
        shoppingItems: household.shoppingItems,
        shoppingOrder: household.shoppingOrder,
      };
    }

    setData({ ...household, ...shoppingEdits.current.reduce(applyShoppingEdit, confirmedShopping.current) });
    setLoaded(true);
    requestAnimationFrame(() =>
      requestAnimationFrame(() =>
        browserEvent("browser_household", {
          outcome: "success",
          initial,
          durationMs: initial ? performance.now() : performance.now() - started,
          downloadMs: downloaded - started,
          decodeMs: decoded - downloaded,
          bytes: new TextEncoder().encode(body).byteLength,
          recipes: household.recipes.length,
          meals: household.meals.length,
          groceries: household.groceries.length,
          ...browserResponse(response, operationId),
        }),
      ),
    );

    return household;
  }, []);

  const saveShoppingEdit = (edit: ShoppingEdit) => {
    const started = performance.now();
    const operationId = crypto.randomUUID();
    const queueDepth = shoppingEdits.current.length + 1;
    shoppingEdits.current.push(edit);
    shoppingRevision.current++;
    mutationEpoch.current++;
    setShoppingPending(shoppingEdits.current.length);
    setError("");
    setData((current) => ({ ...current, ...applyShoppingEdit(current, edit) }));

    const saved = shoppingWrites.current.then(async () => {
      const dequeued = performance.now();
      let acknowledged = false;
      let written = dequeued;
      let refreshed = dequeued;
      let outcome: "success" | "error" | "saved_refresh_failed" = "success";

      try {
        const list = edit.kind === "order" ? "" : `shopping-lists/${encodeURIComponent(edit.listId)}/items`;

        if (edit.kind === "order") await api("shopping-order", "PUT", edit.order, operationId);
        else if (edit.kind === "item")
          await api(
            `${list}/${encodeURIComponent(edit.groceryId)}`,
            "PATCH",
            { checked: edit.checked, packages: edit.packages },
            operationId,
          );
        else if (edit.kind === "add") await api(list, "POST", { items: edit.items }, operationId);
        else await api(list, "DELETE", { groceryIds: edit.groceryIds }, operationId);
        written = performance.now();
        acknowledged = true;
        shoppingRevision.current++;
        mutationEpoch.current++;
        confirmedShopping.current = applyShoppingEdit(confirmedShopping.current, edit);

        if (edit.kind === "order") setToast("Store route saved");

        if (shoppingEdits.current.at(-1) === edit) await refresh(operationId);
        refreshed = performance.now();
      } catch (failure) {
        outcome = acknowledged ? "saved_refresh_failed" : "error";

        // A missing list or list item (400) also means this device is out of date.
        if (
          !acknowledged &&
          failure instanceof ApiError &&
          (failure.cause === 409 || (edit.kind !== "order" && failure.cause === 400))
        )
          await refresh(operationId).catch(() => {});

        if (!acknowledged) written = performance.now();
        refreshed = performance.now();

        const superseded = shoppingEdits.current
          .slice(shoppingEdits.current.indexOf(edit) + 1)
          .some(
            (pending) =>
              pending.kind === edit.kind &&
              (edit.kind === "order" ||
                (edit.kind === "item" &&
                  pending.kind === "item" &&
                  pending.listId === edit.listId &&
                  pending.groceryId === edit.groceryId)),
          );

        if (!superseded)
          setError((current) =>
            acknowledged
              ? current ||
                "Your shopping change was saved, but the household could not be refreshed. Reload to retry."
              : failure instanceof ApiError
                ? failure.message
                : "Your shopping change couldn’t be confirmed. Refresh to check the current list before changing it again.",
          );
      } finally {
        browserEvent("browser_shopping_save", {
          operation: edit.kind === "order" ? "shopping-order" : "shopping-lists",
          outcome,
          acknowledged,
          queueDepth,
          queueMs: dequeued - started,
          writeMs: written - dequeued,
          refreshMs: acknowledged ? refreshed - written : 0,
          durationMs: performance.now() - started,
          relatedOperationId: operationId,
        });
        shoppingEdits.current = shoppingEdits.current.filter((pending) => pending !== edit);
        shoppingRevision.current++;
        const shopping = shoppingEdits.current.reduce(applyShoppingEdit, confirmedShopping.current);
        setData((current) => ({ ...current, ...shopping }));
        setShoppingPending(shoppingEdits.current.length);
      }

      return acknowledged;
    });

    shoppingWrites.current = saved;

    return saved;
  };

  useEffect(() => {
    refresh().catch((failure) =>
      setError(
        failure instanceof ApiError
          ? failure.message
          : "Household data couldn’t be loaded. Refresh to try loading it again.",
      ),
    );
  }, [refresh]);
  // MIGRATION(effect-ui/state): Window and document listeners become Subscriptions keyed on the Model:
  // `HtmlSubscription.onVisibility`, `onConnectivity` and `onWindow` for resume refresh, `onMediaQuery` for
  // `mobileLayout`, and timers for the toast (3.5 s), undo (6 s) and List Builder search debounce (300 ms).
  // Keep the exact conditions: refresh only when visible, online, and no resume refresh is already running.
  useEffect(() => {
    let pending: Promise<void> | undefined;

    const resume = () => {
      if (document.visibilityState !== "visible" || !navigator.onLine || pending) return;
      pending = refresh()
        .then(() => {})
        .catch(() => {
          setError((current) => current || "Couldn’t refresh the household. Retry when you’re connected.");
        })
        .finally(() => {
          pending = undefined;
        });
    };

    window.addEventListener("focus", resume);
    window.addEventListener("pageshow", resume);
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", resume);

    return () => {
      window.removeEventListener("focus", resume);
      window.removeEventListener("pageshow", resume);
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [refresh]);
  useEffect(() => {
    const viewport = window.matchMedia(mobileViewport);
    const sync = () => setMobileLayout(viewport.matches);
    viewport.addEventListener("change", sync);

    return () => viewport.removeEventListener("change", sync);
  }, []);
  useEffect(() => {
    if (!shoppingPending) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);

    return () => window.removeEventListener("beforeunload", warn);
  }, [shoppingPending]);
  useEffect(() => {
    const sync = () => {
      if (!history.state?.hearth?.key) history.replaceState({ hearth: { key: crypto.randomUUID() } }, "");
      const signature = `${history.state?.hearth?.key ?? ""}:${location.hash}`;

      if (lastHistoryEvent.current === signature) return;
      lastHistoryEvent.current = signature;
      const next = readRoute();
      entries.current.set(history.state.hearth.key, next);
      routeRef.current = next;
      setRoute(next);
      setError("");
      setConflictEntry(undefined);

      if (loaded) setModalState(resolveModal(next));
    };

    if (loaded && !routeLoaded.current) {
      routeLoaded.current = true;
      const next = routeRef.current;
      const previous = history.state?.hearth;

      if (next.view && !previous?.parent) {
        // A fresh texted link gets an in-app Back destination, not an accidental exit.
        const base = {
          ...next,
          view: undefined,
          id: undefined,
          meal: undefined,
          recipe: undefined,
          date: undefined,
          scale: undefined,
        };

        const key = crypto.randomUUID();
        history.replaceState({ hearth: { key } }, "", routeHash(base));
        entries.current.set(key, base);
        history.pushState(
          { hearth: { key: crypto.randomUUID(), parent: key, parentHash: routeHash(base) } },
          "",
          routeHash(next),
        );
      } else {
        // Reuse the entry on reload; only safe URL state is restored, never a draft.
        history.replaceState({ hearth: previous ?? { key: crypto.randomUUID() } }, "", routeHash(next));

        if (previous?.parent && previous.parentHash)
          entries.current.set(previous.parent, readRoute(previous.parentHash));
      }

      entries.current.set(history.state.hearth.key, routeRef.current);
      setModalState(resolveModal(routeRef.current));
    }

    window.addEventListener("popstate", sync);
    window.addEventListener("hashchange", sync);

    return () => {
      window.removeEventListener("popstate", sync);
      window.removeEventListener("hashchange", sync);
    };
  }, [loaded, resolveModal]);
  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      const menu = pageOptions.current?.closest("details");

      if (menu && event.target instanceof Node && !menu.contains(event.target)) menu.removeAttribute("open");
    };

    document.addEventListener("pointerdown", dismiss);

    return () => document.removeEventListener("pointerdown", dismiss);
  }, []);
  // MIGRATION(effect-ui/dom-timing): The layout effects from here through the `IntersectionObserver` effect
  // measure and scroll before the browser paints: top of page on a page change, the chosen week, the anchor
  // that holds position when an earlier week loads, jump-to-date, and growing the plan window near either
  // end. Each becomes one named `Mount.make` or `Mount.makeStream` on the plan root with the same body.
  // Unverified: that a mount runs before paint. If it runs after, loading an earlier week will visibly jump;
  // check the plan-scrolling golden recording first.
  useLayoutEffect(() => {
    window.scrollTo({ top: 0 });
  }, [page]);
  useLayoutEffect(() => {
    if (page === "plan" && loaded)
      document.getElementById(`plan-${week}`)?.closest(".plan-week")?.scrollIntoView({ block: "start" });
  }, [week, page, loaded]);
  useLayoutEffect(() => {
    const anchor = planAnchor.current;

    if (!anchor) return;
    planAnchor.current = null;

    // Measure the retained week, not total page height: later weeks can grow in the same render.
    if (page === "plan" && anchor.week === week && anchor.element.isConnected)
      window.scrollBy(0, anchor.element.getBoundingClientRect().top - anchor.top);
  }, [planWindow.before, week, page]);
  useLayoutEffect(() => {
    if (!jumpDate || page !== "plan") return;
    const day = document.getElementById(`plan-${jumpDate}`);

    if (!day) return;
    day.focus({ preventScroll: true });
    // iPad and iPhone have no plan toolbar; their sticky page header is the top edge instead.
    const edge = planToolbar.current ?? document.querySelector(".topbar");
    const target = (edge?.getBoundingClientRect().bottom ?? 0) + 16;
    window.scrollBy(0, day.getBoundingClientRect().top - target);

    // A jump renders only the chosen week, so a late-week day cannot reach the top until later weeks render.
    if (day.getBoundingClientRect().top - target > 1)
      return setPlanWindow((current) => ({ ...current, count: current.count + 1 }));
    setJumpDate(null);
  }, [week, jumpDate, page, planWindow.count]);
  useEffect(() => {
    const start = planStart.current;
    const end = planEnd.current;

    if (page !== "plan" || !loaded || !start || !end) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();

        if (entries.some((entry) => entry.target === start && entry.isIntersecting)) loadEarlierPlanWeek();

        if (entries.some((entry) => entry.target === end && entry.isIntersecting))
          setPlanWindow((current) => ({ ...current, count: current.count + 1 }));
      },
      { rootMargin: "400px 0px" },
    );

    observer.observe(start);
    observer.observe(end);

    return () => observer.disconnect();
  }, [page, loaded, week, planWindow.before, planWindow.count, loadEarlierPlanWeek]);
  useEffect(() => {
    pageOptions.current?.closest("details")?.removeAttribute("open");
    const started = performance.now();

    const frame = requestAnimationFrame(() =>
      requestAnimationFrame(() =>
        browserEvent("browser_navigation", { durationMs: performance.now() - started }),
      ),
    );

    return () => cancelAnimationFrame(frame);
  }, [page]);
  useEffect(() => {
    if (!toast) return;
    setUndo(null);
    const timer = setTimeout(() => setToast(""), 3500);

    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    if (!undo) return;
    // Long enough to notice a mistaken tap while shopping, short enough not to cover the list.
    const timer = setTimeout(() => setUndo(null), 6000);

    return () => clearTimeout(timer);
  }, [undo]);

  useEffect(() => {
    if (!listBuilder || page !== "shopping") {
      setDebouncedBuilderSearch("");

      return;
    }

    const timeout = window.setTimeout(
      () => setDebouncedBuilderSearch(builderSearch.trim().toLowerCase()),
      300,
    );

    return () => window.clearTimeout(timeout);
  }, [builderSearch, listBuilder, page]);

  const navigate = (next: Page) => {
    const patch: Partial<Route> = { ...baseView, page: next };

    if (next !== page) {
      patch.search = "";
      patch.collection = "all";
    }

    updateRoute(patch);
    setModalState(null);
    setError("");
  };

  const finishEditing = (entryKey: string | undefined) => {
    // A background save must not navigate away from where Back/Forward has taken the user.
    if (history.state?.hearth?.key !== entryKey) return;
    // A committed save/delete must not leave a stale editor as the current history entry.
    updateRoute(baseView, true);
    setModalState(null);
    setConflictEntry(undefined);
    mealDrafts.current.clear();
  };

  const recoverDraft =
    conflictEntry && conflictEntry === history.state?.hearth?.key
      ? async () => {
          const entry = history.state?.hearth?.key;
          setBusy(true);

          try {
            const latest = await refresh();

            if (entry !== history.state?.hearth?.key) return;
            mealDrafts.current.clear();
            setError("");
            setModalState(resolveModal(routeRef.current, latest));
            setEditorGeneration((generation) => generation + 1);
            setConflictEntry(undefined);
          } catch {
            setError("Couldn’t load the latest version. Your draft is still here. Try again when connected.");
          } finally {
            setBusy(false);
          }
        }
      : undefined;

  const mutate = async (
    path: string,
    method: Parameters<typeof api>[1],
    body: Parameters<typeof api>[2],
    message = "",
    close = false,
  ) => {
    const started = performance.now();
    const operationId = crypto.randomUUID();
    const editingEntry = history.state?.hearth?.key;
    let acknowledged = false;
    let outcome: "success" | "error" | "saved_refresh_failed" = "success";
    setBusy(true);
    setError("");
    mutationEpoch.current++;

    try {
      await api(path, method, body, operationId);
      acknowledged = true;
      mutationEpoch.current++;
      setConflictEntry(undefined);
      await refresh(operationId);

      if (close) finishEditing(editingEntry);

      if (message) setToast(message);

      return true;
    } catch (failure) {
      outcome = acknowledged ? "saved_refresh_failed" : "error";

      // A refresh failure cannot undo an acknowledged write, even when no editor closes.
      if (acknowledged) {
        if (close) finishEditing(editingEntry);

        if (message) setToast(message);
        setError(
          close
            ? "Your change was saved, but the household could not be refreshed. Retry to refresh the list."
            : "Your change was saved, but the latest household data is unavailable. Refresh the list before making further changes.",
        );

        return close;
      }

      if (failure instanceof ApiError && (failure.cause === 409 || failure.cause === 404)) {
        await refresh(operationId).catch(() => {});

        if (editingEntry === history.state?.hearth?.key) {
          setConflictEntry(editingEntry);
          setConflictPath(path);
        }
      }

      setError(
        failure instanceof ApiError
          ? failure.message
          : "Your change couldn’t be confirmed. Refresh to check the current household before making it again.",
      );

      return false;
    } finally {
      browserEvent("browser_mutation", {
        operation: browserOperation(path),
        outcome,
        acknowledged,
        durationMs: performance.now() - started,
        relatedOperationId: operationId,
      });
      setBusy(false);
    }
  };

  const matchGroceries = async () => {
    const started = performance.now();
    const operationId = crypto.randomUUID();
    let acknowledged = false;
    let outcome: "success" | "error" | "saved_refresh_failed" = "error";
    setBusy(true);
    setError("");
    mutationEpoch.current++;

    try {
      const response = await api("groceries/match", "POST", undefined, operationId);
      acknowledged = true;
      mutationEpoch.current++;

      const result = Schema.decodeUnknownSync(Schema.Struct({ report: MatchReportSchema }))(
        await response.json(),
      );

      await refresh(operationId).catch((failure) => {
        outcome = "saved_refresh_failed";
        throw failure;
      });
      outcome = "success";

      return result.report;
    } finally {
      browserEvent("browser_mutation", {
        operation: "groceries.match",
        outcome,
        acknowledged,
        durationMs: performance.now() - started,
        relatedOperationId: operationId,
      });
      setBusy(false);
    }
  };

  const addMeal = (date = nextDinnerDate(data.meals, week), recipeId = data.recipes[0]?.id ?? null) =>
    setModal({
      kind: "meal",
      meal: { id: crypto.randomUUID(), recipeId, date, slot: "Dinner", scale: 1, note: "" },
    });

  const newRecipe = () => setModal(resolveModal({ ...routeRef.current, ...baseView, view: "editor" }));

  const selectedCollection = data.collections.find((collection) => collection.id === collectionFilter);

  const matchingRecipes = useMemo(() => {
    if (page !== "recipes") return [];
    const addedOrder = new Map(data.recipesAdded.map((id, index) => [id, index]));
    const titles = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

    return data.recipes
      .filter(
        (recipe) =>
          matchesRecipeSearch(recipe, search) &&
          (collectionFilter === "uncollected"
            ? !recipe.category
            : !selectedCollection || recipe.category === selectedCollection.name),
      )
      .sort((a, b) => {
        const byTitle = titles.compare(a.title, b.title);

        if (recipeSort === "az") return byTitle;

        if (recipeSort === "za") return -byTitle;

        const added = (addedOrder.get(a.id) ?? addedOrder.size) - (addedOrder.get(b.id) ?? addedOrder.size);

        return (recipeSort === "newest" ? -added : added) || byTitle;
      });
  }, [page, data.recipes, data.recipesAdded, search, collectionFilter, selectedCollection, recipeSort]);

  // A deleted or unknown list in the URL falls back to the list for today rather than an empty page.
  const currentList =
    data.shoppingLists.find((list) => list.id === route.list) ?? defaultShoppingList(data.shoppingLists);

  const listEntries = useMemo(
    () => data.shoppingItems.filter((entry) => entry.listId === currentList?.id),
    [data.shoppingItems, currentList?.id],
  );

  const catalog = useMemo(
    () => shoppingList(data.groceries, data.shoppingOrder, listEntries),
    [data.groceries, data.shoppingOrder, listEntries],
  );

  const listed = catalog.filter((item) => item.entry);
  const isChecked = (item: ShoppingItem) => item.entry?.checked === 1;

  const visibleItems = listBuilder
    ? catalog.filter((item) => item.name.toLowerCase().includes(debouncedBuilderSearch))
    : listed;

  const totalItems = listed.length;
  const totalCompleted = listed.filter(isChecked).length;

  const showUndo = (message: string, run: () => void) => {
    setUndo({ message, run });
    setToast("");
  };

  const setItemChecked = (item: ShoppingItem, checked: 0 | 1) => {
    if (!currentList) return;
    const listId = currentList.id;
    void saveShoppingEdit({ kind: "item", listId, groceryId: item.grocery.id, checked });

    if (checked)
      showUndo(
        `Picked up ${item.name}`,
        () => void saveShoppingEdit({ kind: "item", listId, groceryId: item.grocery.id, checked: 0 }),
      );
  };

  const addToList = (item: GroceryItem, listId = currentList?.id) => {
    if (!listId) return;
    void saveShoppingEdit({ kind: "add", listId, items: [{ groceryId: item.id }] });
  };

  const removeFromList = (item: ShoppingItem) => {
    const entry = item.entry;

    if (!currentList || !entry) return;
    const listId = currentList.id;
    void saveShoppingEdit({ kind: "remove", listId, groceryIds: [entry.groceryId] });
    // Undo restores the same row, including its count, sources and picked-up state.
    showUndo(
      `Removed ${item.name}`,
      () =>
        void saveShoppingEdit({
          kind: "add",
          listId,
          items: [
            {
              groceryId: entry.groceryId,
              packages: entry.packages,
              checked: entry.checked,
              sources: entry.sources,
              replace: true,
            },
          ],
        }),
    );
  };

  const saveList = async (list: typeof ShoppingListSchema.Encoded) => {
    const created = !list.revision;

    if (
      !(await mutate(
        "shopping-lists",
        "PUT",
        list,
        created ? `Created ${listName(list)} list` : "List saved",
      ))
    )
      return false;

    if (created) openList(list);

    return true;
  };

  const resetExtra = () => {
    setExtra("");
    extraInput.current?.focus();
  };

  // Saves a new grocery from the editor and puts it on this list in one write, then closes the editor.
  const createExtraGrocery = async (grocery: GroceryDraft) => {
    if (!currentList) return false;
    setBusy(true);
    await shoppingWrites.current;

    const saved = await mutate(
      "shopping-items",
      "PUT",
      { ...grocery, listId: currentList.id },
      `Added ${grocery.name}`,
      true,
    );

    if (saved) resetExtra();

    return saved;
  };

  const addExistingGrocery = (item: GroceryItem) => {
    const entry = listEntries.find((candidate) => candidate.groceryId === item.id);

    if (currentList && entry?.checked)
      void saveShoppingEdit({ kind: "item", listId: currentList.id, groceryId: item.id, checked: 0 });
    else if (!entry) addToList(item);

    setToast(
      entry && !entry.checked
        ? `${item.name} is already on this list`
        : entry
          ? `${item.name} is back on this list`
          : `Added ${item.name}`,
    );
    resetExtra();
  };

  const viewedMeal =
    modal?.kind === "recipe" && modal.meal
      ? modal.returnToMeal
        ? modal.meal
        : (data.meals.find((meal) => meal.id === modal.meal?.id) ?? modal.meal)
      : undefined;

  const viewedRecipe =
    modal?.kind === "recipe"
      ? modal.returnToMeal
        ? modal.recipe
        : viewedMeal
          ? (data.meals.find((meal) => meal.id === viewedMeal.id)?.recipe ?? modal.recipe)
          : (data.recipes.find((recipe) => recipe.id === modal.recipe.id) ?? modal.recipe)
      : undefined;

  // MIGRATION(effect-ui/routing): `BrowserRouter` intercepts clicks on hrefs its routes parse, with the same
  // modifier and `target` exceptions, so this handler goes away once links print `#/plan`. Keep its side
  // effects: a page link also clears search and collection, closes the dialog, and clears the error
  // (`navigate`).
  /** Follows in-app page links through hash navigation; modified clicks and new-tab links stay native. */
  const followAppLink = (event: MouseEvent<HTMLElement>) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    const link = event.target instanceof Element ? event.target.closest("a") : null;

    if (link?.target === "_blank") return;
    const href = link?.getAttribute("href");

    if (href && ["#plan", "#recipes", "#shopping", "#groceries", "#messages"].includes(href)) {
      event.preventDefault();
      navigate(readRoute(href).page);
    }
  };

  const fileTicket = () => {
    const url = feedbackURL(location.href);
    // Derive structured fields from the redacted URL too: a search could contain a token.
    const capturedRoute = readRoute(new URL(url).hash);
    setModal({
      kind: "feedback",
      context: {
        app: { name: "Hearth", build: import.meta.env.HEARTH_BUILD_VERSION },
        page: {
          name: page,
          url,
          detail: (page === "plan"
            ? `Meal plan · week of ${readableDate(week)}`
            : page === "recipes"
              ? `Recipes${selectedCollection ? ` · ${selectedCollection.name}` : ""}`
              : page === "shopping"
                ? `Shopping list${currentList ? ` ${currentList.date}` : ""} · ${listBuilder ? "Build list" : shoppingMode ? "Shopping mode" : "My list"}`
                : page === "messages"
                  ? "Marcus"
                  : "Groceries"
          ).slice(0, 300),
          view: {
            week: capturedRoute.week,
            mode: capturedRoute.mode,
            // Feedback schema v2 still carries the retired Hide checked toggle and recipe checklist.
            hideChecked: false,
            collection: capturedRoute.collection.slice(0, 200),
            search: capturedRoute.search.slice(0, 300),
            selected: [],
            checklist: false,
          },
        },
        browser: {
          userAgent: navigator.userAgent.slice(0, 1000),
          language: navigator.language.slice(0, 50),
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone.slice(0, 100),
          display:
            matchMedia("(display-mode: standalone)").matches ||
            ("standalone" in navigator && navigator.standalone === true)
              ? "standalone"
              : "browser",
          viewport: { width: innerWidth, height: innerHeight, pixelRatio: devicePixelRatio },
          touchPoints: navigator.maxTouchPoints,
          pointer: matchMedia("(pointer: coarse)").matches
            ? "coarse"
            : matchMedia("(pointer: fine)").matches
              ? "fine"
              : "none",
          online: navigator.onLine,
        },
      },
    });
  };

  const addFromMeals = async (list: ShoppingList, additions: readonly ShoppingAddition[]) => {
    setBusy(true);

    const saved = await saveShoppingEdit({ kind: "add", listId: list.id, items: additions });

    setBusy(false);

    if (!saved) return;

    const count = additions.filter(
      (item) =>
        item.replace ||
        !data.shoppingItems.some((entry) => entry.listId === list.id && entry.groceryId === item.groceryId),
    ).length;

    setModal(null);
    setToast(`${count} ${count === 1 ? "item" : "items"} added to ${listName(list)}`);
  };

  const deleteList = (list: ShoppingList) =>
    mutate(
      `shopping-lists/${encodeURIComponent(list.id)}`,
      "DELETE",
      { expectedRevision: list.revision ?? null },
      `Deleted ${listName(list)} list`,
    );

  const carryOver = async (from: ShoppingList, groceryIds: readonly GroceryId[]) => {
    if (!currentList) return;
    const target = currentList;

    // Only groceries not yet on the open list carry over; rows already there keep their state.
    const sources = data.shoppingItems.filter(
      (entry) =>
        entry.listId === from.id &&
        groceryIds.includes(entry.groceryId) &&
        !data.shoppingItems.some(
          (other) => other.listId === target.id && other.groceryId === entry.groceryId,
        ),
    );

    if (!sources.length) return;

    const saved = await saveShoppingEdit({
      kind: "add",
      listId: target.id,
      items: sources.map((entry) => ({
        groceryId: entry.groceryId,
        packages: entry.packages,
        sources: entry.sources,
      })),
    });

    if (saved)
      setToast(
        `Added ${sources.length} ${sources.length === 1 ? "item" : "items"} from ${listName(from)} to ${listName(target)}`,
      );
  };

  const createList = (date: string) => saveList({ id: crypto.randomUUID(), date, label: "" });

  const saveGrocery = (item: GroceryDraft, close: boolean) =>
    mutate("groceries", "PUT", item, "Grocery item saved", close);

  const deleteGrocery = (item: GroceryDraft) =>
    mutate(
      `groceries/${encodeURIComponent(item.id)}`,
      "DELETE",
      { expectedRevision: item.revision ?? null },
      "Grocery item deleted",
      true,
    );

  /** Closes any dialog and shows the list, replacing the current history entry. */
  function openList(list: Pick<ShoppingList, "id">) {
    setModalState(null);
    updateRoute({ ...baseView, list: list.id, mode: "list" }, true);
  }

  const runUndo = () => {
    undo?.run();
    setUndo(null);
  };

  const loadLaterPlanWeek = () => setPlanWindow((current) => ({ ...current, count: current.count + 1 }));

  /** Shows the week containing `date` and scrolls that day into view. */
  const jumpToDate = (date: CalendarDate) => {
    setWeek(weekStart(date));
    setSelectedPlanDate(date);
    setJumpDate(date);
  };

  /** Edits the typed household item, which is also the live grocery search. */
  const editExtra = (value: string) => setExtra(value);

  const recoverGrocery = async (id: string) => {
    const latest = await refresh();
    const item = latest.groceries.find((item) => item.id === id);
    setConflictEntry(undefined);
    setError(item ? "" : "That grocery item no longer exists.");

    return item;
  };

  const saveCollection = async (collection: Collection) => {
    if (await mutate("collections", "PUT", collection, "Collection saved")) setModal({ kind: "collections" });
  };

  const deleteCollection = async (collection: Collection) => {
    if (
      await mutate(
        `collections/${encodeURIComponent(collection.id)}`,
        "DELETE",
        { expectedRevision: collection.revision ?? null },
        "Collection deleted; recipes kept",
      )
    )
      setModal({ kind: "collections" });
  };

  const saveMeal = (meal: MealDraft) => mutate("meals", "PUT", meal, "Meal plan updated", true);

  /** Deletes a planned meal; `close` also closes the dialog it was deleted from. */
  const deleteMeal = (meal: MealDraft, close: boolean) =>
    mutate(
      `meals/${encodeURIComponent(meal.id)}`,
      "DELETE",
      { expectedRevision: meal.revision ?? null },
      "Meal removed",
      close,
    );

  const deleteEditedMeal = (meal: MealDraft | undefined) =>
    mutate(
      `meals/${encodeURIComponent(meal?.id ?? "")}`,
      "DELETE",
      { expectedRevision: meal?.revision ?? null },
      "Meal removed",
      true,
    );

  const saveMealNote = (meal: MealDraft, note: string, expectedNote: string) =>
    mutate(`meals/${encodeURIComponent(meal.id)}`, "PATCH", { note, expectedNote }, "Meal note saved");

  /** Links one ingredient to a grocery item in the meal's snapshot when viewing a meal, else in the saved recipe. */
  const linkGrocery = (recipe: Recipe, meal: MealDraft | undefined, index: number, id: GroceryId) => {
    const ingredients = recipe.ingredients.map((item, position) =>
      position === index ? { ...item, groceryItemId: id, grocerySuggestions: undefined } : item,
    );

    if (meal)
      return mutate("meals", "PUT", { ...meal, recipe: { ...recipe, ingredients } }, "Grocery item linked");

    return mutate("recipes", "PUT", { ...recipe, ingredients }, "Grocery item linked");
  };

  /** Saves the editor: into the meal's own snapshot when editing a meal, else into the saved recipe. */
  const saveRecipe = (recipe: RecipeDraft, meal: MealDraft | undefined, isNew: boolean | undefined) =>
    meal
      ? mutate("meals", "PUT", { ...meal, recipe }, "Meal saved", true)
      : mutate(
          "recipes",
          "PUT",
          recipe,
          isNew
            ? "Recipe saved. Automatic grocery matches appear after refresh."
            : "Recipe saved to your collection",
          true,
        );

  const deleteRecipe = (recipe: RecipeDraft) =>
    mutate(
      `recipes/${encodeURIComponent(recipe.id)}`,
      "DELETE",
      { expectedRevision: recipe.revision ?? null },
      "Recipe deleted",
      true,
    );

  const retryLoad = () => {
    setError("");
    refresh().catch((failure) =>
      setError(
        failure instanceof ApiError
          ? failure.message
          : "Household data couldn’t be loaded. Refresh to try loading it again.",
      ),
    );
  };

  const loadSampleWeek = () =>
    mutate(`demo?today=${dateKey(new Date())}`, "POST", undefined, "Your sample week is ready");

  /** A day's planned meals in breakfast, lunch, dinner order. */
  const mealsOn = (day: CalendarDate) =>
    data.meals
      .filter((meal) => meal.date === day)
      .sort(
        (a, b) =>
          ["Breakfast", "Lunch", "Dinner"].indexOf(a.slot) - ["Breakfast", "Lunch", "Dinner"].indexOf(b.slot),
      );

  /** Flips an item's check from its latest queued state, so repeated taps before a save settle correctly. */
  const toggleChecked = (item: ShoppingItem) => {
    if (!currentList) return;

    const pending = shoppingEdits.current.findLast(
      (edit) =>
        edit.kind === "item" &&
        edit.listId === currentList.id &&
        edit.groceryId === item.grocery.id &&
        edit.checked !== undefined,
    );

    const checked =
      pending?.kind === "item" && pending.checked !== undefined ? pending.checked : isChecked(item) ? 1 : 0;

    setItemChecked(item, checked ? 0 : 1);
  };

  const savePackages = (list: ShoppingList, item: ShoppingItem, packages: number) =>
    saveShoppingEdit({ kind: "item", listId: list.id, groceryId: item.grocery.id, packages });

  const saveOrder = (order: ShoppingOrder) => saveShoppingEdit({ kind: "order", order });

  const renameAisle = async (from: string, to: string) => {
    setBusy(true);
    await shoppingWrites.current;

    return mutate("shopping-aisles", "PUT", { from, to }, "Aisle renamed");
  };

  /** Existing groceries close to a typed household item; `exact` matches its name or an alias. */
  const findExtraMatches = (text: string) => {
    const name = text.trim();

    const normalize = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();

    const key = normalize(name);

    // Exact name/alias matches lead; lexical search ignores digits and preparation words.
    const exact = data.groceries.filter((item) =>
      [item.name, ...item.aliases].some((alias) => normalize(alias) === key),
    );

    const matches = [
      ...new Set([...exact, ...new GrocerySearch(data.groceries).candidates(name, name)]),
    ].slice(0, 4);

    return { exact: exact[0], matches };
  };

  return {
    addExistingGrocery,
    addFromMeals,
    addMeal,
    addToList,
    aisles,
    arranging,
    builderSearch,
    busy,
    carryOver,
    catalog,
    collectionFilter,
    conflictPath,
    createExtraGrocery,
    createList,
    currentList,
    data,
    deleteCollection,
    deleteEditedMeal,
    deleteGrocery,
    deleteList,
    deleteMeal,
    deleteRecipe,
    editExtra,
    editorGeneration,
    error,
    extra,
    extraInput,
    findExtraMatches,
    fileTicket,
    followAppLink,
    isChecked,
    jumpToDate,
    linkGrocery,
    listBuilder,
    listEntries,
    loadEarlierPlanWeek,
    loadLaterPlanWeek,
    loadSampleWeek,
    loaded,
    matchGroceries,
    matchingRecipes,
    mealsOn,
    mobileLayout,
    modal,
    navigate,
    newRecipe,
    openList,
    page,
    pageOptions,
    planEnd,
    planStart,
    planToolbar,
    planWindow,
    recipeSort,
    recoverDraft,
    recoverGrocery,
    removeFromList,
    renameAisle,
    retryLoad,
    route,
    runUndo,
    saveCollection,
    saveGrocery,
    saveList,
    saveMeal,
    saveMealNote,
    saveOrder,
    savePackages,
    saveRecipe,
    search,
    selectedCollection,
    selectedPlanDate,
    setCollectionFilter,
    setError,
    setModal,
    setRecipeSort,
    setSearch,
    setTimerDialogHost,
    setTimerHeaderHost,
    setWeek,
    shoppingMode,
    shoppingPending,
    timerDialogHost,
    timerHeaderHost,
    toast,
    toggleChecked,
    totalCompleted,
    totalItems,
    undo,
    updateRoute,
    viewedMeal,
    viewedRecipe,
    visibleItems,
    week,
  };
}

/** Household state and actions shared by the desktop and touch views. */
export type Hearth = ReturnType<typeof useHearth>;

// MIGRATION(effect-ui/cutover): The Effect UI root replaces this component and `useHearth` together. Do not
// embed single Effect UI components inside this React tree: every view reads `useHearth`, so that would need
// a throwaway state bridge.
/** Renders the shared household state with the UI family `src/device.ts` chose for this page load. */
export function App() {
  const hearth = useHearth();

  return device === "desktop" ? <DesktopApp hearth={hearth} /> : <TouchApp hearth={hearth} />;
}
