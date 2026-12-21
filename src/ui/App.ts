import { Cause, Effect, Layer, Schema, Stream } from "effect";
import { Component, Mount, UiSchema } from "effect/ui";
import { BrowserHost, BrowserRouter, Html, HtmlCommand } from "effect/ui/html";
import { Menu } from "effect/ui/kit";
import { HouseholdClient } from "../api";
import { browserEvent } from "../browser-observability";
import type { Device } from "../device";
import { dateKey, newGrocery } from "../domain";
import { icon } from "../icons";
import { readRoute, type Page } from "../navigation";
import { dispatch, Hearth, mobileViewport } from "./Hearth";
import { HouseholdQuery, householdView, LastWrite, Refresh, Write } from "./Household";
import { Arrive } from "./history";
import { ShareLink } from "./ShareLink";
import { Action, type Builder, LocationState, Routes, State } from "./State";
import { Timers, timerLayer, TimersPanel } from "./timers";
import { Dialogs } from "./Dialogs";
import { Notices } from "./Notices";
import { GroceriesPage } from "./groceries";
import { RecipesPage } from "./recipes";
import { AgendaPage, PlanPage } from "./plan";
import { Cooking, cookingWrites, GetCookingDay } from "./cooking";
import { ShoppingPage } from "./shopping";
import { MessagesPage } from "./support";

const labels = {
  plan: "Meal plan",
  recipes: "Recipes",
  shopping: "Shopping list",
  groceries: "Groceries",
  messages: "Marcus",
};

const navigation = Mount.makeStream(
  "PageNavigation",
  { args: { page: LocationState.fields.page } },
  (_header: HTMLElement, _, changes) =>
    changes.pipe(
      Stream.tap(() =>
        Effect.sync(() => {
          window.scrollTo({ top: 0 });
          const started = performance.now();
          requestAnimationFrame(() =>
            requestAnimationFrame(() =>
              browserEvent("browser_navigation", { durationMs: performance.now() - started }),
            ),
          );
        }),
      ),
      Stream.drain,
    ),
);

const Toggle = Html.ref("PageOptions", "button");

const Options = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  Picked: { value: Schema.String },
  Refocused: { sequence: Schema.Number },
});

/**
 * The Page options menu. It closes when the page changes, and its trigger takes focus back when a dialog opened
 * from it closes.
 */
const PageOptions = Html.component({
  name: "PageOptions",
  props: Schema.Struct({ page: LocationState.fields.page, arranging: Schema.Boolean }),
  // `focused` is the last focus request it carried out.
  model: Schema.Struct({ open: Schema.Boolean, focused: Schema.Number }),
  message: Options,
  reads: {
    hearth: {
      provider: Hearth,
      onChange: ({ focus }) =>
        focus?.target === "options" ? Options.Refocused({ sequence: focus.sequence }) : undefined,
    },
  },
}).make({
  init: () => ({ open: false, focused: 0 }),
  onPropsChange: ({ page }, previous) => (page === previous.page ? undefined : Options.RequestedClose()),
  update: {
    RequestedOpen: ($) => $.evolve({ open: true }),
    RequestedClose: ($) => $.evolve({ open: false }),
    Picked: ($, { value }) => {
      const action =
        value === "feedback"
          ? Action.RequestedFeedback()
          : value === "arrange"
            ? Action.ChangedRoute({ patch: { mode: $.props.arranging ? "list" : "arrange" } })
            : Action.Opened({ modal: { kind: value === "collections" ? "collections" : "chatgpt" } });

      return $.evolve({ open: false }).send(Hearth, dispatch(action));
    },
    Refocused: ($, { sequence }) =>
      sequence === $.model.focused
        ? $.model
        : $.evolve({ focused: sequence }).run(HtmlCommand.focus(Toggle, () => Component.noop)),
  },
  view: (h, { open }) => {
    const { page, arranging } = h.props;
    const arrange = arranging ? "Done arranging" : "Arrange route";

    return Menu(h, {
      props: {
        open,
        modal: false,
        side: "bottom",
        align: "end",
        sideOffset: 4,
        items: [
          { value: "feedback", label: "File a ticket" },
          ...(page === "shopping" ? [{ value: "arrange", label: arrange, checked: arranging }] : []),
          ...(page === "recipes" ? [{ value: "collections", label: "Manage collections" }] : []),
          { value: "chatgpt", label: "Use Hearth in ChatGPT" },
        ],
      },
      onEmit: {
        RequestedOpen: () => Options.RequestedOpen(),
        RequestedClose: () => Options.RequestedClose(),
        Picked: ({ value }) => Options.Picked({ value }),
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
      },
      view: (menu) =>
        h.div
          .class("page-options")
          .children(
            menu
              .trigger({ element: h.button.ref(Toggle).attr("aria-label", "Page options") })
              .children(icon(h, "MoreHorizontal", 20)),
            menu
              .positioner(h.div.class("page-options-positioner"))
              .children(
                menu
                  .popup(h.div.class("page-options-menu"))
                  .children(
                    menu
                      .item({ element: h.div, value: "feedback" })
                      .children(icon(h, "Pencil", 16), " File a ticket"),
                    page === "shopping" &&
                      menu
                        .checkboxItem({ element: h.div, value: "arrange", closeOnClick: true })
                        .children(icon(h, "SlidersHorizontal", 16), ` ${arrange}`),
                    page === "recipes" &&
                      menu
                        .item({ element: h.div, value: "collections" })
                        .children(icon(h, "SlidersHorizontal", 16), " Manage collections"),
                    menu
                      .item({ element: h.div.attr("aria-label", "Use Hearth in ChatGPT"), value: "chatgpt" })
                      .children(icon(h, "MessageCircle", 18), " Use Hearth in ChatGPT"),
                  ),
              ),
          ),
    });
  },
});

