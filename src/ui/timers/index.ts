import { Effect, Queue, Schema, Stream } from "effect";
import { Command, Mount } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { Dismissal } from "effect/ui/kit";
import { icon } from "../../icons";
import type { Builder, State } from "../State";
import { CookAction, Cooking, dispatchCooking } from "../cooking";
import { dispatchTimer, TimerAction, Timers } from "./provider";

export { timerLayer, Timers } from "./provider";

function remaining(endsAt: number, now: number) {
  const seconds = Math.max(0, Math.ceil((endsAt - now) / 1000));

  return [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
}

function romanNumeral(number: number) {
  let numeral = "";

  for (const [value, symbol] of [
    [1000, "M"],
    [900, "CM"],
    [500, "D"],
    [400, "CD"],
    [100, "C"],
    [90, "XC"],
    [50, "L"],
    [40, "XL"],
    [10, "X"],
    [9, "IX"],
    [5, "V"],
    [4, "IV"],
    [1, "I"],
  ] satisfies [number, string][]) {
    while (number >= value) {
      numeral += symbol;
      number -= value;
    }
  }

  return numeral;
}

const PositionPanel = Mount.makeStream("Timers/PositionPanel", {}, (node: HTMLDivElement) =>
  Stream.callback<typeof TimerAction.Type>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const header = node.closest(".timer-slot")?.parentElement;

        if (!header) return;

        const position = () =>
          Queue.offerUnsafe(queue, TimerAction.Measured({ bottom: header.getBoundingClientRect().bottom }));

        const observer = new ResizeObserver(position);
        position();
        observer.observe(header);

        return observer;
      }),
      (observer) => Effect.sync(() => observer?.disconnect()),
    ),
  ),
);

// The open panel joins the kit's dismissal stack for Escape, so inside a dialog it collapses before the dialog hears it.
const FocusPanel = Mount.makeStream("Timers/FocusPanel", {}, (button: HTMLButtonElement) =>
  Stream.merge(
    Stream.callback<never>(() => {
      const frame = requestAnimationFrame(() => button.focus({ preventScroll: true }));

      return Effect.addFinalizer(() => Effect.sync(() => cancelAnimationFrame(frame)));
    }),
    Dismissal.trackDismissal(button, { reasons: ["escape-key"] }).pipe(
      Stream.tap(() => Effect.sync(() => button.click())),
      Stream.drain,
    ),
  ),
);

const Toggle = Html.ref("Timers.toggle", "button");

