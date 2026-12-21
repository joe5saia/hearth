import { Effect, Schema, Stream } from "effect";
import { Mount, UiSchema, View } from "effect/ui";
import { Html } from "effect/ui/html";
import { Dialog as KitDialog } from "effect/ui/kit";
import { icon } from "../icons";
import { dispatch, Hearth } from "./Hearth";
import { Action } from "./State";
import { ShareLink } from "./ShareLink";

/**
 * Holds the page still under a fullscreen dialog by fixing the body at its scroll offset, which iOS Safari needs.
 * The first change arrives after the page mounts, including the plan's initial positioning, so the offset it saves
 * is the one the page settles on. The outermost fullscreen dialog owns the lock.
 */
const lock = Mount.makeStream(
  "FullScreenLock",
  { args: { fullScreen: Schema.Boolean } },
  (heading: HTMLElement, _initial, changes) =>
    Stream.callback<never>(
      Effect.fnUntraced(function* () {
        let unlock: (() => void) | undefined;
        yield* Effect.addFinalizer(() => Effect.sync(() => unlock?.()));

        const sync = (fullScreen: boolean) => {
          if (!fullScreen) {
            unlock?.();
            unlock = undefined;

            return;
          }

          const popup = heading.closest(".modal");

          if (unlock || popup?.parentElement?.closest(".modal.fullscreen")) return;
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

        yield* Stream.runForEach(changes, ({ fullScreen }) => Effect.sync(() => sync(fullScreen))).pipe(
          Effect.forkScoped,
        );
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

// The page's Retry button is outside the focus trap. Keep the same read-only recovery in the dialog.
const RetryRead = Html.component({
  name: "RetryRead",
  reads: { hearth: Hearth },
  model: Schema.Null,
  message: Action.cases.Retried,
}).make({
  init: () => null,
  update: ($, action) => $.send(Hearth, dispatch(action)),
  view: (h) =>
    h.reads.hearth.retryRead
      ? h.div
          .class("save-conflict")
          .attr("role", "alert")
          .children(
            h.p(h.reads.hearth.retryRead),
            h.button
              .class("secondary small-button")
              .attr("type", "button")
              .on("click", Action.Retried())
              .children("Retry"),
          )
      : h.text(""),
});

/** The kit owns focus, Escape and nesting. Pressing outside closes only small dialogs. */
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

  return KitDialog(h, {
    key: title,
    // Hearth draws a dialog only while it is open, and every nested one keeps its own backdrop. Focus stays
    // inside; a small dialog leaves the page's scroll alone, and a fullscreen one holds it with `lock`.
    props: {
      open: true,
      modal: "trap-focus",
      disablePointerDismissal: fullScreen,
      forceRenderBackdrop: true,
    },
    onEmit: { RequestedOpen: () => undefined, RequestedClose: () => close, Settled: () => undefined },
    view: (dialog) =>
      dialog.portal(h.div)?.children(
        // Changing layout must not move the popup to another child slot and remount its draft.
        dialog.backdrop(h.div.class("modal-backdrop").attr("hidden", fullScreen ? "" : undefined)),
        dialog
          .popup(
            h.div
              .key("popup")
              .attr("aria-label", title)
              .class(`modal${wide ? " wide" : ""}${fullScreen ? " fullscreen" : ""}`),
          )
          .children(
            h.div
              .class("modal-heading")
              .onMount(lock({ fullScreen }))
              .children(
                fullScreen
                  ? dialog.initialFocus(dialog.title(h.h2).attr("tabindex", "-1")).children(title)
                  : dialog.title(h.h2).children(title),
                timer && h.div.class("timer-slot").children(timer),
                shareable && ShareLink(h, { key: title }),
                dialog
                  .close(h.button.class("icon-button").attr("aria-label", "Close dialog"))
                  .children(icon(h, "X", 20)),
              ),
            recover !== undefined && Banner(h, { props: { loading }, onEmit: { Confirmed: () => recover } }),
            RetryRead(h, {}),
            children,
          ),
        // Open is always true here, so the portal is always drawn.
      ) ?? View.text(""),
  });
}
