import { Effect, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { icon } from "../icons";
import { shareLocation, shareURL } from "../navigation";

const Message = UiSchema.TaggedEnum({ Clicked: {}, Reported: { text: Schema.String } });

class Share extends Command.Service<Share>()("Hearth/Share", { success: Message }) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      Effect.tryPromise(shareLocation).pipe(
        Effect.match({
          onSuccess: (result) =>
            Message.Reported({
              text: result === "shared" ? "Link shared" : result === "copied" ? "Link copied" : "",
            }),
          onFailure: () => {
            window.prompt("Copy this Hearth link (draft changes are not included):", shareURL());

            return Message.Reported({ text: "" });
          },
        }),
      ),
    ),
  );
}

/** The browser must receive the share request while the click still has user activation. */
export const ShareLink = Html.component({ name: "ShareLink", model: Schema.String, message: Message })
  .make({
    init: () => "",
    update: { Clicked: ($) => $.run(Share.make()), Reported: (_, { text }) => text },
    subscriptions: ({ model }) => [
      !!model &&
        Subscription.make("share", model, () =>
          Stream.fromEffect(Effect.as(Effect.sleep(3500), Message.Reported({ text: "" }))),
        ),
    ],
    view: (h, message) =>
      h.span.class("share-link").children(
        h.button
          .class("icon-button")
          .attrs({
            type: "button",
            "aria-label": "Share link",
            title: message || "Share or copy this location. Unsaved draft changes are not included.",
          })
          .on("click", Message.Clicked())
          .children(icon(h, message ? "Check" : "Share2", 18), " "),
        message && h.span.class("sr-only").attr("role", "status").children(message),
      ),
  })
  .pipe(Component.provide(Share.layer));
