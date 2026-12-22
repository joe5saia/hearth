import { Effect, Schema, Stream } from "effect";
import { Component, Mount } from "effect/ui";
import { Html } from "effect/ui/html";

// Deliver the move in the pointerup turn, before another grab or a navigation can see stale order.
export const ReorderList = Html.customElement({
  tag: "hearth-reorder",
  events: { reordered: Schema.Struct({ source: Schema.String, target: Schema.String }) },
});

type Drag = {
  pointer: number;
  handle: HTMLButtonElement;
  rows: HTMLElement[];
  startY: number;
  pointerY: number;
  scrollY: number;
  height: number;
  source: number;
  middles: number[];
  initialOffsets: number[];
  target: number;
};

const rowSelector = "[data-reorder-row], [data-reorder-aisle]";

function positions(root: HTMLElement, rows: HTMLElement[]) {
  const top = root.getBoundingClientRect().top;

  return new Map(rows.map((row) => [row, row.getBoundingClientRect().top - top]));
}

function cancelAnimations(rows: HTMLElement[]) {
  for (const row of rows) for (const animation of row.getAnimations()) animation.cancel();
}

// Only one kind of row is mounted at a time: individual products or whole aisles.
function settle(previous: Map<HTMLElement, number>, layout: Map<HTMLElement, number>) {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  for (const [row, top] of layout) {
    const offset = (previous.get(row) ?? top) - top;

    if (Math.abs(offset) < 1) continue;
    row.animate([{ transform: `translateY(${offset}px)` }, { transform: "translateY(0)" }], {
      duration: 220,
      easing: "cubic-bezier(0.2, 0, 0, 1)",
    });
  }
}

