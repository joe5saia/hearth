import { Effect, Queue, Schema, Stream } from "effect";
import { Component, Mount, UiSchema, UiStruct } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { GroceryItemSchema, units, UnitSchema } from "../../domain";
import { icon } from "../../icons";

const Draft = Schema.toEncoded(GroceryItemSchema);

const Events = UiSchema.TaggedEnum({ Submitted: { item: Draft }, Cancelled: {}, Removed: {} });

const Message = UiSchema.TaggedEnum({
  ChangedName: { name: Schema.String },
  ChangedUrl: { url: Schema.String },
  ChangedUnit: { unit: UnitSchema },
  OpenedAisles: {},
  ClosedAisles: {},
  EscapedAisles: {},
  ChangedAisle: { aisle: Schema.String },
  HighlightedAisle: { aisle: Schema.NullOr(Schema.String) },
  SelectedAisle: { aisle: Schema.String, create: Schema.Boolean },
  FocusedAmount: {},
  OpenedAmounts: {},
  ClosedAmounts: {},
  EscapedAmounts: {},
  ChangedAmount: { amount: Schema.String },
  HighlightedAmount: { value: Schema.Number },
  SelectedAmount: { value: Schema.Number },
  AddedAlias: {},
  EditedAlias: { index: Schema.Number },
  ChangedAlias: { index: Schema.Number, value: Schema.String },
  FinishedAlias: { index: Schema.Number },
  BlurredAlias: {},
  RemovedAlias: { index: Schema.Number },
  SubmittedForm: {},
  ClickedCancel: {},
  ClickedRemove: {},
});

const Model = Schema.Struct({
  draft: Draft,
  editingAlias: Schema.NullOr(Schema.Number),
  amount: Schema.String,
  amountOpen: Schema.Boolean,
  activeAmount: Schema.NullOr(Schema.Number),
  aislesOpen: Schema.Boolean,
  activeAisle: Schema.NullOr(Schema.String),
  aisleMessage: Schema.String,
  failure: Schema.String,
});

const AisleInput = Html.ref("AisleInput", "input");

const AmountInput = Html.ref("AmountInput", "input");

const AliasInput = Html.ref("AliasInput", "input");

const AliasButton = Html.ref("AliasButton", "button");

// The aisle list isn't positioned. Use viewport-relative bounds for both lists so revealing
// the next option scrolls just the list, even inside a scrolling fullscreen dialog.
const RevealOption = Mount.make(
  "RevealGroceryOption",
  { args: { index: Schema.Number } },
  (list: HTMLDivElement, _, changes) =>
    Stream.runForEach(changes, ({ index }) =>
      Effect.sync(() => {
        const option = list.children.item(index);

        if (!option) return;
        const top = list.getBoundingClientRect().top + list.clientTop;
        const bottom = top + list.clientHeight;
        const bounds = option.getBoundingClientRect();

        if (bounds.top < top) list.scrollTop += bounds.top - top;
        else if (bounds.bottom > bottom) list.scrollTop += bounds.bottom - bottom;
      }),
    ).pipe(Effect.as(Component.noop)),
);

// A blur during a press must not recenter the dialog under the pointer. Observe the whole
// form here because the host dispatches a click to its innermost handler only.
const WatchPickerDismissal = Mount.makeStream("WatchPickerDismissal", {}, (form: HTMLFormElement) =>
  Stream.callback<typeof Message.Type>(
    Effect.fnUntraced(function* (queue) {
      const controller = new AbortController();
      const { signal } = controller;
      const picker = form.querySelector(".aisle-picker");
      let pressing = false;
      let timer: number | undefined;

      function release() {
        window.removeEventListener("pointerup", release, true);
        window.removeEventListener("pointercancel", release, true);
        timer = window.setTimeout(() => {
          pressing = false;

          if (!picker?.contains(document.activeElement)) Queue.offerUnsafe(queue, Message.ClosedAisles());
        });
      }

      form.addEventListener(
        "pointerdown",
        () => {
          window.clearTimeout(timer);
          pressing = true;
          window.addEventListener("pointerup", release, { capture: true, signal });
          window.addEventListener("pointercancel", release, { capture: true, signal });
        },
        { signal },
      );
      picker?.addEventListener(
        "focusout",
        (event) => {
          if (
            !pressing &&
            event instanceof FocusEvent &&
            !picker.contains(event.relatedTarget instanceof Node ? event.relatedTarget : null)
          ) {
            Queue.offerUnsafe(queue, Message.ClosedAisles());
          }
        },
        { signal },
      );
      form.addEventListener(
        "click",
        (event) => {
          if (event.target instanceof Element && !event.target.closest(".quantity-picker")) {
            Queue.offerUnsafe(queue, Message.ClosedAmounts());
          }
        },
        { signal },
      );
      form.querySelector(".quantity-picker")?.addEventListener(
        "keydown",
        (event) => {
          if (event instanceof KeyboardEvent && event.key === "Tab") {
            Queue.offerUnsafe(queue, Message.ClosedAmounts());
          }
        },
        { signal },
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          controller.abort();
          window.clearTimeout(timer);
        }),
      );
    }),
  ).pipe(
    // A subsequent click or keystroke can reopen the picker before the queued dismissal runs.
    Stream.filter(({ _tag }) => {
      const selector = _tag === "ClosedAmounts" ? ".quantity-picker" : ".aisle-picker";

      return !form.querySelector(selector)?.contains(document.activeElement);
    }),
  ),
);

