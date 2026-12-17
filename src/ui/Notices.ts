import { Schema } from "effect";
import { UiSchema, View } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";
import { icon } from "../icons";
import { dispatch, Hearth } from "./Hearth";
import { Message } from "./Household";
import { Action } from "./State";

// Hearth shows one notice at a time: a confirmation, or the last shopping change with its Undo.
const id = "notice";

const Notice = Schema.Struct({ text: Schema.String, undo: Schema.Boolean });

const PosterMessage = UiSchema.TaggedEnum({ Changed: Notice.fields });

// Posts Hearth's current notice to the toast stack; a new notice replaces the shown one and restarts its timer.
const Poster = Html.component({
  name: "NoticePoster",
  model: Notice,
  message: PosterMessage,
  reads: {
    hearth: {
      provider: Hearth,
      onChange: ({ toast, undo }) =>
        PosterMessage.Changed(
          toast ? { text: toast, undo: false } : { text: undo?.message ?? "", undo: !!undo },
        ),
    },
  },
}).make({
  init: () => ({ text: "", undo: false }),
  update: ($, notice) =>
    notice.text === $.model.text && notice.undo === $.model.undo
      ? $.model
      : $.set({ text: notice.text, undo: notice.undo }).send(
          ToastProvider,
          notice.text
            ? {
                _tag: "RequestedAdd",
                toast: {
                  id,
                  // A description, not a title: the toast's text often matches a control's label, such as
                  // "Picked up Eggs", and a title would give the toast that same accessible name.
                  description: notice.text,
                  type: notice.undo ? "undo" : "status",
                  timeout: notice.undo ? 6000 : 3500,
                },
              }
            : { _tag: "RequestedClose", id },
        ),
  view: () => View.text(""),
});

const NoticesMessage = UiSchema.TaggedEnum({ Dismissed: {}, ClickedUndo: {} });

/** Hearth's confirmation and Undo toasts, drawn with the kit's toast stack; Hearth's Model owns which one shows. */
export const Notices = Html.component({
  name: "Notices",
  model: Schema.Null,
  message: NoticesMessage,
}).make({
  init: () => null,
  update: {
    Dismissed: ($) => $.send(Hearth, Message.DismissedNotice()),
    ClickedUndo: ($) => $.send(Hearth, dispatch(Action.Undid())),
  },
  view: (h) =>
    ToastProvider(h, {
      props: { topLayer: false, swipeDirections: ["down"] },
      onEmit: { Dismissed: () => NoticesMessage.Dismissed() },
      view: (toasts) =>
        toasts.viewport(h.div.class("toasts")).children(
          Poster(h, {}),
          toasts.toasts.map((toast) =>
            toasts.root({ element: h.div.class("toast"), toast }).children(
              icon(h, "Check", 17),
              toast.type === "undo"
                ? [
                    toasts
                      .description({ element: h.span.class("toast-message"), toast })
                      .children(toast.description ?? ""),
                    toasts
                      .action({ element: h.button.class("toast-undo"), toast })
                      .on("click", NoticesMessage.ClickedUndo())
                      .children("Undo"),
                  ]
                : toasts.description({ element: h.span, toast }).children(toast.description ?? ""),
            ),
          ),
        ),
    }),
});