/** Owns pointer capture, scrolling and animation for the list's lifetime. Only completed moves leave the mount. */
export const Reorder = Mount.make(
  "ReorderList",
  {
    args: {
      keys: Schema.Array(Schema.String),
      order: Schema.String,
      mode: Schema.String,
      /** For a list in its own edit mode: a touch drags at once instead of after a hold, and scrolls at the edges. */
      direct: Schema.Boolean,
    },
    beforeCommit: true,
  },
  (root: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      const allRows = () => [...root.querySelectorAll<HTMLElement>(rowSelector)];
      let current = initial;
      let layout = positions(root, allRows());
      let drop: Map<HTMLElement, number> | undefined;
      let pending: { timer: number; pointer: number; x: number; y: number } | undefined;
      let drag: Drag | undefined;
      let frame: number | undefined;
      let touch = false;

      const clear = () => {
        if (pending) window.clearTimeout(pending.timer);
        pending = undefined;

        if (frame !== undefined) cancelAnimationFrame(frame);
        frame = undefined;
        touch = false;

        if (!drag) return;
        root.removeAttribute("class");

        for (const row of drag.rows) {
          row.classList.remove("is-dragging", "drop-target");

          if (!drop) row.style.removeProperty("transform");
          const rename = row.querySelector<HTMLButtonElement>(".aisle-tools > .icon-button");

          if (rename) rename.disabled = false;
        }

        drag = undefined;
      };

      const cancel = () => {
        const previous = drag && positions(root, drag.rows);
        clear();

        if (previous) {
          const rows = allRows();
          cancelAnimations(rows);
          layout = positions(root, rows);
          settle(previous, layout);
        }
      };

      const down = (event: PointerEvent) => {
        if (drop || !event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return;
        const handle = event.target.closest<HTMLButtonElement>(".route-drag");

        if (!handle || handle.disabled) return;
        const { pointerId, pointerType, clientX, clientY } = event;

        const start = () => {
          pending = undefined;
          const row = handle.closest<HTMLElement>(rowSelector);

          if (!row) return;
          const aisle = row.hasAttribute("data-reorder-aisle");
          const group = aisle ? root : row.closest("[data-reorder-group]");

          if (!group) return;
          const rows = [...group.querySelectorAll<HTMLElement>(rowSelector)];
          const source = rows.indexOf(row);
          // Hand an in-flight animation to the pointer at its visual position.
          const visual = rows.map((element) => element.getBoundingClientRect().top);
          cancelAnimations(rows);
          const rects = rows.map((element) => element.getBoundingClientRect());
          const initialOffsets = rects.map((rect, index) => visual[index] - rect.top);
          handle.setPointerCapture(pointerId);
          touch = pointerType === "touch";
          drag = {
            pointer: pointerId,
            handle,
            rows,
            source,
            target: source,
            initialOffsets,
            startY: clientY,
            pointerY: clientY,
            scrollY: window.scrollY,
            height: rects[source].height + (aisle ? parseFloat(getComputedStyle(row).marginTop) : 0),
            middles: rects.map((rect) => rect.top + rect.height / 2),
          };
          row.classList.add("is-dragging");
          rows.forEach((element, index) => {
            element.style.transform = `translateY(${initialOffsets[index]}px)`;
            const rename = element.querySelector<HTMLButtonElement>(".aisle-tools > .icon-button");

            if (rename) rename.disabled = true;
          });
        };

        if (pointerType === "touch" && !current.direct) {
          pending = { timer: window.setTimeout(start, 250), pointer: pointerId, x: clientX, y: clientY };
        } else {
          event.preventDefault();
          start();
        }
      };

      const move = (event: PointerEvent) => {
        if (pending && event.pointerId === pending.pointer) {
          if (Math.hypot(event.clientX - pending.x, event.clientY - pending.y) > 8) clear();

          return;
        }

        if (!drag || drag.pointer !== event.pointerId) return;
        drag.pointerY = event.clientY;
        track(drag);
      };

      const track = (active: Drag) => {
        const { source, middles, height, rows } = active;
        const y = active.pointerY + window.scrollY - active.scrollY;
        let target = source;
        middles.forEach((middle, index) => {
          if (index > source && y > middle) target = index;

          if (index < source && y < middle) target = Math.min(target, index);
        });
        active.target = target;

        if (frame !== undefined) cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => {
          frame = undefined;
          root.classList.add("is-reordering");
          rows.forEach((row, index) => {
            row.classList.toggle("drop-target", index !== source && index === target);

            const offset =
              index === source
                ? active.initialOffsets[source] + y - active.startY
                : index > source && index <= target
                  ? -height
                  : index < source && index >= target
                    ? height
                    : 0;

            row.style.transform = `translateY(${offset}px)`;
          });

          if (!current.direct) return;
          const past = Math.min(0, active.pointerY - 190) + Math.max(0, active.pointerY - innerHeight + 90);
          const before = window.scrollY;
          window.scrollBy({ top: past / 6, behavior: "instant" });

          if (window.scrollY !== before) track(active);
        });
      };

      const up = (event: PointerEvent) => {
        if (pending?.pointer === event.pointerId) clear();

        if (!drag || drag.pointer !== event.pointerId) return;

        if (drag.source === drag.target) return cancel();
        const rows = allRows();
        const source = current.keys[rows.indexOf(drag.rows[drag.source])];
        const target = current.keys[rows.indexOf(drag.rows[drag.target])];
        drop = positions(root, rows);
        clear();
        root.dispatchEvent(new CustomEvent("reordered", { detail: { source, target } }));
      };

      const lost = (event: PointerEvent) => {
        // Touch initially captures the grip's SVG. Transferring capture to the button is not cancellation.
        if (drag?.handle === event.target && drag.pointer === event.pointerId) cancel();
      };

      const touchMove = (event: TouchEvent) => {
        if (touch) event.preventDefault();
      };

      const listeners = new AbortController();
      const { signal } = listeners;
      root.addEventListener("pointerdown", down, { signal });
      root.addEventListener("pointermove", move, { signal });
      root.addEventListener("pointerup", up, { signal });
      root.addEventListener("pointercancel", cancel, { signal });
      root.addEventListener("lostpointercapture", lost, { signal });
      root.addEventListener("touchmove", touchMove, { signal, passive: false });

      let width = root.offsetWidth;
      let height = root.offsetHeight;

      const observer = new ResizeObserver(() => {
        if (width === root.offsetWidth && height === root.offsetHeight) return;
        width = root.offsetWidth;
        height = root.offsetHeight;
        clear();
        const rows = allRows();
        cancelAnimations(rows);
        layout = positions(root, rows);
      });

      observer.observe(root);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          listeners.abort();
          observer.disconnect();
          clear();
        }),
      );

      yield* Stream.runForEach(changes, (next) =>
        Effect.sync(() => {
          if (next === current) return;
          clear();
          const rows = allRows();

          if (drop) for (const row of drop.keys()) row.style.removeProperty("transform");

          // A rollback or arrow move starts at the previous layout plus any still-running animation.
          if (!drop && current.order !== next.order) {
            drop = new Map();

            for (const row of rows) {
              const top = layout.get(row);

              if (top !== undefined)
                drop.set(row, top + new DOMMatrixReadOnly(getComputedStyle(row).transform).m42);
            }
          }

          cancelAnimations(rows);
          layout = positions(root, rows);
          current = next;

          if (drop) settle(drop, layout);
          drop = undefined;
        }),
      );

      return Component.noop;
    }).pipe(Effect.scoped),
);
