import { Effect, Layer, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Mount, UiSchema } from "effect/ui";
import { BrowserHost, BrowserRouter, Html, HtmlCommand } from "effect/ui/html";
import { browserEvent } from "../browser-observability";
import type { Device } from "../device";
import { dateKey, newGrocery } from "../domain";
import { icon } from "../icons";
import { readRoute, type Page } from "../navigation";
import { dispatch, Hearth, mobileViewport } from "./Hearth";
import { emptyHousehold, HouseholdQuery, LastWrite, Refresh, Write } from "./Household";
import { ShareLink } from "./ShareLink";
import { Action, type Builder, LocationState, Routes, State } from "./State";
import { Timers, timerLayer, TimersPanel } from "./timers";
import { Dialogs } from "./Dialogs";
import { GroceriesPage } from "./groceries";
import { RecipesPage } from "./recipes";
import { PlanPage } from "./plan";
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
  (header: HTMLElement, _, changes) =>
    changes.pipe(
      Stream.tap(() =>
        Effect.sync(() => {
          window.scrollTo({ top: 0 });
          header.querySelector(".page-options")?.removeAttribute("open");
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

const dismiss = Mount.makeStream("DismissOptions", {}, (menu: HTMLElement) =>
  Stream.callback<never>(() => {
    const close = () => menu.closest("details")?.removeAttribute("open");
    menu.addEventListener("click", close);

    return Effect.addFinalizer(() => Effect.sync(() => menu.removeEventListener("click", close)));
  }),
);

const Toggle = Html.ref("PageOptions", "summary");

const Refocus = UiSchema.TaggedEnum({ Refocused: { sequence: Schema.Number } });

/** The Page options trigger, which takes focus back when a dialog opened from its menu closes. */
const PageOptionsToggle = Html.component({
  name: "PageOptionsToggle",
  // The last focus request it carried out.
  model: Schema.Number,
  message: Refocus,
  reads: {
    hearth: {
      provider: Hearth,
      onChange: ({ focus }) =>
        focus?.target === "options" ? Refocus.Refocused({ sequence: focus.sequence }) : undefined,
    },
  },
}).make({
  init: () => 0,
  update: ($, { sequence }) =>
    sequence === $.model ? $.model : $.set(sequence).run(HtmlCommand.focus(Toggle, () => Component.noop)),
  view: (h) =>
    h.summary
      .ref(Toggle)
      .attr("aria-label", "Page options")
      .children(icon(h, "MoreHorizontal", 20)),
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
    h.details
      .key("page-options")
      .class("page-options")
      .attr("data-dismiss", "true")
      .children(
        PageOptionsToggle(h, {}),
        h.div
          .class("page-options-menu")
          .onMount(dismiss())
          .children(
            h.button
              .on("click", Action.RequestedFeedback())
              .children(icon(h, "Pencil", 16), " File a ticket"),
            page === "shopping" &&
              h.button
                .attr("aria-pressed", `${arranging}`)
                .on("click", Action.ChangedRoute({ patch: { mode: arranging ? "list" : "arrange" } }))
                .children(icon(h, "SlidersHorizontal", 16), arranging ? " Done arranging" : " Arrange route"),
            page === "recipes" &&
              h.button
                .on("click", Action.Opened({ modal: { kind: "collections" } }))
                .children(icon(h, "SlidersHorizontal", 16), " Manage collections"),
            h.button
              .attr("aria-label", "Use Hearth in ChatGPT")
              .on("click", Action.Opened({ modal: { kind: "chatgpt" } }))
              .children(icon(h, "MessageCircle", 18), " Use Hearth in ChatGPT"),
          ),
      ),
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
      data: AsyncResult.getOrElse(h.queries.household, () => emptyHousehold),
    };

    const {
      route: { page, mode },
      busy,
      data,
      error,
      loaded,
      modal,
      toast,
      undo,
    } = state;

    const desktop = state.device === "desktop";

    const timerInDialog =
      modal &&
      (modal.kind === "recipe" ||
        modal.kind === "collections" ||
        modal.kind === "collection" ||
        modal.kind === "import" ||
        (modal.kind === "editor" && !modal.isNew));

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
          loaded && page === "plan" && PlanPage(h, state),
          loaded && page === "shopping" && ShoppingPage(h, state),
          loaded && page === "messages" && MessagesPage(h, state),
        ),
        toast &&
          h.div
            .class("toast")
            .attr("role", "status")
            .children(icon(h, "Check", 17), toast),
        undo &&
          !toast &&
          h.div
            .class("toast")
            .attr("role", "status")
            .children(
              icon(h, "Check", 17),
              h.span.class("toast-message").children(undo.message),
              h.button.class("toast-undo").on("click", Action.Undid()).children("Undo"),
            ),
        Dialogs(h, state),
      );
  },
});

const App = Component.provide(Shell, [
  { provider: Hearth, props: (props) => props },
  Layer.mergeAll(HouseholdQuery.layer, Write.layer).pipe(Layer.provide(LastWrite.layer)),
  Refresh.layer,
  Timers,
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
    Effect.tapCause(() =>
      Effect.sync(() => browserEvent("browser_error", { reason: "render_error", outcome: "error" })),
    ),
    Effect.runFork,
  );
}
