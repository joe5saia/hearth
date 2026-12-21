import { Effect, Option, Schema, Stream, Struct } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Router, Subscription } from "effect/ui";
import { HtmlSubscription } from "effect/ui/html";
import { measureCommit } from "../browser-observability";
import { nextDinnerDate, weekStart } from "../domain";
import { readRoute, routeHash } from "../navigation";
import { HouseholdQuery, householdView, loadError, Message } from "./Household";
import { failed, loaded, openList, refresh, refreshed, save, written } from "./Saves";
import { type Action, currentList, LocationState, State } from "./State";
import { Capture } from "./feedback";
import { base, close, go, open, restore } from "./history";
import { type Commands, Model, type Next, saving, shared } from "./model";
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

      return refresh(commands);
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
      // The cooking agenda is a view of the plan without a dialog; leaving it returns to the plan below it.
      return !m.modal && route.view === "cook" ? open(m, commands, null) : close(m, commands);
    case "Jumped":
      m.jump = { date: a.date, sequence: (jump?.sequence ?? 0) + 1 };

      return go(m, commands, { week: weekStart(a.date) });
    case "StartedMeal":
      return open(m, commands, {
        kind: "meal",
        meal: {
          id: crypto.randomUUID(),
          revision: null,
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
      m.recovery = {
        operationId: a._tag === "RecoveredGrocery" ? a.operationId : crypto.randomUUID(),
        entry: m.entry,
        editorGeneration: m.editorGeneration,
        id: a._tag === "RecoveredGrocery" ? a.id : undefined,
      };

      return refresh(commands, { recovery: m.recovery });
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

/** Records how long the household and route took to render. */
export const Measure = Command.make(
  "MeasureCommit",
  {
    args: {
      route: LocationState,
      phase: Schema.Literals(["loading", "initial", "refresh", "shopping-edit", "navigation"]),
    },
  },
  ({ route, phase }) => Effect.sync(() => measureCommit(route, phase)),
);

/** A single headless provider keeps the same route, dialogs and saves across both presentation families. */
export const Hearth = Component.define({
  name: "Hearth",
  props: Schema.Struct({ device: State.fields.device, mobileLayout: Schema.Boolean, route: LocationState }),
  model: Model,
  message: Message,
  restore: false,
  queries: {
    household: {
      query: HouseholdQuery,
      args: () => ({}),
      restore: false,
      onChange: (result) =>
        AsyncResult.isSuccess(result)
          ? Message.Loaded()
          : AsyncResult.isFailure(result)
            ? Message.LoadFailed({ error: loadError(Option.getOrUndefined(AsyncResult.error(result))) })
            : undefined,
    },
  },
  shares: { value: ({ model }) => shared(model), receives: ["Dispatched", "DismissedNotice"] },
}).make({
  init: ($) =>
    $.set({
      ...$.props,
      index: 0,
      entry: 0,
      entries: {},
      drafts: {},
      resuming: false,
      pending: [],
      loaded: false,
      issued: 0,
      recovery: null,
      modal: null,
      editorGeneration: 0,
      conflictPath: "",
      error: "",
      toast: "",
      undo: null,
      extra: "",
      inlineResult: null,
      debouncedBuilderSearch: "",
      jump: null,
      focus: null,
      result: null,
    }).run(Measure.make({ route: $.props.route, phase: "loading" }).pipe(Command.asNoop)),
  update: ($, message) => {
    const household = $.queries.household;
    // Taps act on what the person sees. Reconciliation must never mistake another optimistic tap for evidence.
    const snapshot = Option.getOrUndefined(AsyncResult.value(household));

    const data =
      message._tag === "Dispatched" || !snapshot ? householdView(household, $.model.pending) : snapshot.data;

    const m: Next = { ...$.model, data };
    const commands: Commands = [];
    const current = AsyncResult.isSuccess(household) && !household.waiting;
    const through = snapshot?.through ?? 0;

    switch (message._tag) {
      case "Dispatched":
        act(m, commands, message.action);
        break;
      case "Loaded":
        loaded(m, commands, through);
        break;
      case "LoadFailed":
        failed(m, message.error);
        break;
      case "Refreshed":
        refreshed(m, message, current);
        break;
      case "Written":
        written(m, commands, message.receipt, through);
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
        if (!m.loaded || m.resuming) return $.model;
        m.resuming = true;
        refresh(commands, { resume: true });
        break;
      case "Resized":
        m.mobileLayout = message.mobileLayout;
        break;
      case "DismissedNotice":
        m.toast = "";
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
        : message._tag === "Loaded"
          ? "refresh"
          : saving(m).shoppingPending > saving(prior).shoppingPending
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

    return $.set(Struct.omit(m, ["data"])).run(...commands);
  },
  subscriptions: ({ model: m }) => [
    historyChanges,
    saving(m).shoppingPending > 0 && guard,
    HtmlSubscription.onMediaQuery(mobileViewport, (mobileLayout) => Message.Resized({ mobileLayout })),
    // Refresh on each focus or resume signal, even when the browser reports the same visible/online state.
    Subscription.make(
      "resume",
      Stream.mergeAll(
        [
          Stream.fromEventListener(window, "focus"),
          Stream.fromEventListener(document, "visibilitychange"),
          Stream.fromEventListener(window, "online"),
          Stream.fromEventListener<PageTransitionEvent>(window, "pageshow").pipe(
            Stream.filter((event) => event.persisted),
          ),
        ],
        { concurrency: "unbounded" },
      ).pipe(
        // Only a visible, connected page can reach the household.
        Stream.filter(() => document.visibilityState === "visible" && navigator.onLine),
        Stream.as(Message.Resumed()),
      ),
    ),
    m.route.page === "shopping" &&
      m.route.mode === "builder" &&
      Subscription.make("builder", m.route.search, (value) =>
        Stream.fromEffect(Effect.as(Effect.sleep(300), Message.Searched({ value }))),
      ),
  ],
});
