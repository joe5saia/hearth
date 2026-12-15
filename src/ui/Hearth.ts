import { Effect, Schema, Stream } from "effect";
import { Command, Component, Router, Subscription } from "effect/ui";
import { HtmlSubscription } from "effect/ui/html";
import { measureCommit } from "../browser-observability";
import { nextDinnerDate, weekStart } from "../domain";
import { readRoute, routeHash } from "../navigation";
import { Load, Message } from "./Household";
import { openList, received, refresh, save, written } from "./Saves";
import { type Action, currentList, LocationState, State } from "./State";
import { Capture } from "./feedback";
import { base, close, go, open, restore } from "./history";
import { type Commands, Model, type Next } from "./model";
import { resolveModal } from "./resolve";

/** Wraps the page event for delivery to the provider, keeping internal responses private. */
export const dispatch = (action: Action) => Message.Dispatched({ action });

/** Shared breakpoint for tablet and landscape phone dialogs. */
export const mobileViewport = "(max-width: 850px), (pointer: coarse) and (max-height: 500px)";

function act(m: Next, commands: Commands, a: Action) {
  const { route, data, jump } = m;

  switch (a._tag) {
    case "Retried":
      m.error = "";

      return refresh(m, commands);
    case "Navigated":
      m.modal = null;
      m.error = m.conflictPath = "";

      return go(m, commands, {
        ...base,
        page: a.page,
        search: a.page === route.page ? route.search : "",
        collection: a.page === route.page ? route.collection : "all",
      });
    case "ChangedRoute":
      return go(m, commands, a.patch, a.replace);
    case "Opened":
      return open(m, commands, a.modal);
    case "Closed":
      return close(m, commands);
    case "Jumped":
      m.jump = { date: a.date, sequence: (jump?.sequence ?? 0) + 1 };

      return go(m, commands, { week: weekStart(a.date) });
    case "StartedMeal":
      return open(m, commands, {
        kind: "meal",
        meal: {
          id: crypto.randomUUID(),
          recipeId: a.recipeId === undefined ? (data.recipes[0]?.id ?? null) : a.recipeId,
          date: a.date ?? nextDinnerDate(data.meals, route.week),
          slot: "Dinner",
          scale: 1,
          note: "",
        },
      });
    case "StartedRecipe":
      return open(
        m,
        commands,
        resolveModal({ ...route, ...base, view: "editor" }, data, m.drafts, m.index) ?? null,
      );
    case "RequestedFeedback":
      commands.push(
        Capture.make({
          route,
          collection: data.collections.find((c) => c.id === route.collection)?.name,
          date: currentList(m)?.date,
        }).pipe(Command.map(dispatch)),
      );

      return;
    case "EditedExtra":
      m.extra = a.value;

      return;
    case "OpenedList":
      return openList(m, commands, a.id);
    case "RecoveredGrocery":
    case "Recovered":
      m.busy = true;

      return refresh(m, commands, {
        recovery: { entry: m.entry, id: a._tag === "RecoveredGrocery" ? a.id : undefined },
      });
    default:
      return save(m, commands, a);
  }
}

const historyChanges = Subscription.make(
  "history",
  Stream.unwrap(
    Effect.gen(function* () {
      const router = yield* Router.Router;

      return router.changes.pipe(
        Stream.map(({ action, index, url }) => Message.Visited({ action, index, route: readRoute(url) })),
      );
    }),
  ),
);

const guard = Subscription.make(
  "unload",
  Stream.callback<never>(
    Effect.fnUntraced(function* () {
      const warn = (event: BeforeUnloadEvent) => event.preventDefault();
      window.addEventListener("beforeunload", warn);
      yield* Effect.addFinalizer(() => Effect.sync(() => window.removeEventListener("beforeunload", warn)));
    }),
  ),
);

const Measure = Command.make(
  "MeasureCommit",
  {
    args: {
      route: LocationState,
      phase: Schema.Literals(["loading", "initial", "refresh", "shopping-edit", "navigation"]),
    },
  },
  ({ route, phase }) => Effect.sync(() => measureCommit(route, phase)),
);