const clampAmount = (amount: number) => Math.max(1, Math.min(1000, amount));

/** Seed the draft once per editor key. The caller handles writes, errors and closing after success. */
export const GroceryForm = Html.component({
  name: "GroceryForm",
  restore: false,
  props: Schema.Struct({
    item: Draft,
    aisles: Schema.Array(Schema.String),
    busy: Schema.Boolean,
    error: Schema.String,
    removable: Schema.Boolean,
  }),
  model: Model,
  message: Message,
  events: Events,
}).make({
  init: ({ props }) => ({
    draft: props.item,
    editingAlias: null,
    amount: String(props.item.quantity),
    amountOpen: false,
    activeAmount: null,
    aislesOpen: true,
    activeAisle: null,
    aisleMessage: "",
    failure: "",
  }),
  update: {
    ChangedName: ($, { name }) => $.evolve({ draft: UiStruct.evolve({ name }) }),
    ChangedUrl: ($, { url }) => $.evolve({ draft: UiStruct.evolve({ url }) }),
    ChangedUnit: ($, { unit }) => $.evolve({ draft: UiStruct.evolve({ unit }) }),
    OpenedAisles: ($) => $.evolve({ aislesOpen: true }),
    ClosedAisles: ($) => $.evolve({ aislesOpen: false, activeAisle: null }),
    EscapedAisles: ($) => $.run(HtmlCommand.focus(AisleInput, () => Message.ClosedAisles())),
    ChangedAisle: ($, { aisle }) =>
      $.evolve({
        draft: UiStruct.evolve({ aisle }),
        aislesOpen: true,
        activeAisle: null,
        aisleMessage: "",
      }),
    HighlightedAisle: ($, { aisle }) => $.evolve({ aislesOpen: true, activeAisle: aisle }),
    SelectedAisle: ($, { aisle, create }) =>
      $.evolve({
        draft: UiStruct.evolve({ aisle }),
        aisleMessage: create
          ? `New aisle “${aisle}” will be assigned when you save this grocery item.`
          : `Selected aisle ${aisle}.`,
      }).run(HtmlCommand.focus(AisleInput, () => Message.ClosedAisles())),
    FocusedAmount: ($) => $.run(HtmlCommand.select(AmountInput, () => Component.noop)),
    OpenedAmounts: ($) =>
      $.evolve({ amountOpen: true, activeAmount: clampAmount(Math.round(Number($.model.amount)) || 1) }),
    ClosedAmounts: ($) => $.evolve({ amountOpen: false }),
    EscapedAmounts: ($) =>
      $.evolve({ amountOpen: false }).run(HtmlCommand.focus(AmountInput, () => Component.noop)),
    ChangedAmount: ($, { amount }) => {
      const value = Number(amount);

      return $.evolve({
        amount,
        amountOpen: true,
        activeAmount: Number.isInteger(value) && value >= 1 && value <= 1000 ? value : null,
      });
    },
    HighlightedAmount: ($, { value }) => $.evolve({ amountOpen: true, activeAmount: clampAmount(value) }),
    SelectedAmount: ($, { value }) =>
      $.evolve({ amount: String(value), amountOpen: false, activeAmount: null }).run(
        HtmlCommand.focus(AmountInput, () => Component.noop),
      ),
    AddedAlias: ($) =>
      $.evolve({
        draft: UiStruct.evolve({ aliases: (aliases) => [...aliases, ""] }),
        editingAlias: $.model.draft.aliases.length,
      }).run(HtmlCommand.focus(AliasInput, () => Component.noop)),
    EditedAlias: ($, { index }) =>
      $.evolve({ editingAlias: index }).run(HtmlCommand.focus(AliasInput, () => Component.noop)),
    ChangedAlias: ($, { index, value }) =>
      $.evolve({
        draft: UiStruct.evolve({
          aliases: (aliases) => aliases.map((name, position) => (position === index ? value : name)),
        }),
      }),
    FinishedAlias: ($, { index }) =>
      $.evolve({ editingAlias: null }).run(
        HtmlCommand.focus(AliasButton.at(index), () => Component.noop, { preventScroll: true }),
      ),
    BlurredAlias: ($) => $.evolve({ editingAlias: null }),
    RemovedAlias: ($, { index }) =>
      $.evolve({
        draft: UiStruct.evolve({ aliases: (aliases) => aliases.filter((_, position) => position !== index) }),
        editingAlias: null,
      }),
    SubmittedForm: ($) => {
      if ($.props.busy) return $.model;
      const { draft, amount } = $.model;
      const quantity = Number(amount);
      const url = draft.url.trim();

      if (!draft.name.trim() || !Number.isFinite(quantity) || quantity <= 0) {
        return $.evolve({ failure: "Enter a product name and a positive package quantity." });
      }

      if (url && (!URL.canParse(url) || !["https:", "http:"].includes(new URL(url).protocol))) {
        return $.evolve({ failure: "Enter a valid HTTP or HTTPS product URL, or leave it empty." });
      }

      return $.evolve({ failure: "" }).emit(
        Events.Submitted({
          item: {
            ...draft,
            name: draft.name.trim(),
            url,
            aisle: draft.aisle.trim(),
            quantity,
            aliases: [...new Set(draft.aliases.map((name) => name.trim()).filter(Boolean))],
          },
        }),
      );
    },
    ClickedCancel: ($) => $.emit(Events.Cancelled()),
    ClickedRemove: ($) => ($.props.busy ? $.model : $.evolve({ failure: "" }).emit(Events.Removed())),
  },
  view: (h, model) => {
    const { draft, failure } = model;
    const { busy, error, removable, aisles } = h.props;
    const hintId = h.id("hint");

    return h.form
      .class("modal-form grocery-form")
      .onMount(WatchPickerDismissal())
      .on("submit", Message.SubmittedForm())
      .children(
        h.div.class("grocery-form-fields").children(
          h.label(
            "Store product name",
            h.input
              .attrs({ required: "", maxlength: "150" })
              .value(draft.name)
              .disabled(busy)
              .on("input", ({ value }) => Message.ChangedName({ name: value })),
          ),
          h.label(
            "Product URL (optional)",
            h.input
              .attrs({ type: "url", maxlength: "4000", placeholder: "https://…", "aria-describedby": hintId })
              .value(draft.url)
              .disabled(busy)
              .on("input", ({ value }) => Message.ChangedUrl({ url: value })),
          ),
          aislePicker(h, model, aisles, busy, hintId),
          h.p
            .class("field-hint")
            .attr("id", hintId)
            .children(
              "You can save without a URL or aisle. Missing details will be marked as setup gaps. Product URLs are not fetched.",
            ),
          packaging(h, model, busy),
          alternatives(h, model, busy),
          (error || failure) &&
            h.p
              .class("error")
              .attr("role", "alert")
              .children(error || failure),
        ),
        h.div.class("form-actions").children(
          removable &&
            h.button
              .attr("type", "button")
              .class("secondary danger")
              .disabled(busy)
              .on("click", Message.ClickedRemove())
              .children("Delete item"),
          h.button
            .attr("type", "button")
            .class("secondary")
            .disabled(busy)
            .on("click", Message.ClickedCancel())
            .children("Cancel"),
          h.button
            .attr("type", "submit")
            .class("primary")
            .disabled(busy)
            .children(busy ? "Saving…" : "Save grocery item"),
        ),
      );
  },
});

