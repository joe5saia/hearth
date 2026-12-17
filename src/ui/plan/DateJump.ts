import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { addDays, dateKey, DateSchema } from "../../domain";
import { readableDate } from "../../format";
import { icon } from "../../icons";
import { DismissDisclosure } from "../Disclosure";
import { Action } from "../State";

const Message = UiSchema.TaggedEnum({
  Opened: {},
  MovedMonth: { offset: Schema.Number },
  Selected: { date: DateSchema },
});

const firstOfMonth = (date: string) => `${date.slice(0, 7)}-01`;

/** The native disclosure resets to the selected month on open and dismisses when the jump focuses its day. */
export const DateJump = Html.component({
  name: "DateJump",
  props: Schema.Struct({ date: Schema.String }),
  model: Schema.String,
  message: Message,
  events: Action,
  restore: false,
}).make({
  init: ($) => firstOfMonth($.props.date),
  update: {
    Opened: ($) => firstOfMonth($.props.date),
    MovedMonth: ($, { offset }) => {
      const next = new Date(`${$.model}T12:00:00`);
      next.setMonth(next.getMonth() + offset);

      return dateKey(next);
    },
    Selected: ($, { date }) => $.emit(Action.Jumped({ date })),
  },
  view: (h, month) => {
    const first = new Date(`${month}T12:00:00`);
    const start = addDays(month, -((first.getDay() + 6) % 7));
    const today = dateKey(new Date());

    return h.details
      .class("date-disclosure date-picker")
      .onMount(DismissDisclosure())
      .on("toggle", ({ open }) => (open ? Message.Opened() : undefined))
      .children(
        h.summary(icon(h, "CalendarDays", 18), " Jump to date"),
        h.div
          .class("date-picker-panel")
          .attr("aria-label", "Choose a date")
          .children(
            h.div.class("date-picker-heading").children(
              h.button
                .class("icon-button")
                .attr("aria-label", "Previous month")
                .on("click", Message.MovedMonth({ offset: -1 }))
                .children(icon(h, "ChevronLeft", 20)),
              h.strong
                .attr("aria-live", "polite")
                .children(first.toLocaleDateString("en-US", { month: "long", year: "numeric" })),
              h.button
                .class("icon-button")
                .attr("aria-label", "Next month")
                .on("click", Message.MovedMonth({ offset: 1 }))
                .children(icon(h, "ChevronRight", 20)),
            ),
            h.div.class("date-picker-grid").children(
              ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((day) =>
                h.span.key(day).class("date-picker-weekday").children(day),
              ),
              Array.from({ length: 42 }, (_, index) => {
                const date = addDays(start, index);

                return h.button
                  .key(date)
                  .class(date.slice(0, 7) !== month.slice(0, 7) && "outside-month")
                  .attrs({
                    "aria-label": readableDate(date, {
                      weekday: "long",
                      month: "long",
                      day: "numeric",
                      year: "numeric",
                    }),
                    "aria-current": date === today ? "date" : undefined,
                    "aria-pressed": `${date === h.props.date}`,
                  })
                  .on("click", Message.Selected({ date }))
                  .children(String(Number(date.slice(-2))));
              }),
            ),
            h.button
              .class("secondary date-picker-today")
              .on("click", Message.Selected({ date: today }))
              .children("Today"),
          ),
      );
  },
});
