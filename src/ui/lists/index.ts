import { Effect, Schema, Stream } from "effect";
import { Component, Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { dateKey, DateSchema, ShoppingListSchema, type ShoppingList } from "../../domain";
import { icon } from "../../icons";
import { Action, type Builder, currentList, OperationId, State } from "../State";
import { DismissDisclosure } from "../Disclosure";
import { listName, textRuns } from "./format";

export { ShoppingRecipeForm } from "./ShoppingRecipeForm";

function groupedLists(lists: readonly ShoppingList[]) {
  const today = dateKey(new Date());
  const sorted = [...lists].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));

  return {
    upcoming: sorted.filter((list) => list.date >= today),
    earlier: sorted.filter((list) => list.date < today).reverse(),
  };
}

// Leave open uncontrolled for DismissDisclosure. Focus the summary before the dialog opens, so it gets focus back.
const CloseMenu = Mount.make(
  "CloseListSwitcher",
  { beforeCommit: true, args: { sequence: Schema.Number, focus: Schema.Boolean } },
  (summary: HTMLElement, _, changes) =>
    Stream.runForEach(changes, ({ sequence, focus }) =>
      Effect.sync(() => {
        const menu = summary.closest("details");

        if (!sequence || !menu) return;
        menu.open = false;

        if (focus) summary.focus();
      }),
    ).pipe(Effect.as(Component.noop)),
);

const Switch = UiSchema.TaggedEnum({
  Chose: { action: Action },
  ChangedDate: { date: Schema.String },
  Submitted: { id: Schema.String },
  Completed: { ok: Schema.Boolean },
});

const Switcher = Html.component({
  name: "ListSwitcher",
  props: Schema.Struct({
    current: ShoppingListSchema,
    data: State.fields.data,
    busy: Schema.Boolean,
    result: State.fields.result,
  }),
  message: Switch,
  events: Action,
  restore: false,
  model: Schema.Struct({
    date: Schema.String,
    pending: Schema.NullOr(OperationId),
    sequence: Schema.Number,
    focus: Schema.Boolean,
  }),
}).make({
  init: () => ({ date: dateKey(new Date()), pending: null, sequence: 0, focus: false }),
  onPropsChange: ({ result }, previous) =>
    result?.action === "SubmittedList" && result.operationId !== previous.result?.operationId
      ? Switch.Completed({ ok: result.ok })
      : undefined,
  update: {
    Chose: ($, { action }) => $.evolve({ sequence: (n) => n + 1, focus: true }).emit(action),
    ChangedDate: ($, { date }) => $.evolve({ date }),
    Submitted: ($, { id }) => {
      const operationId = crypto.randomUUID();

      return $.evolve({ pending: operationId }).emit(
        Action.SubmittedList({ operationId, list: { id, date: $.model.date, label: "", revision: null } }),
      );
    },
    Completed: ($, { ok }) => {
      if ($.model.pending !== $.props.result?.operationId) return $.model;

      return ok
        ? $.evolve({ pending: null, sequence: (n) => n + 1, focus: false, date: dateKey(new Date()) })
        : $.evolve({ pending: null });
    },
  },
  view: (h, { date, sequence, focus }) => {
    const { data, current, busy } = h.props;
    const { upcoming, earlier } = groupedLists(data.shoppingLists);
    const nearby = [...upcoming, ...earlier].slice(0, 6);
    const shown = nearby.some((list) => list.id === current.id) ? nearby : [current, ...nearby.slice(0, 5)];
    const count = (list: ShoppingList) => data.shoppingItems.filter((item) => item.listId === list.id).length;
    const disabled = busy || !Schema.is(DateSchema)(date);

    return h.details
      .class("list-switcher")
      .onMount(DismissDisclosure())
      .children(
        h.summary
          .onMount(CloseMenu({ sequence, focus }))
          .attr("aria-label", `Shopping list: ${listName(current)}. Switch or create a list`)
          .children(
            h.strong(listName(current)),
            textRuns(
              h.span.class("muted small"),
              count(current),
              " ",
              count(current) === 1 ? "item" : "items",
            ),
            icon(h, "ChevronDown", 16),
          ),
        h.div.class("list-switcher-menu").children(
          h.ul.attr("aria-label", "Shopping lists").children(
            shown.map((list) =>
              h.li.key(list.id).children(
                h.button
                  .attrs({ type: "button", "aria-current": list.id === current.id ? "true" : undefined })
                  .on("click", Switch.Chose({ action: Action.ChangedRoute({ patch: { list: list.id } }) }))
                  .children(
                    h.span(listName(list)),
                    h.span.class("muted small").children(String(count(list))),
                    list.id === current.id && icon(h, "Check", 15),
                  ),
              ),
            ),
          ),
          h.form
            .class("list-switcher-new")
            .on("submit", () => (disabled ? undefined : Switch.Submitted({ id: crypto.randomUUID() })))
            .children(
              h.label(
                h.span.class("sr-only").children("New list date"),
                h.input
                  .attrs({ type: "date", required: "" })
                  .value(date)
                  .disabled(busy)
                  .on("input", ({ value }) => Switch.ChangedDate({ date: value })),
              ),
              h.button
                .class("primary")
                .disabled(disabled)
                .children(icon(h, "Plus", 15), " New list"),
            ),
          h.button
            .attr("type", "button")
            .class("list-switcher-manage")
            .on("click", Switch.Chose({ action: Action.Opened({ modal: { kind: "shopping-lists" } }) }))
            .children(icon(h, "CalendarDays", 15), " All lists…"),
        ),
      );
  },
});