type Builder = Html.H<typeof Message.Type>;

function aislePicker(
  h: Builder,
  model: typeof Model.Type,
  aisles: readonly string[],
  busy: boolean,
  hintId: string,
) {
  const { draft, aislesOpen, activeAisle, aisleMessage } = model;
  const id = h.id("aisle");
  const query = draft.aisle.trim().toLowerCase();
  const matches = aisles.filter((aisle) => aisle.toLowerCase().includes(query));
  const active = activeAisle === null ? -1 : matches.indexOf(activeAisle);
  const canCreate = !!query && !aisles.some((aisle) => aisle.toLowerCase() === query);
  const show = aislesOpen && !busy;

  return h.div
    .class("aisle-picker")
    .on(
      "keydown",
      ({ key, composing, editable }) => {
        if (composing) return;

        if (key === "Escape" && show) return Message.EscapedAisles();

        if (!editable) return;

        if (key === "ArrowDown" || key === "ArrowUp") {
          if (!matches.length) return Message.HighlightedAisle({ aisle: null });

          const next =
            key === "ArrowDown" ? (active + 1) % matches.length : (active <= 0 ? matches.length : active) - 1;

          return Message.HighlightedAisle({ aisle: matches[next] ?? null });
        }

        if (key === "Enter" && show && activeAisle !== null) {
          return active >= 0
            ? Message.SelectedAisle({ aisle: activeAisle, create: false })
            : Message.HighlightedAisle({ aisle: null });
        }
      },
      { preventDefault: true },
    )
    .children(
      h.label.attr("for", id).children("Aisle (optional)"),
      h.input
        .ref(AisleInput)
        .attrs({
          id,
          role: "combobox",
          "aria-autocomplete": "list",
          "aria-expanded": `${show}`,
          "aria-controls": show ? `${id}-list` : undefined,
          "aria-activedescendant": show && active >= 0 ? `${id}-option-${active}` : undefined,
          maxlength: "150",
          autocomplete: "off",
          placeholder: "Search aisles or enter a new name",
          "aria-describedby": `${hintId} ${id}-hint`,
        })
        .value(draft.aisle)
        .disabled(busy)
        .on("focus", Message.OpenedAisles())
        .on("click", Message.OpenedAisles())
        .on("input", ({ value }) => Message.ChangedAisle({ aisle: value })),
      show &&
        h.div.class("aisle-choices").children(
          h.div
            .attrs({ id: `${id}-list`, role: "listbox", "aria-label": "Existing aisles" })
            .class("aisle-list")
            .onMount(RevealOption({ index: active }))
            .children(
              matches.map((aisle, index) =>
                h.button
                  .key(aisle)
                  .attrs({
                    id: `${id}-option-${index}`,
                    type: "button",
                    role: "option",
                    "aria-selected": `${draft.aisle === aisle}`,
                    class: active === index ? "is-active" : "",
                    tabindex: "-1",
                  })
                  .on("pointerdown", () => undefined, { preventDefault: "always" })
                  .on("click", Message.SelectedAisle({ aisle, create: false }))
                  .children(aisle),
              ),
            ),
          !matches.length &&
            h.p
              .class("field-hint")
              .children(aisles.length ? "No matching aisles." : "No aisles assigned yet."),
          h.button
            .attr("type", "button")
            .class("secondary aisle-create")
            .disabled(!canCreate)
            .on("click", Message.SelectedAisle({ aisle: draft.aisle.trim(), create: true }))
            .children("Create new aisle"),
        ),
      h.p
        .attrs({ id: `${id}-hint`, role: "status" })
        .class("field-hint")
        .children(
          aisleMessage || "Choose an existing aisle, or type a new name and choose Create new aisle.",
        ),
    );
}