const Panel = Html.component({
  name: "TimersPanel",
  model: Schema.Null,
  message: TimerAction,
  reads: { timers: Timers, cooking: Cooking },
  props: Schema.Struct({ recipeName: Schema.String, interactive: Schema.Boolean }),
}).make({
  init: () => null,
  update: ($, action) => {
    // A timer linked to an agenda step is shared, so its extension or stop goes to the cooking day.
    const linked =
      action._tag === "Extended" || action._tag === "Dismissed"
        ? $.reads.cooking.timers.find((timer) => timer.id === action.id)
        : undefined;

    const step =
      linked && (action._tag === "Extended" || action._tag === "Dismissed")
        ? $.send(
            Cooking,
            dispatchCooking(
              CookAction.Acted({
                date: linked.date,
                taskId: linked.taskId,
                mealId: linked.mealId,
                name: linked.name,
                requestId: crypto.randomUUID(),
                now: action._tag === "Extended" ? action.now : $.reads.timers.now,
                // Aimed at the countdown this header was showing, never at one that replaced it.
                action: {
                  ...(action._tag === "Extended"
                    ? { type: "extendTimer" as const, minutes: action.minutes }
                    : { type: "stopTimer" as const }),
                  timerId: linked.id,
                  timerVersion: linked.version,
                },
              }),
            ),
          )
        : $.send(Timers, dispatchTimer(action));

    return action._tag === "Collapsed" || (action._tag === "Dismissed" && action.header)
      ? step.run(HtmlCommand.Focus.make({ ref: Toggle }).pipe(Command.asNoop))
      : step;
  },
  view: (h) => {
    const { now, open, creating, panelTop, name, hours, minutes, error, storageError, soundReady } =
      h.reads.timers;

    // Kitchen timers from this browser, and the shared countdowns of the cooking agenda.
    const timers = [...h.reads.timers.timers, ...h.reads.cooking.timers];

    const { recipeName, interactive } = h.props;
    const sorted = [...timers].sort((a, b) => a.endsAt - b.endsAt);
    const next = sorted[0];
    const dueCount = timers.filter((timer) => timer.endsAt <= now).length;
    const finished = `${dueCount} timer${dueCount === 1 ? "" : "s"} finished`;

    const label = dueCount
      ? finished
      : next
        ? soundReady
          ? "Next timer due"
          : "Tap to enable sound"
        : "Kitchen timers";

    let number = 1;

    while (timers.some((timer) => timer.name === `Timer ${romanNumeral(number)}`)) number++;

    const timerName =
      name ??
      (recipeName
        ? Array.from(recipeName.trim()).slice(0, 25).join("").trimEnd()
        : `Timer ${romanNumeral(number)}`);

    const collapse = h.button
      .class("icon-button")
      .attr("aria-label", "Collapse timers")
      .on("click", TimerAction.Collapsed());

    const clockTime = (timestamp: number) => {
      const time = new Date(timestamp);

      return h.time.attr("datetime", time.toISOString()).children(
        time.toLocaleString(undefined, {
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
          second: "2-digit",
        }),
      );
    };

    const durationField = (field: "hours" | "minutes", title: string, max: string, value: string) =>
      h.label(
        title,
        h.input
          .attrs({
            name: `timer${title}`,
            type: "number",
            inputmode: "numeric",
            min: "0",
            max,
            step: "1",
            required: "",
            value,
          })
          .value(value)
          .on("input", ({ value }) => TimerAction.Edited({ field, value })),
      );

    return h.div
      .class("kitchen-timers")
      .onMount(PositionPanel())
      .children(
        h.div.class(`timer-header${dueCount ? " timer-due" : ""}`).children(
          h.button
            .ref(Toggle)
            .class(`timer-toggle${dueCount ? " timer-due" : ""}`)
            .attrs({
              "aria-expanded": `${open}`,
              "aria-controls": "kitchen-timer-panel",
            })
            .on("click", TimerAction.Toggled())
            .children(
              icon(h, dueCount ? "BellRing" : "Timer", 20),
              h.span
                .class("timer-toggle-label")
                .children(h.small(label), h.span(next?.name ?? "Set a timer")),
              next && h.strong.class("timer-digits").children(remaining(next.endsAt, now)),
            ),
          next &&
            h.div
              .class("timer-header-actions")
              .attrs({ role: "group", "aria-label": `Controls for ${next.name}` })
              .children(
                h.button
                  .class("icon-button")
                  .attrs({ "aria-label": `Dismiss timer ${next.name}`, title: "Dismiss timer" })
                  .on("click", TimerAction.Dismissed({ id: next.id, header: true }))
                  .children(icon(h, "X", 20)),
                [1, 5].map((minutes) => {
                  const title = `Add ${minutes} minute${minutes === 1 ? "" : "s"}`;

                  return h.button
                    .class("icon-button")
                    .attrs({ "aria-label": `${title} to ${next.name}`, title })
                    .on("click", () => TimerAction.Extended({ id: next.id, minutes, now: Date.now() }))
                    .children(icon(h, "Plus", 13), h.span(`${minutes}m`));
                }),
              ),
        ),
        h.span
          .class("sr-only")
          .attr("role", "status")
          .children(dueCount ? `${finished}. Open kitchen timers to dismiss.` : ""),
        h.aside
          .id("kitchen-timer-panel")
          .class(`timer-panel${open ? " is-open" : ""}`)
          .attrs({
            style: `top: ${panelTop}px;`,
            "aria-label": "Kitchen timers",
            inert: open ? undefined : "",
          })
          .children(
            h.div
              .class("timer-panel-heading")
              .children(
                h.div(h.h2("Kitchen timers"), h.p("A little help keeping time.")),
                (open && interactive ? collapse.onMount(FocusPanel()) : collapse).children(
                  icon(h, "ChevronLeft", 22),
                ),
              ),
            h.div.class("timer-panel-content").children(
              h.details
                .class("timer-create")
                .open(creating)
                .on("toggle", ({ open }) => TimerAction.ToggledForm({ open }))
                .children(
                  h.summary(icon(h, "Plus", 18), " Add a timer"),
                  h.form
                    .class("timer-form")
                    .on("submit", () =>
                      TimerAction.Submitted({ id: crypto.randomUUID(), name: timerName, now: Date.now() }),
                    )
                    .children(
                      h.label(
                        "Timer name",
                        h.input
                          .attrs({
                            name: "timerName",
                            placeholder: "e.g. Roast vegetables",
                            maxlength: "80",
                            required: "",
                            value: timerName,
                          })
                          .value(timerName)
                          .on("input", ({ value }) => TimerAction.Edited({ field: "name", value })),
                      ),
                      h.div
                        .class("timer-duration")
                        .children(
                          durationField("hours", "Hours", "99", hours),
                          durationField("minutes", "Minutes", "59", minutes),
                        ),
                      h.button
                        .class("primary")
                        .attr("type", "submit")
                        .children(icon(h, "Plus", 18), " Start timer"),
                    ),
                ),
              error && h.p.class("timer-error").attr("role", "alert").children(error),
              h.div.class("timer-list").children(
                !sorted.length &&
                  h.p
                    .class("timer-empty")
                    .children("Nothing on the clock yet. Name what’s cooking and we’ll keep time."),
                sorted.map((timer) => {
                  const due = timer.endsAt <= now;

                  return h.article
                    .key(timer.id)
                    .class(`timer-card${due ? " timer-due" : ""}`)
                    .attr("aria-label", timer.name)
                    .children(
                      h.div
                        .class("timer-card-heading")
                        .children(h.h3(timer.name), h.span(due ? "Time’s up" : "Running")),
                      h.p
                        .class("timer-digits timer-countdown")
                        .attr("aria-label", "Time remaining")
                        .children(remaining(timer.endsAt, now)),
                      h.span.class("timer-units").children("hours : minutes : seconds"),
                      h.dl(
                        h.div(h.dt("Started"), h.dd(clockTime(timer.startedAt))),
                        h.div(h.dt(due ? "Ended" : "Ends"), h.dd(clockTime(timer.endsAt))),
                      ),
                      h.button
                        .class("secondary")
                        .attr("aria-label", `${due ? "Dismiss" : "Cancel"} ${timer.name}`)
                        .on("click", TimerAction.Dismissed({ id: timer.id, header: false }))
                        .children(due ? "Done · dismiss timer" : "Cancel timer"),
                    );
                }),
              ),
              h.div.class("timer-help").children(
                h.button
                  .class("secondary")
                  .on("click", TimerAction.TestedSound())
                  .children(icon(h, "Volume2", 18), soundReady ? "Test chime" : "Enable & test sound"),
                h.p(
                  "Keep Hearth open, your device awake, and volume on. Timers you add here stay on this browser. Timers started from a cooking agenda are shared, and chime on the device that started them.",
                ),
                storageError && h.p.class("timer-error").attr("role", "alert").children(storageError),
              ),
            ),
          ),
      );
  },
});

/** Render once in the current header or dialog’s timer slot; the meal editor owns Escape while open. */
export function TimersPanel(h: Builder, { modal }: State) {
  return Panel(h, {
    props: {
      recipeName: modal?.kind === "recipe" ? modal.recipe.title : "",
      interactive: modal?.kind !== "meal",
    },
  });
}
