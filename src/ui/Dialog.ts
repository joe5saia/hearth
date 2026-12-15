import { Effect, Queue, Schema, Stream } from "effect";
import { Mount, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { icon } from "../icons";
import { ShareLink } from "./ShareLink";

const lock = Mount.makeStream(
  "DialogLock",
  { args: { fullScreen: Schema.Boolean } },
  (dialog: HTMLDialogElement, initial, changes) =>
    Stream.callback<"backdrop">(
      Effect.fnUntraced(function* (queue) {
        const click = (event: MouseEvent) => {
          if (event.target === dialog && !dialog.classList.contains("fullscreen"))
            Queue.offerUnsafe(queue, "backdrop");
        };

        dialog.addEventListener("click", click);
        let unlock: (() => void) | undefined;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            dialog.removeEventListener("click", click);
            dialog.close();
            unlock?.();
          }),
        );

        const sync = ({ fullScreen }: typeof initial) => {
          if (!fullScreen) {
            unlock?.();
            unlock = undefined;

            return;
          }

          if (unlock || dialog.parentElement?.closest("dialog.fullscreen")) return;
          const scrollY = window.scrollY;
          const { style } = document.body;
          const saved = style.cssText;
          Object.assign(style, {
            position: "fixed",
            top: `-${scrollY}px`,
            width: "100%",
            overflow: "hidden",
          });
          unlock = () => {
            style.cssText = saved;
            window.scrollTo({ top: scrollY, behavior: "instant" });
          };
        };

        // The first emission follows the page mounts, including initial plan positioning.
        yield* Stream.runForEach(changes, (args) => Effect.sync(() => sync(args))).pipe(Effect.forkScoped);
      }),
    ),
);

const Choice = UiSchema.TaggedEnum({ Kept: {}, Requested: {} });

const Recovery = Html.component({
  name: "Recovery",
  props: Schema.Struct({ loading: Schema.Boolean }),
  model: Schema.Boolean,
  message: Choice,
  events: UiSchema.TaggedEnum({ Confirmed: {} }),
});

const Banner = Recovery.make({
  init: () => false,
  update: {
    Kept: ($) => $.set(false),
    Requested: ($) => ($.model ? $.emit({ _tag: "Confirmed" }) : $.set(true)),
  },
  view: (h, confirm) =>
    h.div
      .class("save-conflict")
      .attr("role", "status")
      .children(
        h.p(
          confirm
            ? "Replace your unsaved edits with the latest saved version?"
            : "Your draft is still here. Load the latest version to review what changed.",
        ),
        h.div.class("meal-note-actions").children(
          confirm &&
            h.button
              .class("text-button")
              .disabled(h.props.loading)
              .on("click", Choice.Kept())
              .children("Keep editing"),
          h.button
            .class("secondary small-button")
            .disabled(h.props.loading)
            .on("click", Choice.Requested())
            .children(h.props.loading ? "Loading…" : confirm ? "Replace draft" : "Load latest"),
        ),
      ),
});

/** The outermost fullscreen dialog owns the scroll lock. Backdrop dismissal applies only to small dialogs. */
export function Dialog<M, C extends View.Input<M, unknown>, T extends View.Input<M, unknown> = undefined>(
  h: Html.H<M>,
  options: {
    title: string;
    close: M;
    fullScreen?: boolean;
    wide?: boolean;
    shareable?: boolean;
    recover?: M | undefined;
    loading?: boolean;
    timer?: T;
    children: C;
  },
) {
  const {
    title,
    close,
    fullScreen = false,
    wide = false,
    shareable = true,
    recover,
    loading = false,
    timer,
    children,
  } = options;

  return h.dialog
    .key(title)
    .modal(true)
    .attr("aria-label", title)
    .class(`modal${wide ? " wide" : ""}${fullScreen ? " fullscreen" : ""}`)
    .on("cancel", close)
    .onMount(lock({ fullScreen }).pipe(Mount.map(() => close)))
    .children(
      h.div.class("modal-heading").children(
        h.h2
          .attrs({ tabindex: fullScreen ? "-1" : undefined, autofocus: fullScreen ? "" : undefined })
          .children(title),
        timer && h.div.class("timer-slot").children(timer),
        shareable && ShareLink(h, { key: title }),
        h.button
          .class("icon-button")
          .attr("aria-label", "Close dialog")
          .on("click", close)
          .children(icon(h, "X", 20)),
      ),
      recover !== undefined && Banner(h, { props: { loading }, onEmit: { Confirmed: () => recover } }),
      children,
    );
}
