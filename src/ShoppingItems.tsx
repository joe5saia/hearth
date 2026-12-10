import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Schema } from "effect";
import { ArrowDown, ArrowUp, Check, ChevronDown, ExternalLink, GripVertical, Pencil, X } from "lucide-react";
import {
  compareAisles,
  displayAmount,
  PackageCountSchema,
  savedOrder,
  type GroceryItem,
  type ShoppingItem,
  type ShoppingOrder,
} from "./domain";
import "./shopping.css";

function MoveButtons({
  name,
  index,
  length,
  busy,
  move,
}: {
  name: string;
  index: number;
  length: number;
  busy: boolean;
  move: (direction: -1 | 1) => void;
}) {
  return (
    <div className="route-move">
      <button
        type="button"
        className="icon-button"
        aria-label={`Move ${name} up`}
        disabled={busy || index === 0}
        onClick={() => move(-1)}
      >
        <ArrowUp size={17} />
      </button>
      <button
        type="button"
        className="icon-button"
        aria-label={`Move ${name} down`}
        disabled={busy || index === length - 1}
        onClick={() => move(1)}
      >
        <ArrowDown size={17} />
      </button>
    </div>
  );
}

/** Renders one list as plan (remove, amounts) or shop (check off in place) rows; callers own writes. */
export function ShoppingItems({
  items,
  groceries,
  order,
  busy,
  shoppingMode,
  variant,
  arranging,
  checked,
  toggle,
  remove,
  saveAmount,
  saveOrder,
  renameAisle,
  edit,
  aislesOnly = false,
  details = true,
}: {
  items: readonly ShoppingItem[];
  groceries: readonly GroceryItem[];
  order: ShoppingOrder;
  busy: boolean;
  shoppingMode: boolean;
  variant: "plan" | "shop";
  arranging: boolean;
  checked: (item: ShoppingItem) => boolean;
  toggle: (item: ShoppingItem) => void;
  remove: (item: ShoppingItem) => void;
  saveAmount: (item: ShoppingItem, packages: number) => Promise<boolean>;
  saveOrder: (order: ShoppingOrder) => Promise<boolean>;
  renameAisle: (from: string, to: string) => Promise<boolean>;
  edit: (item: GroceryItem) => void;
  /** Arranges whole aisles only, each name above its controls, without help text, reset, or products. */
  aislesOnly?: boolean;
  /** Shows each row's disclosure of product links, Edit product, and (in Shop Mode) Remove. */
  details?: boolean;
}) {
  const [editingAisle, setEditingAisle] = useState<{ aisle: string; name: string } | null>(null);
  const [editingAmount, setEditingAmount] = useState<{ key: string; value: string } | null>(null);
  const [savingAmount, setSavingAmount] = useState(false);
  const amountTrigger = useRef<HTMLButtonElement | null>(null);

  const closeAmount = () => {
    setEditingAmount(null);
  };

  useEffect(() => {
    if (editingAmount === null) amountTrigger.current?.focus();
  }, [editingAmount]);

  const [dragging, setDragging] = useState<{
    id: string;
    aisle: string | null;
    startY: number;
    scrollY: number;
    height: number;
    source: number;
    middles: number[];
    initialOffsets: number[];
    moved: boolean;
    offset: number;
    target: number;
  } | null>(null);

  const dragRef = useRef(dragging);
  const pendingTouch = useRef<{ timer: number; x: number; y: number } | null>(null);
  const touchDragging = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  // Explicit gestures capture visual positions; rollback uses separate untransformed layout positions.
  const positions = useRef(new Map<Element, number>());
  const layoutPositions = useRef(new Map<Element, number>());
  const frame = useRef<number | null>(null);
  const isReordering = dragging !== null;
  const orderKey = JSON.stringify(order);
  const itemKeys = JSON.stringify(items.map((item) => item.key));
  const layoutOrder = useRef(orderKey);

  const capturePositions = () => {
    const root = rootRef.current;

    if (!root) return;
    const top = root.getBoundingClientRect().top;
    positions.current = new Map(
      [...root.querySelectorAll("[data-reorder-row], [data-reorder-aisle]")].map((row) => [
        row,
        row.getBoundingClientRect().top - top,
      ]),
    );
  };

  useLayoutEffect(() => {
    const root = rootRef.current;

    if (isReordering || !root) return;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const rows = [...root.querySelectorAll("[data-reorder-row], [data-reorder-aisle]")];

    const previous = positions.current.size
      ? positions.current
      : orderKey !== layoutOrder.current
        ? new Map(
            rows.flatMap((row) => {
              const top = layoutPositions.current.get(row);
              const parent = row.parentElement?.closest("[data-reorder-aisle]");
              const parentOffset = parent ? new DOMMatrixReadOnly(getComputedStyle(parent).transform).m42 : 0;

              return top === undefined
                ? []
                : [
                    [
                      row,
                      top + parentOffset + new DOMMatrixReadOnly(getComputedStyle(row).transform).m42,
                    ] as const,
                  ];
            }),
          )
        : new Map<Element, number>();

    positions.current = new Map();
    rows.forEach((row) => row.getAnimations().forEach((animation) => animation.cancel()));
    const top = root.getBoundingClientRect().top;
    layoutPositions.current = new Map(rows.map((row) => [row, row.getBoundingClientRect().top - top]));
    layoutOrder.current = orderKey;

    if (reducedMotion) return;
    rows.forEach((row) => {
      const top = previous.get(row);
      const parent = row.parentElement?.closest("[data-reorder-aisle]");
      const parentTop = parent ? previous.get(parent) : undefined;
      const parentLayoutTop = parent ? layoutPositions.current.get(parent) : undefined;
      const rowLayoutTop = layoutPositions.current.get(row);

      const parentOffset =
        parentTop === undefined || parentLayoutTop === undefined ? 0 : parentTop - parentLayoutTop;

      const offset = top === undefined || rowLayoutTop === undefined ? 0 : top - rowLayoutTop - parentOffset;

      if (Math.abs(offset) < 1) return;
      row.animate([{ transform: `translateY(${offset}px)` }, { transform: "translateY(0)" }], {
        duration: 220,
        easing: "cubic-bezier(0.2, 0, 0, 1)",
      });
    });
  }, [orderKey, isReordering]);

  useEffect(() => {
    const root = rootRef.current;

    if (!root) return;
    let width = root.offsetWidth;
    let height = root.offsetHeight;

    // Allow native scrolling until the hold activates; only an active touch drag owns movement.
    const touchMove = (event: TouchEvent) => {
      if (touchDragging.current && dragRef.current) event.preventDefault();
    };

    root.addEventListener("touchmove", touchMove, { passive: false });

    const observer = new ResizeObserver(() => {
      if (width === root.offsetWidth && height === root.offsetHeight) return;
      width = root.offsetWidth;
      height = root.offsetHeight;
      const rows = [...root.querySelectorAll("[data-reorder-row], [data-reorder-aisle]")];
      rows.forEach((row) => row.getAnimations().forEach((animation) => animation.cancel()));

      setDrag(null);
      const top = root.getBoundingClientRect().top;
      layoutPositions.current = new Map(
        rows.map((row) => [
          row,
          row.getBoundingClientRect().top - top - new DOMMatrixReadOnly(getComputedStyle(row).transform).m42,
        ]),
      );
    });

    observer.observe(root);

    return () => {
      observer.disconnect();
      root.removeEventListener("touchmove", touchMove);

      if (pendingTouch.current) window.clearTimeout(pendingTouch.current.timer);

      if (frame.current !== null) cancelAnimationFrame(frame.current);
    };
  }, []);

  useEffect(() => {
    setEditingAisle(null);
    setEditingAmount(null);
  }, [shoppingMode, arranging]);

  useLayoutEffect(() => {
    setDrag(null);
  }, [shoppingMode, arranging, itemKeys]);

  const setDrag = (drag: typeof dragging) => {
    if (pendingTouch.current) {
      window.clearTimeout(pendingTouch.current.timer);
      pendingTouch.current = null;
    }

    if (drag === null) touchDragging.current = false;

    if (frame.current !== null) {
      cancelAnimationFrame(frame.current);
      frame.current = null;
    }

    if (drag === null && dragRef.current !== null) capturePositions();
    dragRef.current = drag;
    setDragging(drag);
  };

  const rowStyle = (id: string | undefined, aisle: string | null | undefined, position: number) => {
    if (!dragging || dragging.aisle !== aisle) return undefined;

    if (dragging.id === id) return { transform: `translateY(${dragging.offset}px)` };

    if (!dragging.moved) return { transform: `translateY(${dragging.initialOffsets[position]}px)` };
    const source = dragging.source;

    const offset =
      position > source && position <= dragging.target
        ? -dragging.height
        : position < source && position >= dragging.target
          ? dragging.height
          : 0;

    return { transform: `translateY(${offset}px)` };
  };

  const aisles = [...new Set(groceries.map((item) => item.aisle))].sort(
    (a, b) => savedOrder(a, b, order.aisles) || compareAisles(a, b),
  );

  const catalog = [...groceries].sort(
    (a, b) =>
      savedOrder(JSON.stringify(["grocery", a.id]), JSON.stringify(["grocery", b.id]), order.items) ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id),
  );

  const aisleName = (aisle: string) => (aisle ? `Aisle ${aisle}` : "No aisle assigned");

  const moveAisle = (index: number, target: number) => {
    capturePositions();
    const next = [...aisles];
    const [aisle] = next.splice(index, 1);
    next.splice(target, 0, aisle);
    void saveOrder({ ...order, aisles: next });
  };

  const moveItem = (item: GroceryItem, neighbor: GroceryItem) => {
    capturePositions();
    const next = catalog.map((entry) => JSON.stringify(["grocery", entry.id]));
    const index = catalog.indexOf(item);
    const other = catalog.indexOf(neighbor);
    const [key] = next.splice(index, 1);
    next.splice(other, 0, key);
    void saveOrder({ ...order, items: next });
  };

  const dragHandle = (id: string, aisle: string | null, ids: readonly string[], position: number) => {
    const product = aisle === null ? undefined : groceries.find((item) => item.id === id);

    if (ids.length < 2 || (aisle !== null && !product)) return null;

    return (
      <button
        className="route-drag"
        aria-label={
          aisle === null ? `Drag ${aisleName(id)}` : `Drag ${product?.name} within ${aisleName(aisle)}`
        }
        disabled={busy || editingAisle !== null || editingAmount !== null}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          const handle = event.currentTarget;
          const { pointerId, pointerType, clientX, clientY } = event;

          const start = () => {
            const group = aisle === null ? rootRef.current : handle.closest("[data-reorder-group]");

            if (!group) return;
            touchDragging.current = pointerType === "touch";

            const rows = [
              ...group.querySelectorAll(aisle === null ? "[data-reorder-aisle]" : "[data-reorder-row]"),
            ];

            const visualRects = rows.map((row) => row.getBoundingClientRect());
            // Hand an in-flight settling animation to the pointer without jumping or competing transforms.
            rows.forEach((row) => row.getAnimations().forEach((animation) => animation.cancel()));
            const rects = rows.map((row) => row.getBoundingClientRect());
            const initialOffsets = rects.map((rect, index) => visualRects[index].top - rect.top);
            handle.setPointerCapture(pointerId);
            setDrag({
              id,
              aisle,
              startY: clientY,
              scrollY: window.scrollY,
              height:
                rects[position].height +
                (aisle === null ? parseFloat(getComputedStyle(rows[position]).marginTop) : 0),
              source: position,
              middles: rects.map((rect) => rect.top + rect.height / 2),
              initialOffsets,
              moved: false,
              offset: initialOffsets[position],
              target: position,
            });
          };

          if (pointerType === "touch") {
            pendingTouch.current = { timer: window.setTimeout(start, 250), x: clientX, y: clientY };
          } else {
            event.preventDefault();
            start();
          }
        }}
        onPointerMove={(event) => {
          const pending = pendingTouch.current;

          if (pending) {
            if (Math.hypot(event.clientX - pending.x, event.clientY - pending.y) > 8) setDrag(null);

            return;
          }

          const drag = dragRef.current;

          if (drag?.id !== id || drag.aisle !== aisle) return;

          let target = position;
          const scrollOffset = window.scrollY - drag.scrollY;
          drag.middles.forEach((middle, index) => {
            if (index === position) return;

            if (index > position && event.clientY + scrollOffset > middle) target = index;

            if (index < position && event.clientY + scrollOffset < middle) target = Math.min(target, index);
          });
          dragRef.current = {
            ...drag,
            moved: true,
            offset: drag.initialOffsets[position] + event.clientY - drag.startY + scrollOffset,
            target,
          };

          if (frame.current === null)
            frame.current = requestAnimationFrame(() => {
              frame.current = null;
              setDragging(dragRef.current);
            });
        }}
        onPointerUp={() => {
          const drag = dragRef.current;
          setDrag(null);

          if (drag?.id !== id || drag.aisle !== aisle || drag.target === position) return;

          if (aisle === null) moveAisle(position, drag.target);
          else {
            const item = groceries.find((entry) => entry.id === id);
            const neighbor = groceries.find((entry) => entry.id === ids[drag.target]);

            if (item && neighbor) moveItem(item, neighbor);
          }
        }}
        onPointerCancel={() => setDrag(null)}
        onLostPointerCapture={(event) => {
          // Touch initially captures the grip's SVG; transferring capture to its button is not cancellation.
          if (event.target === event.currentTarget) setDrag(null);
        }}
      >
        <GripVertical size={18} />
      </button>
    );
  };

  const groups = [...new Set(items.map((item) => item.grocery.aisle))];

  const row = (item: ShoppingItem, aisle: string | null, position: number, aisleItems: GroceryItem[]) => {
    const isDragging = dragging !== null && dragging.id === item.grocery.id;
    const packages = item.entry?.packages ?? 1;
    // Picked-up state belongs to Shop Mode; the plan view treats every listed row alike.
    const isChecked = variant === "shop" && checked(item);

    const isTarget =
      dragging !== null &&
      dragging.aisle === aisle &&
      !isDragging &&
      aisleItems[dragging.target]?.id === item.grocery.id;

    const reorderable = aisle !== null && aisleItems.length > 1;

    return (
      <div
        className={`purchase-row ${isChecked ? "checked" : ""}${details ? "" : " no-details"}${reorderable ? " has-drag" : ""}${isDragging ? " is-dragging" : ""}${isTarget ? " drop-target" : ""}`}
        data-reorder-row={aisle === null ? undefined : true}
        key={item.key}
        style={aisle === null ? undefined : rowStyle(item.grocery.id, aisle, position)}
      >
        {reorderable &&
          dragHandle(
            item.grocery.id,
            aisle,
            aisleItems.map((entry) => entry.id),
            position,
          )}
        <div className="shopping-item">
          {variant === "shop" ? (
            <>
              <input
                id={`shopping-check-${item.grocery.id}`}
                type="checkbox"
                checked={isChecked}
                disabled={busy || editingAmount !== null}
                aria-label={`Picked up ${item.name}`}
                onChange={() => toggle(item)}
              />
              <label className="custom-check" htmlFor={`shopping-check-${item.grocery.id}`}>
                <Check size={15} />
              </label>
            </>
          ) : (
            <button
              type="button"
              className="membership-button"
              aria-label={`Remove ${item.name} from this list`}
              disabled={busy || editingAmount !== null}
              onClick={() => remove(item)}
            >
              <X size={16} />
            </button>
          )}
          <span className="item-info">
            <span className="item-heading">
              {variant === "shop" ? (
                <label htmlFor={`shopping-check-${item.grocery.id}`}>
                  <strong>{item.name}</strong>
                </label>
              ) : (
                <strong>{item.name}</strong>
              )}
              <button
                className="purchase-amount"
                aria-label={`Edit amount for ${item.name}`}
                aria-expanded={editingAmount?.key === item.key}
                disabled={busy || isChecked || editingAmount !== null}
                onClick={(event) => {
                  amountTrigger.current = event.currentTarget;
                  setEditingAmount({ key: item.key, value: String(packages) });
                }}
              >
                {packages > 1 ? `${packages} × ` : ""}
                {displayAmount(item.grocery)}
                {!isChecked && <Pencil size={13} />}
              </button>
            </span>
            {item.entry?.sources.length ? (
              <small className="purchase-sources">
                {item.entry.sources.map((source) => source.title).join(" · ")}
              </small>
            ) : null}
          </span>
        </div>
        {editingAmount?.key === item.key && (
          <form
            className="purchase-amount-editor"
            onSubmit={async (event) => {
              event.preventDefault();
              const next = Number(editingAmount.value);

              if (busy || savingAmount || !Schema.is(PackageCountSchema)(next)) return;
              setSavingAmount(true);

              try {
                if (await saveAmount(item, next)) closeAmount();
              } finally {
                setSavingAmount(false);
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !busy && !savingAmount) {
                event.preventDefault();
                closeAmount();
              }
            }}
          >
            <label>
              Packages to buy
              <input
                type="number"
                min="1"
                max="1000000"
                step="1"
                required
                autoFocus
                aria-label={`Packages to buy for ${item.name}`}
                value={editingAmount.value}
                disabled={busy || savingAmount}
                onChange={(event) => setEditingAmount({ key: item.key, value: event.target.value })}
              />
            </label>
            <span className="field-hint">{displayAmount(item.grocery)} per package</span>
            <div>
              <button
                className="primary"
                disabled={busy || savingAmount || !Schema.is(PackageCountSchema)(Number(editingAmount.value))}
              >
                {savingAmount ? "Saving…" : "Save"}
              </button>
              <button
                type="button"
                className="secondary"
                disabled={busy || savingAmount}
                onClick={closeAmount}
              >
                Cancel
              </button>
            </div>
          </form>
        )}
        {details && (
          <details className="purchase-details">
            <summary aria-label={`Details for ${item.name}`}>
              <ChevronDown size={18} />
            </summary>
            <div className="purchase-links">
              {item.grocery.url && (
                <a href={item.grocery.url} target="_blank" rel="noreferrer">
                  Store product <ExternalLink size={13} />
                </a>
              )}
              <button
                className="text-button"
                disabled={editingAmount !== null}
                onClick={() => edit(item.grocery)}
              >
                <Pencil size={13} /> Edit product
              </button>
              {variant === "shop" && (
                <button className="text-button" disabled={busy} onClick={() => remove(item)}>
                  <X size={13} /> Remove from list
                </button>
              )}
            </div>
          </details>
        )}
      </div>
    );
  };

  return (
    <div ref={rootRef} className={dragging?.moved ? "is-reordering" : undefined}>
      {arranging && !shoppingMode ? (
        <div className={`route-editor${aislesOnly ? " aisles-only" : ""}`}>
          {!aislesOnly && (
            <>
              <p className="field-hint">
                Drag the handles to reorder aisles or products, or use the arrow buttons. Click an aisle name
                to rename it. Your whole store is shown, including items off your list. Changes save
                automatically.
              </p>
              <button
                className="text-button"
                disabled={busy || editingAisle !== null || (!order.aisles.length && !order.items.length)}
                onClick={() => {
                  capturePositions();
                  void saveOrder({ ...order, aisles: [], items: [] });
                }}
              >
                Reset to numeric / alphabetical order
              </button>
            </>
          )}
          {!catalog.length && <p>Add grocery items to arrange your store route.</p>}
          {aisles.map((aisle, index) => {
            const aisleItems = catalog.filter((item) => item.aisle === aisle);

            return (
              <section
                className={`route-aisle${dragging?.aisle === null && dragging.id === aisle ? " is-dragging" : ""}${dragging?.aisle === null && dragging.id !== aisle && aisles[dragging.target] === aisle ? " drop-target" : ""}`}
                data-reorder-aisle
                data-reorder-group
                key={aisle}
                style={rowStyle(aisle, null, index)}
                aria-label={`Arrange ${aisleName(aisle)}`}
              >
                <div className="aisle-heading">
                  {!aislesOnly && dragHandle(aisle, null, aisles, index)}
                  {editingAisle?.aisle === aisle ? (
                    <form
                      className="aisle-rename"
                      onSubmit={async (event) => {
                        event.preventDefault();

                        if (await renameAisle(aisle, editingAisle.name)) setEditingAisle(null);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Escape" && !busy) {
                          event.preventDefault();
                          setEditingAisle(null);
                        }
                      }}
                    >
                      <input
                        aria-label="Aisle name"
                        value={editingAisle.name}
                        maxLength={150}
                        required
                        autoFocus
                        disabled={busy}
                        onChange={(event) => setEditingAisle({ aisle, name: event.target.value })}
                      />
                      <button className="primary" disabled={busy || !editingAisle.name.trim()}>
                        Save
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        onClick={() => setEditingAisle(null)}
                      >
                        Cancel
                      </button>
                    </form>
                  ) : aislesOnly ? (
                    <h3 className="aisle-title">{aisleName(aisle)}</h3>
                  ) : (
                    <h3 className="aisle-title">
                      <button
                        className="aisle-name"
                        aria-label={`Rename ${aisleName(aisle)}`}
                        disabled={busy || editingAisle !== null || isReordering}
                        onClick={() => setEditingAisle({ aisle, name: aisle })}
                      >
                        {aisleName(aisle)} <Pencil size={14} />
                      </button>
                    </h3>
                  )}
                  {aislesOnly ? (
                    // The second line holds the controls: drag, rename, then up and down.
                    <div className="aisle-tools">
                      {dragHandle(aisle, null, aisles, index)}
                      {editingAisle?.aisle !== aisle && (
                        <button
                          className="icon-button"
                          aria-label={`Rename ${aisleName(aisle)}`}
                          disabled={busy || editingAisle !== null || isReordering}
                          onClick={() => setEditingAisle({ aisle, name: aisle })}
                        >
                          <Pencil size={17} />
                        </button>
                      )}
                      <MoveButtons
                        name={aisleName(aisle)}
                        index={index}
                        length={aisles.length}
                        busy={busy || editingAisle !== null}
                        move={(direction) => moveAisle(index, index + direction)}
                      />
                    </div>
                  ) : (
                    <MoveButtons
                      name={aisleName(aisle)}
                      index={index}
                      length={aisles.length}
                      busy={busy || editingAisle !== null}
                      move={(direction) => moveAisle(index, index + direction)}
                    />
                  )}
                </div>
                {!aislesOnly &&
                  aisleItems.map((item, position) => (
                    <div
                      className={`route-product${dragging?.aisle === aisle && dragging.id === item.id ? " is-dragging" : ""}${dragging?.aisle === aisle && dragging.id !== item.id && aisleItems[dragging.target]?.id === item.id ? " drop-target" : ""}`}
                      data-reorder-row
                      key={item.id}
                      style={rowStyle(item.id, aisle, position)}
                    >
                      {dragHandle(
                        item.id,
                        aisle,
                        aisleItems.map((entry) => entry.id),
                        position,
                      )}
                      <span>
                        {item.name}
                        <small>{displayAmount(item)} per package</small>
                      </span>
                      <MoveButtons
                        name={item.name}
                        index={position}
                        length={aisleItems.length}
                        busy={busy || editingAisle !== null}
                        move={(direction) => moveItem(item, aisleItems[position + direction])}
                      />
                    </div>
                  ))}
              </section>
            );
          })}
        </div>
      ) : (
        <div className="purchase-groups">
          {groups.map((aisle) => {
            const all = items.filter((item) => item.grocery.aisle === aisle);
            const aisleItems = all.map((item) => item.grocery);

            if (!all.length) return null;

            return (
              <section
                className="purchase-group"
                data-reorder-group
                key={aisle ?? "\u0000"}
                aria-label={aisleName(aisle)}
              >
                <div className="aisle-heading">
                  <h3>{aisleName(aisle)}</h3>
                  <span>
                    {variant === "plan" ? all.length : `${all.filter((item) => !checked(item)).length} left`}
                  </span>
                </div>
                {all.map((item, position) => row(item, aisle, position, aisleItems))}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
