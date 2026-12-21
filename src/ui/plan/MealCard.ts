import { Effect, Queue, Schema, Stream } from "effect";
import { Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { SavedMealSchema, quantity } from "../../domain";
import { icon } from "../../icons";
import { Photo } from "../Photo";
import { Action } from "../State";

const swipe = { offset: Schema.Number, dragging: Schema.Boolean };

const Message = UiSchema.TaggedEnum({
  Swiped: swipe,
  ToggledMenu: {},
  DismissedMenu: {},
  Opened: {},
  Edited: {},
  Removed: {},
});

const PositionActions = Mount.makeStream("PositionMealActions", {}, (panel: HTMLDivElement) =>
  Stream.callback<typeof Message.Type>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const root = panel.parentElement;
        const anchor = root?.querySelector<HTMLButtonElement>(".meal-actions-toggle");
        const controller = new AbortController();
        const { signal } = controller;

        if (!root || !anchor) return controller;

        // The native top layer escapes the calendar's mobile/tablet overflow clipping.
        panel.showPopover();
        const button = anchor.getBoundingClientRect();
        const box = panel.getBoundingClientRect();
        panel.style.left = `${Math.max(16, Math.min(button.right - box.width, innerWidth - box.width - 16))}px`;
        panel.style.top = `${Math.max(16, Math.min(button.bottom, innerHeight - box.height - 16))}px`;
        const close = () => Queue.offerUnsafe(queue, Message.DismissedMenu());
        window.addEventListener(
          "scroll",
          () => {
            // Chromium can deliver a queued scroll after activation without moving the anchor.
            const current = anchor.getBoundingClientRect();

            if (current.x !== button.x || current.y !== button.y) close();
          },
          { capture: true, signal },
        );
        window.addEventListener("resize", close, { signal });
        document.addEventListener(
          "pointerdown",
          (event) => {
            if (!(event.target instanceof Node && root.contains(event.target))) close();
          },
          { signal },
        );
        document.addEventListener(
          "keydown",
          (event) => {
            if (event.key !== "Escape") return;

            if (panel.contains(document.activeElement)) anchor.focus();
            close();
          },
          { signal },
        );
        panel.firstElementChild?.addEventListener("click", () => anchor.focus({ preventScroll: true }), {
          signal,
        });

        return controller;
      }),
      (controller) => Effect.sync(() => controller.abort()),
    ),
  ),
);

interface Gesture {
  id: number;
  x: number;
  y: number;
  start: number;
  offset: number;
  swiping: boolean;
  timer?: number;
}

const TrackGesture = Mount.makeStream("TrackMealGesture", {}, (card: HTMLButtonElement) =>
  Stream.callback<typeof Message.Type>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const controller = new AbortController();
        const { signal } = controller;
        let gesture: Gesture | undefined;
        let suppressClick = false;
        let heldPointer = false;
        let offset = 0;
        const send = (message: typeof Message.Type) => Queue.offerUnsafe(queue, message);

        const move = (next: number, dragging = false) => {
          offset = next;
          send(Message.Swiped({ offset, dragging }));
        };

        const cancel = () => {
          window.clearTimeout(gesture?.timer);
          gesture = undefined;
        };

        const dismiss = () => {
          if (!gesture && !offset) return;
          cancel();
          move(0);
        };

        document.addEventListener(
          "pointerdown",
          (event) => {
            heldPointer = false;

            if (!(event.target instanceof Node && card.parentElement?.contains(event.target))) dismiss();
          },
          { signal },
        );
        document.addEventListener(
          "keydown",
          (event) => {
            if (event.key === "Escape") dismiss();
          },
          { signal },
        );
        window.addEventListener("scroll", dismiss, { capture: true, signal });
        window.addEventListener("resize", dismiss, { signal });
        // A hold may retarget the compatibility click into the newly opened editor.
        document.addEventListener(
          "click",
          (event) => {
            if (!heldPointer || event.detail === 0) return;
            heldPointer = false;
            event.preventDefault();
            event.stopImmediatePropagation();
          },
          { capture: true, signal },
        );
        card.addEventListener("contextmenu", (event) => event.preventDefault(), { signal });
        card.addEventListener(
          "pointerdown",
          (event) => {
            suppressClick = false;

            if (event.pointerType === "mouse" || !event.isPrimary || card.disabled) return;
            cancel();
            send(Message.DismissedMenu());
            gesture = {
              id: event.pointerId,
              x: event.clientX,
              y: event.clientY,
              start: performance.now(),
              offset,
              swiping: false,
            };

            if (offset === 0)
              gesture.timer = window.setTimeout(() => {
                suppressClick = heldPointer = true;
                cancel();
                send(Message.Edited());
              }, 500);
            card.setPointerCapture(event.pointerId);
          },
          { signal },
        );
        card.addEventListener(
          "pointermove",
          (event) => {
            if (!gesture || gesture.id !== event.pointerId) return;
            const dx = event.clientX - gesture.x;
            const dy = event.clientY - gesture.y;

            if (!gesture.swiping) {
              if (Math.hypot(dx, dy) < 8) return;
              window.clearTimeout(gesture.timer);
              suppressClick = true;

              if (Math.abs(dy) >= Math.abs(dx)) return cancel();
              gesture.swiping = true;
            }

            move(Math.max(-88, Math.min(0, gesture.offset + dx)), true);
          },
          { signal },
        );
        card.addEventListener(
          "pointerup",
          (event) => {
            if (!gesture || gesture.id !== event.pointerId) return;

            if (gesture.swiping) {
              const dx = event.clientX - gesture.x;
              const velocity = dx / Math.max(1, performance.now() - gesture.start);
              const reveal = Math.abs(velocity) > 0.35 ? dx < 0 : gesture.offset + dx < -44;
              move(reveal ? -88 : 0);
            }

            cancel();
          },
          { signal },
        );
        card.addEventListener(
          "pointercancel",
          () => {
            move(gesture?.offset ?? 0);
            cancel();
            suppressClick = true;
          },
          { signal },
        );
        card.addEventListener(
          "lostpointercapture",
          () => {
            if (!gesture) return;
            move(gesture.offset);
            cancel();
          },
          { signal },
        );
        card.addEventListener(
          "click",
          (event) => {
            if (event.detail !== 0 && suppressClick) {
              suppressClick = false;
              event.stopImmediatePropagation();
            } else if (offset !== 0) {
              event.stopImmediatePropagation();
              move(0);
            }
          },
          { capture: true, signal },
        );

        return () => {
          cancel();
          controller.abort();
        };
      }),
      (dispose) => Effect.sync(dispose),
    ),
  ),
);