/** Shows up to six nearby lists, always including the selected one. */
export function ListSwitcher(h: Builder, state: State) {
  const current = currentList(state);
  const busy = state.busy || state.shoppingPending > 0;

  if (!current) return h.text("");

  return Switcher(h, {
    props: { current, busy, data: state.data, result: state.result },
    onEmit: (action) => action,
  });
}

const Draft = Schema.Struct({ date: Schema.String, label: Schema.String });

const Lists = UiSchema.TaggedEnum({
  StartedEdit: { list: ShoppingListSchema },
  CanceledEdit: {},
  RequestedDelete: {},
  KeptList: {},
  ChangedDraft: { editing: Schema.Boolean, field: Schema.Literals(["date", "label"]), value: Schema.String },
  Requested: { action: Action },
  Completed: {},
});

const Manager = Html.component({
  name: "ShoppingLists",
  props: State,
  message: Lists,
  events: Action,
  restore: false,
  model: Schema.Struct({
    create: Draft,
    edit: Schema.NullOr(Schema.Struct({ list: ShoppingListSchema, draft: Draft, deleting: Schema.Boolean })),
    pending: Schema.NullOr(Schema.Struct({ operationId: OperationId, creating: Schema.Boolean })),
  }),
}).make({
  init: () => ({ create: { date: dateKey(new Date()), label: "" }, edit: null, pending: null }),
  onPropsChange: ({ result }, previous) =>
    result &&
    result.operationId !== previous.result?.operationId &&
    (result.action === "SubmittedList" || result.action === "DeletedList")
      ? Lists.Completed()
      : undefined,
  update: {
    StartedEdit: ($, { list }) =>
      $.evolve({ edit: { list, draft: { date: list.date, label: list.label }, deleting: false } }),
    CanceledEdit: ($) => $.evolve({ edit: null }),
    RequestedDelete: ($) => $.evolve({ edit: (edit) => edit && { ...edit, deleting: true } }),
    KeptList: ($) => $.evolve({ edit: (edit) => edit && { ...edit, deleting: false } }),
    ChangedDraft: ($, { editing, field, value }) =>
      editing
        ? $.evolve({ edit: (edit) => edit && { ...edit, draft: { ...edit.draft, [field]: value } } })
        : $.evolve({ create: (draft) => ({ ...draft, [field]: value }) }),
    Requested: ($, { action }) => {
      if (action._tag !== "SubmittedList" && action._tag !== "DeletedList") return $.emit(action);
      const creating = action._tag === "SubmittedList" && action.list.revision === null;

      return $.evolve({ pending: { operationId: action.operationId, creating } }).emit(action);
    },
    Completed: ($) => {
      const { pending } = $.model;
      const { result } = $.props;

      if (!pending || pending.operationId !== result?.operationId) return $.model;

      if (!result.ok) return $.evolve({ pending: null });

      return pending.creating
        ? $.evolve({ pending: null, create: { date: dateKey(new Date()), label: "" } })
        : $.evolve({ pending: null, edit: null });
    },
  },
  view: (h, { create, edit }) => {
    const {
      data: { shoppingLists, shoppingItems },
      error,
    } = h.props;

    const selected = currentList(h.props);
    const busy = h.props.busy || h.props.shoppingPending > 0;

    // Keep the editor mounted across a rename, move or deletion without adopting a newer guard.
    const visible = edit
      ? [...shoppingLists.filter((list) => list.id !== edit.list.id), edit.list]
      : shoppingLists;

    const { upcoming, earlier } = groupedLists(visible);

    const form = (draft: typeof Draft.Type, list?: ShoppingList) => {
      const editing = !!list;
      const label = draft.label.trim();
      const disabled = busy || !Schema.is(DateSchema)(draft.date) || label.length > 100;

      return h.form
        .class("shopping-list-form")
        .on("submit", () =>
          disabled
            ? undefined
            : Lists.Requested({
                action: Action.SubmittedList({
                  operationId: crypto.randomUUID(),
                  list: { ...(list ?? { id: crypto.randomUUID(), revision: null }), date: draft.date, label },
                }),
              }),
        )
        .children(
          h.label(
            "Date",
            h.input
              .attrs({ type: "date", required: "" })
              .value(draft.date)
              .disabled(busy)
              .on("input", ({ value }) => Lists.ChangedDraft({ editing, field: "date", value })),
          ),
          h.label(
            "Label ",
            h.span.class("muted small").children("(optional)"),
            h.input
              .attrs({ maxlength: "100", placeholder: "e.g. Top-up" })
              .value(draft.label)
              .disabled(busy)
              .on("input", ({ value }) => Lists.ChangedDraft({ editing, field: "label", value })),
          ),
          h.div.class("shopping-list-form-actions").children(
            h.button
              .class("primary")
              .disabled(disabled)
              .children(editing ? "Save" : "Create list"),
            editing &&
              h.button
                .attr("type", "button")
                .class("secondary")
                .disabled(busy)
                .on("click", Lists.CanceledEdit())
                .children("Cancel"),
            editing &&
              h.button
                .attr("type", "button")
                .class("danger")
                .disabled(busy)
                .on("click", Lists.RequestedDelete())
                .children(icon(h, "Trash2", 15), " Delete list"),
          ),
        );
    };

    const card = (list: ShoppingList) => {
      const entries = shoppingItems.filter((item) => item.listId === list.id);
      const checked = entries.filter((item) => item.checked).length;
      const count = `${entries.length} ${entries.length === 1 ? "item" : "items"}`;
      const current = selected?.id === list.id;
      const name = listName(list);

      if (edit?.list.id === list.id)
        return h.li
          .key(list.id)
          .class("shopping-list-card editing")
          .children(
            edit.deleting
              ? h.div
                  .class("shopping-list-delete")
                  .attrs({ role: "group", "aria-label": `Delete ${name}` })
                  .children(
                    textRuns(
                      h.p,
                      "Delete the ",
                      name,
                      " list and its ",
                      entries.length,
                      " ",
                      entries.length === 1 ? "item" : "items",
                      "? Groceries stay in your catalog. This cannot be undone.",
                    ),
                    h.button
                      .attr("type", "button")
                      .class("danger")
                      .disabled(busy)
                      .on("click", () =>
                        Lists.Requested({
                          action: Action.DeletedList({ list: edit.list, operationId: crypto.randomUUID() }),
                        }),
                      )
                      .children("Delete list"),
                    h.button
                      .attr("type", "button")
                      .class("secondary")
                      .disabled(busy)
                      .on("click", Lists.KeptList())
                      .children("Keep it"),
                  )
              : form(edit.draft, edit.list),
          );

      const unchecked = entries
        .filter(
          (item) =>
            !item.checked &&
            !shoppingItems.some(
              (other) => other.listId === selected?.id && other.groceryId === item.groceryId,
            ),
        )
        .map((item) => item.groceryId);

      return h.li
        .key(list.id)
        .class("shopping-list-card", current && "current")
        .children(
          h.button
            .class("shopping-list-open")
            .attrs({ type: "button", "aria-current": current ? "true" : undefined })
            .on("click", Lists.Requested({ action: Action.OpenedList({ id: list.id }) }))
            .children(
              h.span(
                h.strong(name),
                h.span
                  .class("muted small")
                  .children(entries.length ? `${count} · ${checked} checked` : "No items yet"),
              ),
              entries.length > 0 &&
                h.span
                  .class("shopping-list-progress")
                  .attr("aria-hidden", "true")
                  .children(h.i.style({ width: `${(checked / entries.length) * 100}%` })),
              icon(h, "ArrowRight", 16),
            ),
          h.div.class("shopping-list-card-actions").children(
            h.button
              .class("text-button")
              .attrs({ type: "button", "aria-label": `Edit ${name}` })
              .disabled(busy)
              .on("click", Lists.StartedEdit({ list }))
              .children(icon(h, "Pencil", 13), " Edit"),
            selected &&
              !current &&
              unchecked.length > 0 &&
              textRuns(
                h.button
                  .class("text-button")
                  .attr("type", "button")
                  .disabled(busy)
                  .on(
                    "click",
                    Lists.Requested({ action: Action.CarriedOver({ from: list, groceryIds: unchecked }) }),
                  )
                  .children(icon(h, "Plus", 13)),
                " Add ",
                unchecked.length,
                " unchecked to ",
                listName(selected),
              ),
          ),
        );
    };

    const section = (title: string, lists: ShoppingList[]) => {
      const id = `${title.toLowerCase()}-shopping-lists`;

      return (
        lists.length > 0 &&
        h.section
          .key(id)
          .attr("aria-labelledby", id)
          .children(
            h.h3.attr("id", id).children(title),
            h.ul.class("shopping-list-cards").children(lists.map(card)),
          )
      );
    };

    return h.div
      .class("modal-form shopping-lists")
      .children(
        h.section
          .attr("aria-labelledby", "new-shopping-list")
          .children(h.h3.attr("id", "new-shopping-list").children("New list"), form(create)),
        error && h.p.attr("role", "alert").class("form-error").children(error),
        section("Upcoming", upcoming),
        section("Earlier", earlier),
        !visible.length &&
          h.p.class("muted").children("No shopping lists yet. Create one for your next shop."),
      );
  },
});

/** Renders the manager inside the caller's dialog; writes and list navigation belong to Hearth. */
export function ShoppingLists(h: Builder, state: State) {
  return Manager(h, { props: state, onEmit: (action) => action });
}
