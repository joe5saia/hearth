import { Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { CollectionSchema } from "../../domain";
import { icon } from "../../icons";
import { Action, type Builder, type State } from "../State";

/** Counts saved recipes by collection name, excluding independent meal snapshots. */
export function Collections(h: Builder, { data }: State) {
  return h.div.class("modal-form").children(
    h.p
      .class("muted")
      .children("Organize your recipes into collections. Deleting a collection keeps its recipes."),
    data.collections.map((collection) => {
      const count = data.recipes.filter((recipe) => recipe.category === collection.name).length;

      return h.div
        .class("section-heading collection-row")
        .key(collection.id)
        .children(
          h.div(
            h.strong(collection.name),
            h.p.class("muted small").children(`${count} ${count === 1 ? "recipe" : "recipes"}`),
          ),
          h.button
            .class("secondary small-button")
            .attr("aria-label", `Edit ${collection.name}`)
            .on("click", Action.Opened({ modal: { kind: "collection", collection } }))
            .children(icon(h, "Pencil", 16), " Edit"),
        );
    }),
    !data.collections.length && h.p("No collections yet. Add one to get started."),
    h.button
      .class("primary")
      .on("click", () =>
        Action.Opened({
          modal: { kind: "collection", collection: { id: crypto.randomUUID(), name: "" } },
        }),
      )
      .children(icon(h, "Plus", 16), " Add collection"),
  );
}

const Name = Html.ref("CollectionForm.name", "input");

const Message = UiSchema.TaggedEnum({
  ReplacedDraft: {},
  EditedName: { name: Schema.String },
  Submitted: {},
  RequestedDelete: {},
  CancelledDelete: {},
  ConfirmedDelete: {},
});

const Editor = Html.component({
  name: "CollectionForm",
  props: Schema.Struct({
    collection: Schema.Struct({ ...CollectionSchema.fields, name: Schema.String }),
    editorGeneration: Schema.Number,
    removable: Schema.Boolean,
    busy: Schema.Boolean,
    error: Schema.String,
  }),
  model: Schema.Struct({ name: Schema.String, confirmDelete: Schema.Boolean }),
  message: Message,
  events: Schema.Union([Action.cases.SubmittedCollection, Action.cases.DeletedCollection]),
  restore: false,
}).make({
  init: ($) => ({ name: $.props.collection.name, confirmDelete: false }),
  // Opening the dialog focuses its first button. Replacing the draft in an open dialog focuses the name.
  onPropsChange: (props, previous) =>
    props.editorGeneration !== previous.editorGeneration ? Message.ReplacedDraft() : undefined,
  update: {
    ReplacedDraft: ($) =>
      $.set({ name: $.props.collection.name, confirmDelete: false }).run(
        HtmlCommand.Focus.make({ ref: Name }).pipe(Command.asNoop),
      ),
    EditedName: ($, { name }) => $.evolve({ name }),
    Submitted: ($) =>
      $.emit(Action.SubmittedCollection({ collection: { ...$.props.collection, name: $.model.name } })),
    RequestedDelete: ($) => $.evolve({ confirmDelete: true }),
    CancelledDelete: ($) => $.evolve({ confirmDelete: false }),
    ConfirmedDelete: ($) =>
      $.props.removable ? $.emit(Action.DeletedCollection({ collection: $.props.collection })) : $.model,
  },
  view: (h, { name, confirmDelete }) => {
    const { collection, busy, error, removable } = h.props;

    return h.form
      .key(String(h.props.editorGeneration))
      .class("modal-form")
      .on("submit", Message.Submitted())
      .children(
        h.label(
          "Collection name",
          h.input
            .ref(Name)
            .attrs({ required: "", maxlength: "100" })
            .value(name)
            .disabled(busy)
            .on("input", ({ value }) => Message.EditedName({ name: value })),
        ),
        error && h.p.class("error").attr("role", "alert").children(error),
        confirmDelete
          ? h.div
              // Cancel must not turn into the submit button before the browser finishes its click.
              .key("confirm")
              .class("delete-confirm")
              .children(
                h.p(
                  `Delete “${collection.name}”? Its recipes will stay saved as Uncollected. This cannot be undone.`,
                ),
                h.button
                  .attr("type", "button")
                  .class("danger")
                  .disabled(busy)
                  .on("click", Message.ConfirmedDelete())
                  .children("Delete collection"),
                h.button
                  .attr("type", "button")
                  .class("secondary")
                  .disabled(busy)
                  .on("click", Message.CancelledDelete())
                  .children("Cancel"),
              )
          : h.div.class("form-actions").children(
              removable &&
                h.button
                  .attr("type", "button")
                  .class("danger")
                  .disabled(busy)
                  .on("click", Message.RequestedDelete())
                  .children(icon(h, "Trash2", 16), " Delete collection"),
              h.button
                .class("primary")
                .disabled(busy || !name.trim())
                .children("Save collection"),
            ),
      );
  },
});

/** The opened revision stays with the draft until an explicit recovery restarts this editor. */
export function CollectionForm(h: Builder, { modal, data, editorGeneration, busy, error }: State) {
  if (modal?.kind !== "collection") return;
  const { collection } = modal;

  return Editor(h, {
    key: collection.id,
    props: {
      collection,
      editorGeneration,
      busy,
      error,
      removable: data.collections.some((entry) => entry.id === collection.id),
    },
    onEmit: (action) => action,
  });
}