function HeaderActions(h: Builder, { route: { page, mode }, device, busy }: State) {
  const arranging = mode === "arrange";
  const add = h.button.class("primary page-add");

  return [
    page === "plan"
      ? device === "touch"
        ? h.button
            .class("icon-button page-today")
            .attrs({ "aria-label": "Go to today", title: "Today" })
            .on("click", () => Action.Jumped({ date: dateKey(new Date()) }))
            .children(icon(h, "CalendarCheck", 20))
        : add
            .attr("aria-label", "Add a meal")
            .on("click", Action.StartedMeal({}))
            .children(icon(h, "Plus", 17), " ", h.span("Add meal"))
      : page === "recipes"
        ? add
            .attr("aria-label", "Add a recipe")
            .on("click", Action.StartedRecipe())
            .children(icon(h, "Plus", 17), " ", h.span("Add recipe"))
        : page === "groceries"
          ? add
              .attr("aria-label", "Add grocery item")
              .disabled(busy)
              .on("click", () => Action.Opened({ modal: { kind: "grocery", item: newGrocery() } }))
              .children(icon(h, "Plus", 17), " ", h.span("Add item"))
          : page === "shopping" &&
            arranging &&
            h.button
              .class("primary page-done")
              .on("click", Action.ChangedRoute({ patch: { mode: "list" } }))
              .children(icon(h, "Check", 17), " Done"),
    PageOptions(h, { key: "page-options", props: { page, arranging } }),
  ];
}