/** Each keyed card edits or deletes the planned snapshot, never the live recipe. */
export const MealCard = Html.component({
  name: "MealCard",
  props: Schema.Struct({ meal: SavedMealSchema, busy: Schema.Boolean }),
  model: Schema.Struct({ ...swipe, menu: Schema.Boolean }),
  message: Message,
  events: Action,
  restore: false,
}).make({
  init: () => ({ offset: 0, dragging: false, menu: false }),
  update: ($, message) => {
    const { meal } = $.props;
    const { recipe } = meal;

    switch (message._tag) {
      case "Swiped":
        return $.evolve({ offset: message.offset, dragging: message.dragging });
      case "ToggledMenu":
        return $.evolve({ menu: !$.model.menu });
      case "DismissedMenu":
        return $.evolve({ menu: false });
      case "Removed":
        return $.evolve({ menu: false }).emit(
          Action.DeletedMeal({ id: meal.id, expectedRevision: meal.revision, close: false }),
        );
      case "Edited":
        return $.evolve({ menu: false }).emit(
          Action.Opened({
            modal: recipe
              ? { kind: "editor", recipe, meal, expectedRevision: meal.revision }
              : { kind: "meal", meal },
          }),
        );
      case "Opened":
        return $.emit(
          Action.Opened({ modal: recipe ? { kind: "recipe", recipe, meal } : { kind: "meal", meal } }),
        );
    }
  },
  view: (h, { offset, dragging, menu }) => {
    const { meal, busy } = h.props;
    const { recipe, slot, note, scale } = meal;
    const title = recipe?.title ?? note;

    return h.div.class("meal-card-row", menu && "actions-open", offset !== 0 && "is-revealed").children(
      h.button
        .class("meal-swipe-delete")
        .attrs({
          type: "button",
          "aria-label": `Delete meal ${title}`,
          hidden: offset === 0 ? "" : undefined,
          tabindex: offset === -88 ? "0" : "-1",
        })
        .disabled(busy)
        .on("click", Message.Removed())
        .children(icon(h, "Trash2", 20), " Delete"),
      h.button
        .attr("type", "button")
        .class("meal-card", !recipe && "note-only-card", dragging && "is-swiping")
        .style({ transform: `translateX(${offset}px)` })
        .disabled(busy)
        .onMount(TrackGesture())
        .on("click", Message.Opened())
        .children(
          recipe &&
            h.div
              .class("meal-photo")
              .children(
                Photo(h, { key: meal.id, recipe, sizes: "(min-width: 1401px) 260px, 180px" }),
                h.span.class("meal-slot").children(slot),
              ),
          h.div
            .class("meal-content")
            .children(
              !recipe && h.p.class("meal-meta").children(`${slot} · Note`),
              h.h3(title),
              recipe &&
                h.div
                  .class("meal-meta")
                  .children(
                    icon(h, "Users", 12),
                    ` ${quantity(recipe.servings * scale)} servings `,
                    scale !== 1 && h.span(`${quantity(scale)}×`),
                  ),
            ),
          recipe && note && h.p.class("meal-note").children(note),
        ),
      h.button
        .class("meal-actions-toggle icon-button")
        .attrs({
          type: "button",
          "aria-label": `Actions for meal ${title}`,
          "aria-expanded": `${menu}`,
          hidden: offset !== 0 ? "" : undefined,
        })
        .disabled(busy)
        .on("click", Message.ToggledMenu())
        .children(icon(h, "MoreHorizontal", 20)),
      menu &&
        h.div
          .class("meal-actions")
          .attrs({ popover: "manual", "aria-label": `Meal actions for ${title}` })
          .onMount(PositionActions())
          .children(
            h.button
              .attr("type", "button")
              .disabled(busy)
              .on("click", Message.Edited())
              .children(icon(h, "Pencil", 16), " Edit meal"),
            h.button
              .attr("type", "button")
              .class("danger")
              .disabled(busy)
              .on("click", Message.Removed())
              .children(icon(h, "Trash2", 16), " Delete meal"),
          ),
    );
  },
});