function quantityOption(h: Builder, value: number, id: string, selected: boolean, active: boolean) {
  return h.button
    .key(String(value))
    .attrs({
      id: `${id}-${value}`,
      type: "button",
      role: "option",
      "aria-selected": `${selected}`,
      class: active ? "is-active" : "",
      tabindex: "-1",
    })
    .on("mousedown", () => undefined, { preventDefault: "always" })
    .on("click", Message.SelectedAmount({ value }))
    .children(String(value));
}

function packaging(h: Builder, model: typeof Model.Type, busy: boolean) {
  const { amount, amountOpen, activeAmount, draft } = model;
  const id = h.id("amount");
  const show = amountOpen && !busy;
  const controls = { "aria-expanded": `${show}`, "aria-controls": show ? `${id}-list` : undefined } as const;

  return h.section
    .class("grocery-packaging")
    .attr("aria-label", "Packaging")
    .children(
      h.h3("Packaging"),
      h.div.class("form-grid").children(
        h.div
          .class("quantity-picker")
          .on(
            "keydown",
            ({ key, composing, editable }) => {
              if (key === "Escape" && show) return Message.EscapedAmounts();

              if (composing || !editable) return;
              const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 5, PageUp: -5 }[key];

              if (step !== undefined)
                return Message.HighlightedAmount({
                  value: (activeAmount ?? (Math.round(Number(amount)) || 1)) + step,
                });

              if (!show) return;

              if (key === "Home" || key === "End")
                return Message.HighlightedAmount({ value: key === "Home" ? 1 : 1000 });

              if (key === "Enter")
                return activeAmount === null
                  ? Message.ClosedAmounts()
                  : Message.SelectedAmount({ value: activeAmount });
            },
            { preventDefault: true },
          )
          .children(
            h.label.attr("for", id).children("Package quantity"),
            h.div.class("quantity-input").children(
              h.input
                .ref(AmountInput)
                .attrs({
                  id,
                  role: "combobox",
                  "aria-autocomplete": "none",
                  ...controls,
                  "aria-activedescendant":
                    show && activeAmount !== null ? `${id}-${activeAmount}` : undefined,
                  inputmode: "decimal",
                  autocomplete: "off",
                  required: "",
                })
                .value(amount)
                .disabled(busy)
                .on("focus", Message.FocusedAmount())
                .on("click", Message.OpenedAmounts())
                .on("input", ({ value }) => Message.ChangedAmount({ amount: value })),
              h.button
                .attrs({
                  type: "button",
                  "aria-label": show ? "Hide package quantities" : "Show package quantities",
                  ...controls,
                })
                .disabled(busy)
                .on("click", show ? Message.ClosedAmounts() : Message.OpenedAmounts())
                .children(icon(h, "ChevronDown", 18)),
            ),
            show &&
              h.div
                .attrs({ id: `${id}-list`, role: "listbox", "aria-label": "Package quantities" })
                .class("quantity-list")
                .onMount(RevealOption({ index: (activeAmount ?? 0) - 1 }))
                .children(
                  Array.from({ length: 1000 }, (_, index) => {
                    const value = index + 1;

                    return h.lazy(
                      quantityOption,
                      value,
                      id,
                      Number(amount) === value,
                      activeAmount === value,
                    );
                  }),
                ),
          ),
        h.label(
          "Package unit",
          h.select
            .attr("aria-label", "Package unit")
            .value(draft.unit)
            .disabled(busy)
            .on("change", ({ value }) =>
              Schema.is(UnitSchema)(value) ? Message.ChangedUnit({ unit: value }) : undefined,
            )
            .children(
              !units.includes(draft.unit) && h.option.attr("value", draft.unit).children(draft.unit),
              units.map((unit) => h.option.key(unit).attr("value", unit).children(unit)),
            ),
        ),
      ),
      h.p.class("field-hint").children("Use the size of one package. Counts are never converted to weight."),
    );
}

