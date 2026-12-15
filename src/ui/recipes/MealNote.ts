import { Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { MealSchema } from "../../domain";
import { icon } from "../../icons";
import { Action, State } from "../State";

const Note = Html.ref("MealNote.note", "textarea");

const Message = UiSchema.TaggedEnum({
  StartedEditing: {},
  ChangedNote: { draft: Schema.String },
  Cancelled: {},
  Submitted: {},
  Completed: { ok: Schema.Boolean },
});

/** Captures the original note on edit, keeping it and the draft through refreshes and rejected saves. */
export const MealNote = Html.component({
  name: "MealNote",
  props: Schema.Struct({
    meal: Schema.toEncoded(MealSchema),
    editable: Schema.Boolean,
    busy: Schema.Boolean,
    result: State.fields.result,
  }),
  model: Schema.Struct({
    editing: Schema.Boolean,
    pending: Schema.Boolean,
    draft: Schema.String,
    expectedNote: Schema.String,
  }),
  message: Message,
  events: Action.cases.SubmittedNote,
  restore: false,
}).make({
  init: () => ({ editing: false, pending: false, draft: "", expectedNote: "" }),
  onPropsChange: ({ result }, previous) =>
    result?.action === "SubmittedNote" && result.sequence !== previous.result?.sequence
      ? Message.Completed({ ok: result.ok })
      : undefined,
  update: {
    StartedEditing: ($) => {
      const { note } = $.props.meal;

      return $.evolve({ editing: true, draft: note, expectedNote: note }).run(
        HtmlCommand.Focus.make({ ref: Note }).pipe(Command.asNoop),
      );
    },
    ChangedNote: ($, { draft }) => $.evolve({ draft }),
    Cancelled: ($) => $.evolve({ editing: false, pending: false, draft: $.props.meal.note }),
    Submitted: ($) =>
      $.evolve({ pending: true }).emit(
        Action.SubmittedNote({
          meal: $.props.meal,
          note: $.model.draft,
          expectedNote: $.model.expectedNote,
        }),
      ),
    Completed: ($, { ok }) => ($.model.pending ? $.evolve({ pending: false, editing: !ok }) : $.model),
  },
  view: (h, { editing, draft }) => {
    const {
      meal: { note },
      busy,
      editable,
    } = h.props;

    return h.div.class(`meal-detail-note${note || editing ? " has-note" : ""}`).children(
      editing && editable
        ? h.form.on("submit", Message.Submitted()).children(
            h.textarea
              .ref(Note)
              .attrs({ "aria-label": "Meal note", maxlength: "2000" })
              .value(draft)
              .disabled(busy)
              .on("input", ({ value }) => Message.ChangedNote({ draft: value })),
            h.div.class("meal-note-actions").children(
              h.button
                .attr("type", "button")
                .class("text-button")
                .disabled(busy)
                .on("click", Message.Cancelled())
                .children("Cancel"),
              h.button
                .class("primary")
                .disabled(busy)
                .children(busy ? "Saving…" : "Save note"),
            ),
          )
        : [
            note && h.p(note),
            editable &&
              h.button
                .class("text-button")
                .attr("aria-label", note ? "Edit meal note" : "Add meal note")
                .disabled(busy)
                .on("click", Message.StartedEditing())
                .children(note ? icon(h, "Pencil", 16) : [icon(h, "Plus", 16), " Add a note"]),
          ],
    );
  },
});
