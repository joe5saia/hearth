import { Effect, Queue, Schema, Stream } from "effect";
import { Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { addDays, dateKey, SavedMealSchema as MealSchema, weekStart } from "../../domain";
import { readableDate } from "../../format";
import { icon } from "../../icons";
import { Action, type Builder, State } from "../State";
import { DateJump } from "./DateJump";
import { MealCard } from "./MealCard";

export { AgendaPage } from "./Agenda";

export { MealForm } from "./MealForm";

const Message = UiSchema.TaggedEnum({
  ChangedWeek: {},
  Extended: { earlier: Schema.Boolean, later: Schema.Boolean },
  Requested: { action: Action },
});

const planWindow = Schema.Struct({ before: Schema.Number, count: Schema.Number });

const position = { week: Schema.String, jump: State.fields.jump, dialog: Schema.Boolean };

const preload = 400;

// One observer sees both ends so a short week can grow in both directions in one commit.
const ScrollPlan = Mount.makeStream(
  "ScrollPlan",
  { args: { ...position, ...planWindow.fields } },
  (timeline: HTMLDivElement, initial, changes) =>
    Stream.callback<typeof Message.Type>(
      Effect.fnUntraced(function* (queue) {
        const start = timeline.firstElementChild;
        const end = timeline.lastElementChild;

        if (!start || !end) return;

        let week: string | undefined;
        let anchor: { element: Element; top: number } | undefined;
        // Returning to this page selects the previous jump in the picker without jumping again.
        let completed = initial.jump?.sequence;

        const extend = (earlier: boolean, later: boolean) => {
          if (earlier) {
            const element = timeline.querySelector(".plan-week");

            if (!element || anchor) return;
            anchor = { element, top: element.getBoundingClientRect().top };
          }

          Queue.offerUnsafe(queue, Message.Extended({ earlier, later }));
        };

        const observer = new IntersectionObserver(
          (entries) => {
            if (!entries.some((entry) => entry.isIntersecting)) return;
            observer.disconnect();
            extend(
              entries.some((entry) => entry.target === start && entry.isIntersecting),
              entries.some((entry) => entry.target === end && entry.isIntersecting),
            );
          },
          { rootMargin: `${preload}px 0px` },
        );

        const earlier = () => extend(true, false);
        start.addEventListener("click", earlier);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            observer.disconnect();
            start.removeEventListener("click", earlier);
          }),
        );
        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            observer.disconnect();

            if (week !== next.week) {
              week = next.week;
              document
                .getElementById(`plan-${week}`)
                ?.closest(".plan-week")
                ?.scrollIntoView({ block: "start" });
            } else if (anchor?.element.isConnected) {
              // Use the retained node, not the height of a page that may also have grown at the bottom.
              window.scrollBy(0, anchor.element.getBoundingClientRect().top - anchor.top);
            }

            anchor = undefined;
            const { jump } = next;

            if (jump && completed !== jump.sequence) {
              const day = document.getElementById(`plan-${jump.date}`);

              if (day) {
                day.focus({ preventScroll: true });
                const edge = document.querySelector(".plan-toolbar") ?? document.querySelector(".topbar");
                const target = (edge?.getBoundingClientRect().bottom ?? 0) + 16;
                window.scrollBy(0, day.getBoundingClientRect().top - target);

                // A late-week day needs another week below it to reach the sticky toolbar.
                if (day.getBoundingClientRect().top - target > 1) return extend(false, true);
                completed = jump.sequence;
              }
            }

            // Behind a fullscreen dialog the body is fixed. Fill the preload area once,
            // then wait for dismissal instead of prepending indefinitely at the same scroll offset.
            const top = document.getElementById(`plan-${week}`)?.getBoundingClientRect().top ?? 0;

            if (!next.dialog || top < innerHeight + preload) observer.observe(start);
            observer.observe(end);
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);

const initialWindow = { before: 0, count: 1 };

const slots = MealSchema.fields.slot.literals;

const shortDate = { month: "short", day: "numeric" } as const;

const Timeline = Html.component({
  name: "PlanTimeline",
  props: Schema.Struct({ ...position, meals: Schema.Array(MealSchema), busy: Schema.Boolean }),
  model: planWindow,
  message: Message,
  events: Action,
  restore: false,
}).make({
  init: () => initialWindow,
  onPropsChange: (next, previous) => (next.week !== previous.week ? Message.ChangedWeek() : undefined),
  update: {
    ChangedWeek: () => initialWindow,
    Extended: ($, { earlier, later }) => ({
      before: $.model.before + Number(earlier),
      count: $.model.count + Number(later),
    }),
    Requested: ($, { action }) => $.emit(action),
  },
  view: (h, { before, count }) => {
    const { week, jump, dialog, busy, meals } = h.props;
    const today = dateKey(new Date());

    return h.div
      .class("plan-timeline")
      .onMount(ScrollPlan({ week, jump, dialog, before, count }))
      .children(
        h.button.key("earlier").class("text-button plan-more").children("Show earlier weeks"),
        Array.from({ length: before + count }, (_, index) => {
          const start = addDays(week, (index - before) * 7);
          const end = addDays(start, 6);

          return h.section
            .key(start)
            .class("plan-week")
            .attr("aria-label", `Week of ${readableDate(start)}`)
            .children(
              h.h2
                .class("plan-week-heading")
                .children(
                  readableDate(start, shortDate),
                  start.slice(0, 4) !== end.slice(0, 4) && h.span(`, ${start.slice(0, 4)}`),
                  " – ",
                  readableDate(end, shortDate),
                  h.span(`, ${end.slice(0, 4)}`),
                ),
              h.div.class("calendar").children(
                Array.from({ length: 7 }, (_, offset) => {
                  const day = addDays(start, offset);

                  const planned = meals
                    .filter((meal) => meal.date === day)
                    .sort((a, b) => slots.indexOf(a.slot) - slots.indexOf(b.slot));

                  const cook = Message.Requested({
                    action: Action.ChangedRoute({ patch: { view: "cook", date: day } }),
                  });

                  return h.section
                    .key(day)
                    .class(`day ${day === today ? "is-today" : ""}`)
                    .attrs({
                      id: `plan-${day}`,
                      tabindex: "-1",
                      "aria-label": readableDate(day, { weekday: "long", month: "long", day: "numeric" }),
                    })
                    .children(
                      h.div.class("day-heading").children(
                        h.span(readableDate(day, { weekday: "short" })),
                        h.button
                          .class("day-number")
                          .attr(
                            "aria-label",
                            `Open the cooking agenda for ${readableDate(day, { weekday: "long", month: "long", day: "numeric" })}`,
                          )
                          .on("click", cook)
                          .children(String(Number(day.slice(-2)))),
                        day === today && h.small("Today"),
                        // The date opens the agenda for any day; the labeled control shows where cooking starts.
                        planned.length > 0 &&
                          h.button
                            .class("cook-day")
                            .attr(
                              "aria-label",
                              `Cook this day, ${readableDate(day, { weekday: "long", month: "long", day: "numeric" })}`,
                            )
                            .on("click", cook)
                            .children(icon(h, "CookingPot", 16), h.span("Cook this day")),
                        h.button
                          .class("add-day")
                          .attr("aria-label", `Add meal for ${readableDate(day)}`)
                          .on("click", Message.Requested({ action: Action.StartedMeal({ date: day }) }))
                          .children(icon(h, "Plus", 17)),
                      ),
                      h.div.class("day-meals").children(
                        planned.map(
                          (meal) =>
                            (meal.recipeId === null || meal.recipe) &&
                            MealCard(h, {
                              key: meal.id,
                              props: { meal, busy },
                              onEmit: (action) => Message.Requested({ action }),
                            }),
                        ),
                        !planned.length && h.div.class("open-day").children(h.p("No meals planned")),
                      ),
                    );
                }),
              ),
            );
        }),
        h.button
          .key("later")
          .class("text-button plan-more")
          .on("click", Message.Extended({ earlier: false, later: true }))
          .children("Show more weeks"),
      );
  },
});

/** Mount after load on the plan route only; touch uses the shell's Today action instead of the toolbar. */
export function PlanPage(h: Builder, { device, route: { week }, jump, data, busy, modal }: State) {
  const date = jump && weekStart(jump.date) === week ? jump.date : week;

  return [
    device === "desktop" &&
      h.div.class("section-toolbar plan-toolbar").children(
        h.div.class("week-navigation").children(DateJump(h, { props: { date }, onEmit: (action) => action })),
        h.button
          .class("text-button shop-week")
          .on("click", Action.Navigated({ page: "shopping" }))
          .children(icon(h, "ShoppingBasket", 17), h.span("Shopping list")),
      ),
    Timeline(h, {
      props: { week, jump, busy, dialog: !!modal, meals: data.meals },
      onEmit: (action) => action,
    }),
  ];
}