const Shell = Html.component({
  name: "Shell",
  model: Schema.Null,
  message: Action,
  reads: { hearth: Hearth },
  queries: { household: { query: HouseholdQuery, args: () => ({}), restore: false } },
  props: Schema.Struct({ device: State.fields.device, mobileLayout: Schema.Boolean, route: LocationState }),
}).make({
  init: () => null,
  update: ($, action) => $.send(Hearth, dispatch(action)),
  view: (h) => {
    // The cached household, with any shopping taps still on their way already applied.
    const state: State = {
      ...h.reads.hearth,
      data: householdView(h.queries.household, h.reads.hearth.pending),
    };

    const {
      route: { page, mode },
      busy,
      data,
      error,
      loaded,
      modal,
    } = state;

    const desktop = state.device === "desktop";

    const timerInDialog =
      modal &&
      (modal.kind === "recipe" ||
        modal.kind === "collections" ||
        modal.kind === "collection" ||
        modal.kind === "import" ||
        (modal.kind === "editor" && modal.expectedRevision !== null));

    const focused = page === "shopping" && (mode === "focus" || mode === "builder");

    const tabLink = (tab: Page) =>
      h.a
        .attr("href", `#/${tab}`)
        .on(
          "click",
          (event) =>
            event.button || event.ctrl || event.alt || event.meta || event.shift
              ? undefined
              : Action.Navigated({ page: tab }),
          { preventDefault: true },
        );

    const link = (
      tab: Page,
      drawing: "CalendarDays" | "BookOpen" | "ShoppingBasket" | "Package" | "MessagesSquare",
    ) =>
      tabLink(tab)
        .class(tab === page ? "active" : "")
        .attrs({ "aria-current": tab === page ? "page" : undefined })
        .children(
          icon(h, drawing, 19),
          " ",
          h.span.class("nav-label").children(labels[tab]),
          tab === "plan" && [" ", h.span.class("nav-dot")],
          tab === "recipes" && [
            " ",
            loaded && h.span.class("nav-count").children(String(data.recipes.length)),
          ],
        );

    return h.div
      .class(`app-shell${desktop ? " desktop-shell" : ""}${focused ? " shopping-mode" : ""}`)
      .children(
        h.aside.class("sidebar").children(
          tabLink("plan")
            .class("brand")
            .attr("aria-label", "Hearth meal plan")
            .children(h.img.attrs({ src: "/brand/logo.svg", alt: "Hearth", width: "184", height: "50" })),
          h.nav
            .attr("aria-label", "Main navigation")
            .children(
              link("plan", "CalendarDays"),
              link("recipes", "BookOpen"),
              link("shopping", "ShoppingBasket"),
              link("groceries", "Package"),
              link("messages", "MessagesSquare"),
            ),
        ),
        h.main(
          h.header
            .class("topbar")
            .onMount(navigation({ page }))
            .children(
              tabLink("plan")
                .class("mobile-brand")
                .attr("aria-label", "Hearth meal plan")
                .children(
                  h.img.attrs({ src: "/brand/icon-small.svg", alt: "Hearth", width: "28", height: "28" }),
                ),
              h.h1.attr("class", desktop ? undefined : "sr-only").children(labels[page]),
              h.div.class("timer-slot").children(!timerInDialog && TimersPanel(h, state)),
              (desktop || (page !== "plan" && page !== "recipes")) && ShareLink(h, {}),
              HeaderActions(h, state),
            ),
          error &&
            !modal &&
            h.div
              .class("error")
              .attr("role", "alert")
              .children(error, " ", h.button.on("click", Action.Retried()).children("Retry")),
          !loaded
            ? h.div
                .class("empty-state")
                .children(
                  icon(h, "CookingPot", 40),
                  h.h2(error ? "Let’s reconnect" : "Setting the table…"),
                  h.p(error || "Your recipes and plans will be right here."),
                )
            : [
                data.recipes.length === 0 &&
                  (page === "plan" || page === "recipes") &&
                  h.section.class("welcome").children(
                    icon(h, "Sprout", 36),
                    h.div(
                      h.h2("Welcome to your everyday table."),
                      h.p("Start with a family favorite, or explore a sample week with six recipes."),
                    ),
                    h.button
                      .class("secondary")
                      .disabled(busy)
                      .on("click", Action.RequestedSample())
                      .children("Try a sample week ", icon(h, "ArrowRight", 16)),
                  ),
              ],
          loaded && page === "groceries" && GroceriesPage(h, state),
          loaded && page === "recipes" && RecipesPage(h, state),
          loaded &&
            page === "plan" &&
            (state.route.view === "cook" && state.route.date ? AgendaPage(h, state) : PlanPage(h, state)),
          loaded && page === "shopping" && ShoppingPage(h, state),
          loaded && page === "messages" && MessagesPage(h, state),
        ),
        Notices(h, {}),
        Dialogs(h, state),
      );
  },
});

const App = Component.provide(Shell, [
  { provider: Hearth, props: (props) => props },
  Layer.mergeAll(HouseholdQuery.layer, Write.layer, GetCookingDay.layer, cookingWrites).pipe(
    Layer.provide([LastWrite.layer, HouseholdClient.layer]),
  ),
  Refresh.layer,
  Arrive.layer,
  Timers,
  Cooking,
  timerLayer,
]);

/** Mounts the browser application once; only saved URL fields may survive a reload. */
export function mount(root: Element, device: Device) {
  const mobileLayout = matchMedia(mobileViewport).matches;
  BrowserHost.mount(App, { device, mobileLayout, route: readRoute() }, root).pipe(
    Layer.provide(
      BrowserRouter.layerHash({
        routes: Routes,
        scroll: false,
        focus: false,
        announce: false,
        restore: false,
      }),
    ),
    Layer.launch,
    Effect.tapCause((cause) =>
      Effect.sync(() => {
        if (Cause.hasInterruptsOnly(cause)) return;
        const error = Cause.squash(cause);
        browserEvent(
          "browser_error",
          { reason: "render_error", outcome: "error" },
          error instanceof Error ? error : undefined,
        );
      }),
    ),
    Effect.runFork,
  );
}