function alternatives(h: Builder, { draft, editingAlias }: typeof Model.Type, busy: boolean) {
  return h.section
    .class("grocery-alternatives")
    .attr("aria-label", "Alternative ingredient names")
    .children(
      h.h3("Alternative names"),
      h.ul(
        draft.aliases.map((alias, index) =>
          h.li.key(String(index)).children(
            editingAlias === index
              ? h.input
                  .ref(AliasInput)
                  .attrs({ "aria-label": `Alternative ${index + 1}`, maxlength: "150" })
                  .value(alias)
                  .disabled(busy)
                  .on("input", ({ value }) => Message.ChangedAlias({ index, value }))
                  .on("blur", Message.BlurredAlias())
                  .on(
                    "keydown",
                    ({ key }) =>
                      key === "Enter" || key === "Escape" ? Message.FinishedAlias({ index }) : undefined,
                    { preventDefault: true },
                  )
              : h.button
                  .ref(AliasButton.at(index))
                  .attr("type", "button")
                  .class("alternative-name")
                  .disabled(busy)
                  .on("click", Message.EditedAlias({ index }))
                  .children(alias || "Name this alternative", icon(h, "Pencil", 14)),
            h.button
              .attrs({ type: "button", "aria-label": `Remove alternative ${alias || index + 1}` })
              .class("icon-button")
              .disabled(busy)
              .on("click", Message.RemovedAlias({ index }))
              .children(icon(h, "X", 16)),
          ),
        ),
      ),
      h.button
        .attr("type", "button")
        .class("text-button")
        .disabled(busy || draft.aliases.length >= 100)
        .on("click", Message.AddedAlias())
        .children(icon(h, "Plus", 15), " Add Alternative"),
    );
}