/** A single headless provider keeps the same household and route across both presentation families. */
export const Hearth = Component.define({
  name: "Hearth",
  props: Schema.Struct({ device: State.fields.device, mobileLayout: Schema.Boolean, route: LocationState }),
  model: Model,
  message: Message,
  restore: false,
  shares: { value: ({ model }): State => model, receives: ["Dispatched"] },
}).make({
  init: ($) =>
    $.set({
      ...$.props,
      index: 0,
      entry: 0,
      entries: {},
      drafts: {},
      sequence: 1,
      epoch: 0,
      revision: 0,
      resuming: false,
      pending: [],
      confirmed: { shoppingItems: [], shoppingOrder: { aisles: [], items: [] } },
      data: {
        recipes: [],
        recipesAdded: [],
        meals: [],
        collections: [],
        groceries: [],
        shoppingLists: [],
        shoppingItems: [],
        shoppingOrder: { aisles: [], items: [] },
      },
      loaded: false,
      busy: false,
      modal: null,
      editorGeneration: 0,
      conflictPath: "",
      error: "",
      toast: "",
      undo: null,
      extra: "",
      shoppingPending: 0,
      debouncedBuilderSearch: "",
      jump: null,
      result: null,
    }).run(
      Measure.make({ route: $.props.route, phase: "loading" }).pipe(Command.asNoop),
      Load.make({ sequence: 1, epoch: 0, revision: 0, initial: true }),
    ),
  update: ($, message) => {
    const m: Next = { ...$.model };
    const commands: Commands = [];

    switch (message._tag) {
      case "Dispatched":
        act(m, commands, message.action);
        break;
      case "Read":
        received(m, commands, message);
        break;
      case "Written":
        written(m, commands, message.receipt);
        break;
      case "Visited": {
        const { route, index, action } = message;

        if (action === "initial") m.index = index;

        // The router also reports a hash pasted over the current page as a push.
        if (
          action === "pop" ||
          (action === "push" && (index !== m.index || routeHash(route) !== routeHash(m.route)))
        ) {
          m.index = index;
          m.entry++;
          m.route = route;
          m.entries = { ...m.entries, [index]: route };

          if (m.loaded) restore(m);
        }

        break;
      }

      case "Resumed":
        if (!m.loaded || m.resuming || document.visibilityState !== "visible" || !navigator.onLine)
          return $.model;
        m.resuming = true;
        refresh(m, commands, { resume: true });
        break;
      case "Resized":
        m.mobileLayout = message.mobileLayout;
        break;
      case "ExpiredToast":
        m.toast = "";
        break;
      case "ExpiredUndo":
        m.undo = null;
        break;
      case "Searched":
        m.debouncedBuilderSearch = message.value.trim().toLowerCase();
        break;
    }

    const prior = $.model;

    const phase = !m.loaded
      ? "loading"
      : !prior.loaded
        ? "initial"
        : prior.data.recipes !== m.data.recipes
          ? "refresh"
          : prior.data.shoppingItems !== m.data.shoppingItems
            ? "shopping-edit"
            : "navigation";

    const { page, view, mode, list, week } = m.route;

    if (
      phase !== "navigation" ||
      page !== prior.route.page ||
      view !== prior.route.view ||
      mode !== prior.route.mode ||
      list !== prior.route.list ||
      week !== prior.route.week
    )
      commands.push(Measure.make({ route: m.route, phase }).pipe(Command.asNoop));

    return $.set(m).run(...commands);
  },
  subscriptions: ({ model: m }) => [
    historyChanges,
    m.shoppingPending > 0 && guard,
    HtmlSubscription.onWindow("focus", Message.Resumed()),
    HtmlSubscription.onMediaQuery(mobileViewport, (mobileLayout) => Message.Resized({ mobileLayout })),
    // Refresh on each resume signal, even when the browser reports the same visible/online state.
    Subscription.make(
      "resume",
      Stream.mergeAll(
        [
          Stream.fromEventListener(document, "visibilitychange"),
          Stream.fromEventListener(window, "online"),
          Stream.fromEventListener<PageTransitionEvent>(window, "pageshow").pipe(
            Stream.filter((event) => event.persisted),
          ),
        ],
        { concurrency: "unbounded" },
      ).pipe(Stream.as(Message.Resumed())),
    ),
    !!m.toast &&
      Subscription.make("toast", m.toast, () =>
        Stream.fromEffect(Effect.as(Effect.sleep(3500), Message.ExpiredToast())),
      ),
    !!m.undo &&
      Subscription.make("undo", m.undo.message, () =>
        Stream.fromEffect(Effect.as(Effect.sleep(6000), Message.ExpiredUndo())),
      ),
    m.route.page === "shopping" &&
      m.route.mode === "builder" &&
      Subscription.make("builder", m.route.search, (value) =>
        Stream.fromEffect(Effect.as(Effect.sleep(300), Message.Searched({ value }))),
      ),
  ],
});
