import { Option, Schema } from "effect";
import { UiSchema, Validation } from "effect/ui";
import { Html } from "effect/ui/html";
import { Field, Form } from "effect/ui/kit";
import {
  clock,
  CookingDayDraftSchema,
  CookingDaySchema,
  CookingTaskDraftSchema,
  draftOf,
  type CookingDayDraft,
} from "../../cooking-contract";
import { noServing, ownServing, putTask, timingOf } from "../../cooking-edits";
import { recipeLimits } from "../../domain";
import { icon } from "../../icons";
import { Dialog } from "../Dialog";

type TaskDraft = CookingDayDraft["tasks"][number];

/** Minutes after midnight as a native time field holds them, `HH:MM`. */
const timeValue = (minute: number) =>
  `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

const minuteOf = (value: string) => {
  const [hour, minute] = value.split(":").map(Number);

  return hour * 60 + minute;
};

const whole = (text: string) => (text.trim() ? Number(text) : null);

const within = (minimum: number, maximum: number, message: string) => ({
  rules: [
    [
      (value: string) => /^\s*\d+\s*$/.test(value) && Number(value) >= minimum && Number(value) <= maximum,
      message,
    ] satisfies Validation.Rule<string>,
  ],
});

// The same limits as the task draft schema, which the server enforces.
const TaskValidation = Validation.make({
  title: {
    required: "Give it a name.",
    isEmpty: (title) => !title.trim(),
    rules: [Validation.Rule.maxLength(150, "Keep the name to 150 characters.")],
  },
  detail: {
    rules: [
      Validation.Rule.maxLength(
        recipeLimits.instructionLength,
        `Keep the details to ${recipeLimits.instructionLength.toLocaleString("en-US")} characters.`,
      ),
    ],
  },
  quantities: {
    rules: [
      [
        (text) => linesOf(text).length <= recipeLimits.ingredients,
        `List up to ${recipeLimits.ingredients} amounts.`,
      ],
      [(text) => linesOf(text).every((line) => line.length <= 200), "Keep each amount to 200 characters."],
    ],
  },
  mealId: {},
  when: {},
  startAt: {},
  minutes: within(0, 720, "Enter 0 to 720 minutes."),
  timerMinutes: within(1, 720, "Enter 1 to 720 minutes."),
  bufferMinutes: within(0, 720, "Enter 0 to 720 minutes."),
  ovenF: within(100, 600, "Enter 100 to 600°F."),
  attention: {},
  neededBy: {},
});

const linesOf = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

const FieldName = Schema.Literals([
  "title",
  "detail",
  "quantities",
  "mealId",
  "when",
  "startAt",
  "minutes",
  "timerMinutes",
  "bufferMinutes",
  "ovenF",
  "attention",
  "neededBy",
]);

/** `day` cooks on the date itself; the rest are prep, by how many days ahead it can start. */
const whens = [
  ["day", "On the day"],
  ["0", "Prep, that morning"],
  ["1", "Prep, up to 1 day ahead"],
  ["2", "Prep, up to 2 days ahead"],
  ["3", "Prep, up to 3 days ahead"],
] as const;

const daysAhead = (when: string) => ([1, 2, 3] as const).find((days) => String(days) === when) ?? 0;

const Closing = { Closed: {}, KeptEditing: {}, Discarded: {} };

/** Drawn in place of a form's actions when closing it would lose something, or to confirm a removal. */
function confirmation<M>(
  h: Html.H<M>,
  question: string,
  yes: { label: string; on: M; disabled?: boolean },
  no: { label: string; on: M },
) {
  return h.div
    .key("confirm")
    .class("form-actions agenda-confirm")
    .attr("role", "alert")
    .children(
      h.p(question),
      h.button.attr("type", "button").class("secondary").on("click", no.on).children(no.label),
      h.button
        .attr("type", "button")
        .class("primary agenda-danger")
        .disabled(yes.disabled ?? false)
        .on("click", yes.on)
        .children(yes.label),
    );
}

const TaskMessage = UiSchema.TaggedEnum({
  Changed: { name: FieldName, value: Schema.String },
  ToggledAfter: { taskId: Schema.String },
  Submitted: {},
  RequestedRemove: {},
  ConfirmedRemove: {},
  ...Closing,
});

/** What the step sheet asks the agenda to do. */
export const TaskEvents = UiSchema.TaggedEnum({
  /** `opened` is the task as this form first showed it, null for a new one. */
  PutTask: { task: CookingTaskDraftSchema, opened: Schema.NullOr(Schema.String) },
  RemovedTask: { taskId: Schema.String },
  Closed: {},
});

const initialTask = (day: typeof CookingDaySchema.Type, taskId: string | null) =>
  draftOf(day).tasks.find((task) => task.id === taskId);

/** Edits one step or prep task, or adds one. The draft stays here until it is saved or discarded. */
export const TaskEditor = Html.component({
  name: "AgendaTaskEditor",
  props: Schema.Struct({
    day: CookingDaySchema,
    /** Null adds a task. */
    taskId: Schema.NullOr(Schema.String),
    /** What a new task starts as. */
    prep: Schema.Boolean,
    groupId: Schema.NullOr(Schema.String),
    busy: Schema.Boolean,
    error: Schema.String,
  }),
  model: Schema.Struct({
    id: Schema.String,
    opened: Schema.NullOr(Schema.String),
    form: TaskValidation.State,
    after: Schema.Array(Schema.String),
    changed: Schema.Boolean,
    confirm: Schema.NullOr(Schema.Literals(["remove", "discard"])),
  }),
  message: TaskMessage,
  events: TaskEvents,
  restore: false,
}).make({
  init: ({ props: { day, taskId, prep, groupId } }) => {
    const task = initialTask(day, taskId);
    const step = task?.kind === "step" ? task : undefined;
    const dish = day.dishes.find((item) => !groupId || item.groupId === groupId) ?? day.dishes[0];
    const mealId = task?.mealId ?? dish.mealId;

    return {
      id: task?.id ?? crypto.randomUUID(),
      opened: task ? JSON.stringify(task) : null,
      form: TaskValidation.init({
        title: task?.title ?? "",
        detail: task?.detail ?? "",
        quantities: task?.quantities.join("\n") ?? "",
        mealId,
        when: task ? (task.kind === "prep" ? String(task.daysAhead) : "day") : prep ? "0" : "day",
        startAt: step?.startAt == null ? "" : timeValue(step.startAt),
        minutes: step?.minutes == null ? "" : String(step.minutes),
        timerMinutes: step?.timerMinutes == null ? "" : String(step.timerMinutes),
        bufferMinutes: step?.bufferMinutes ? String(step.bufferMinutes) : "",
        ovenF: step?.ovenF == null ? "" : String(step.ovenF),
        attention: step?.attention ?? "hands-on",
        neededBy: (task?.kind === "prep" && task.neededBy) || "",
      }),
      after: step?.after ?? (task ? [] : lastOf(day, mealId)),
      changed: false,
      confirm: null,
    };
  },
  update: ($, message) => {
    const { model } = $;
    const { day, taskId, busy } = $.props;

    switch (message._tag) {
      case "Changed": {
        const form = TaskValidation.change(model.form, message.name, message.value);

        return $.evolve({
          form,
          changed: true,
          // A new step goes to the end of whichever dish it is for.
          after: message.name === "mealId" && taskId === null ? lastOf(day, message.value) : model.after,
        });
      }

      case "ToggledAfter":
        return $.evolve({
          changed: true,
          after: model.after.includes(message.taskId)
            ? model.after.filter((id) => id !== message.taskId)
            : [...model.after, message.taskId],
        });
      case "Submitted": {
        const form = TaskValidation.submit(model.form);

        return Option.match(TaskValidation.validate(form).value, {
          onNone: () => $.evolve({ form }),
          onSome: () =>
            busy
              ? model
              : $.evolve({ form }).emit(
                  TaskEvents.PutTask({ task: taskOf(day, taskId, { ...model, form }), opened: model.opened }),
                ),
        });
      }

      case "RequestedRemove":
        return $.evolve({ confirm: "remove" });
      case "ConfirmedRemove":
        return taskId === null || busy ? model : $.emit(TaskEvents.RemovedTask({ taskId }));
      case "Closed":
        if (busy) return model;

        return model.changed ? $.evolve({ confirm: "discard" }) : $.emit(TaskEvents.Closed());
      case "KeptEditing":
        return $.evolve({ confirm: null });
      case "Discarded":
        return $.emit(TaskEvents.Closed());
    }
  },
  view: (h, model) => {
    const { day, taskId, busy, error } = h.props;
    const { fields, value } = TaskValidation.validate(model.form);
    const { values } = model.form;
    const saved = day.tasks.find((task) => task.id === taskId);
    const prep = values.when !== "day";
    const steps = day.tasks.filter((task) => task.kind === "step" && task.id !== taskId);
    const groupOf = (mealId: string) => day.dishes.find((dish) => dish.mealId === mealId)?.groupId;
    const own = (task: { mealId: string }) => task.mealId === values.mealId;

    // The dish's own steps first: another dish served with it is the rarer thing to wait for.
    const together = steps
      .filter((step) => groupOf(step.mealId) === groupOf(values.mealId))
      .toSorted((a, b) => Number(own(b)) - Number(own(a)));

    const outcome = Option.isSome(value) ? putTask(day, taskOf(day, taskId, model)) : null;

    type Control =
      | { as: "input"; type?: "text" | "time"; placeholder?: string }
      | { as: "number"; unit: string }
      | { as: "textarea"; placeholder: string }
      | { as: "select"; options: readonly (readonly [string, string])[]; held?: string | undefined };

    const field = (name: typeof FieldName.Type, label: string, control: Control) => {
      const state = fields[name];
      const current = values[name];

      const change = ({ value: text }: { readonly value: string }) =>
        TaskMessage.Changed({ name, value: text });

      return Field(h, {
        key: name,
        props: { invalid: state._tag === "Invalid", disabled: busy },
        view: (parts) =>
          parts.root(h.div.class("agenda-field")).children(
            parts.label(h.label).children(label),
            h.span.class("agenda-control").children(
              control.as === "textarea"
                ? parts
                    .control(h.textarea.attr("placeholder", control.placeholder))
                    .value(current)
                    .on("input", change)
                : control.as === "select"
                  ? parts
                      .control(h.select)
                      .value(current)
                      .disabled(busy || control.held !== undefined)
                      .on("change", change)
                      .children(
                        control.options.map(([id, text]) =>
                          h.option.key(id).attr("value", id).children(text),
                        ),
                      )
                  : parts
                      .control(
                        h.input.attrs(
                          control.as === "number"
                            ? {
                                type: "text",
                                inputmode: "numeric",
                                maxlength: "3",
                                placeholder: "–",
                                autocomplete: "off",
                              }
                            : {
                                type: control.type ?? "text",
                                placeholder: control.placeholder,
                                autocomplete: "off",
                              },
                        ),
                      )
                      .value(current)
                      .on("input", change),
              control.as === "number" && h.i(control.unit),
            ),
            state._tag === "Invalid"
              ? parts.error(h.p.class("field-error"))?.children(state.errors[0])
              : control.as === "select" && control.held && h.p.class("agenda-hint").children(control.held),
          ),
      });
    };

    const extras = [
      values.bufferMinutes.trim() && `${values.bufferMinutes} min rest`,
      values.ovenF.trim() && `${values.ovenF}°F`,
      values.attention === "passive" && "hands-off",
    ].filter(Boolean);

    return Dialog(h, {
      title: taskId === null ? (prep ? "Add prep" : "Add a step") : prep ? "Edit prep" : "Edit step",
      close: TaskMessage.Closed(),
      shareable: false,
      children: Form(h, {
        onEmit: { Submitted: () => TaskMessage.Submitted() },
        view: (parts) =>
          parts.root(h.form.class("modal-form agenda-form")).children(
            field("title", "Name", {
              as: "input",
              placeholder: prep ? "Chop the onions" : "Toast the spices",
            }),
            field("detail", "Details", { as: "textarea", placeholder: "What to do" }),
            h.div
              .key("where")
              .class("agenda-fields two")
              .children(
                field("mealId", "Dish", {
                  as: "select",
                  options: day.dishes.map((dish) => [dish.mealId, dish.title] as const),
                  held: saved?.done
                    ? "Uncheck it to move it to another dish."
                    : saved?.kind === "step" && saved.timer
                      ? "Stop its timer to move it to another dish."
                      : undefined,
                }),
                field("when", "When", { as: "select", options: whens }),
              ),
            prep
              ? field("neededBy", "Needed for", {
                  as: "select",
                  options: [
                    ["", "Any time before the meal"],
                    ...steps.map((step) => [step.id, step.title] as const),
                  ],
                })
              : [
                  h.div
                    .key("clock")
                    .class("agenda-fields three")
                    .children(
                      field("startAt", "Starts", { as: "input", type: "time" }),
                      field("minutes", "Takes", { as: "number", unit: "min" }),
                      field("timerMinutes", "Timer", { as: "number", unit: "min" }),
                    ),
                  h.p
                    .key("outcome")
                    .class(`agenda-outcome${outcome && !outcome.ok ? " problem" : ""}`)
                    .attr("aria-live", "polite")
                    .children(
                      icon(h, "Clock3", 16),
                      h.span(
                        !outcome
                          ? "Finish the fields above to see the timing."
                          : outcome.ok
                            ? timingOf(day, outcome.draft, outcome.id)
                            : outcome.problems.join(" "),
                      ),
                    ),
                ],
            h.details
              .key("more")
              .class("agenda-more")
              .children(
                h.summary(
                  icon(h, "ChevronRight", 17),
                  "More",
                  extras.length > 0 && h.small(extras.join(" · ")),
                ),
                field("quantities", "Amounts, one per line", { as: "textarea", placeholder: "2 cups corn" }),
                !prep && [
                  h.div
                    .key("extras")
                    .class("agenda-fields three")
                    .children(
                      field("bufferMinutes", "Rest after", { as: "number", unit: "min" }),
                      field("ovenF", "Oven", { as: "number", unit: "°F" }),
                      field("attention", "Attention", {
                        as: "select",
                        options: [
                          ["hands-on", "Hands-on"],
                          ["passive", "Hands-off"],
                        ],
                      }),
                    ),
                  together.length > 0 &&
                    h.fieldset
                      .key("after")
                      .class("agenda-after")
                      .children(
                        h.legend("Comes after"),
                        together.map((step) =>
                          h.label.key(step.id).children(
                            h.input
                              .attr("type", "checkbox")
                              .checked(model.after.includes(step.id))
                              .disabled(busy)
                              .on("change", TaskMessage.ToggledAfter({ taskId: step.id })),
                            h.span(step.title),
                            !own(step) &&
                              h.small(day.dishes.find((dish) => dish.mealId === step.mealId)?.title ?? ""),
                          ),
                        ),
                      ),
                ],
              ),
            error && h.p.key("error").class("error").attr("role", "alert").children(error),
            model.confirm === "discard"
              ? confirmation(
                  h,
                  "Discard your changes?",
                  { label: "Discard", on: TaskMessage.Discarded() },
                  { label: "Keep editing", on: TaskMessage.KeptEditing() },
                )
              : model.confirm === "remove"
                ? confirmation(
                    h,
                    `Remove “${saved?.title ?? "this step"}” from the agenda?`,
                    {
                      label: busy ? "Removing…" : "Remove",
                      on: TaskMessage.ConfirmedRemove(),
                      disabled: busy,
                    },
                    { label: "Keep it", on: TaskMessage.KeptEditing() },
                  )
                : h.div
                    .key("actions")
                    .class("form-actions")
                    .children(
                      taskId !== null &&
                        h.button
                          .attr("type", "button")
                          .class("danger text-button")
                          .disabled(busy)
                          .on("click", TaskMessage.RequestedRemove())
                          .children(icon(h, "Trash2", 16), " Remove"),
                      h.button
                        .class("primary")
                        .disabled(busy)
                        .children(busy ? "Saving…" : taskId === null ? "Add" : "Save"),
                    ),
          ),
      }),
    });
  },
});

/** The last step of a dish, where a new one goes until the cook says otherwise. */
function lastOf(day: typeof CookingDaySchema.Type, mealId: string) {
  const steps = day.tasks.flatMap((task) => (task.kind === "step" && task.mealId === mealId ? [task] : []));

  return steps
    .filter((step) => !steps.some((other) => other.after.includes(step.id)))
    .map((step) => step.id)
    .slice(-20);
}

/** The form's fields as the task to save. Links to steps served at another time drop out in `putTask`. */
function taskOf(
  day: typeof CookingDaySchema.Type,
  taskId: string | null,
  {
    id,
    form: { values },
    after,
  }: { id: string; form: typeof TaskValidation.State.Type; after: readonly string[] },
): TaskDraft {
  const saved = initialTask(day, taskId);

  const shared = {
    id,
    mealId: values.mealId,
    title: values.title.trim(),
    detail: values.detail.trim(),
    // Source steps are positions in the dish's own recipe.
    steps: saved?.mealId === values.mealId ? saved.steps : [],
    quantities: linesOf(values.quantities),
  };

  return values.when === "day"
    ? {
        kind: "step",
        ...shared,
        minutes: whole(values.minutes),
        bufferMinutes: whole(values.bufferMinutes) ?? 0,
        after,
        attention: values.attention === "passive" ? "passive" : "hands-on",
        ovenF: whole(values.ovenF),
        timerMinutes: whole(values.timerMinutes),
        startAt: values.startAt ? minuteOf(values.startAt) : null,
      }
    : { kind: "prep", ...shared, daysAhead: daysAhead(values.when), neededBy: values.neededBy || null };
}

const ServingValidation = Validation.make({
  label: {
    required: "Give it a name.",
    isEmpty: (label) => !label.trim(),
    rules: [Validation.Rule.maxLength(60, "Keep the name to 60 characters.")],
  },
  serveAt: { required: "Choose a time." },
});

const ServingMessage = UiSchema.TaggedEnum({
  Changed: { name: Schema.Literals(["label", "serveAt"]), value: Schema.String },
  SentDish: { mealId: Schema.String, to: Schema.String },
  Submitted: {},
  ...Closing,
});

/** What the serving sheet asks the agenda to do. */
export const ServingEvents = UiSchema.TaggedEnum({
  PutServing: {
    groupId: Schema.String,
    label: Schema.String,
    serveAt: Schema.Number,
    dishes: Schema.Record(Schema.String, Schema.String),
    /** The serving time as this form first showed it. */
    opened: Schema.String,
  },
  Closed: {},
});

/** Edits one serving time: its name, its clock time, and which dishes are served then. */
export const ServingEditor = Html.component({
  name: "AgendaServingEditor",
  props: Schema.Struct({
    groups: CookingDayDraftSchema.fields.groups,
    dishes: CookingDayDraftSchema.fields.dishes,
    groupId: Schema.String,
    busy: Schema.Boolean,
    error: Schema.String,
  }),
  model: Schema.Struct({
    form: ServingValidation.State,
    dishes: Schema.Record(Schema.String, Schema.String),
    opened: Schema.String,
    changed: Schema.Boolean,
    confirm: Schema.Boolean,
  }),
  message: ServingMessage,
  events: ServingEvents,
  restore: false,
}).make({
  init: ({ props: { groups, groupId } }) => {
    const group = groups.find((item) => item.id === groupId);

    return {
      form: ServingValidation.init({
        label: group?.label ?? "",
        serveAt: group ? timeValue(group.serveAt) : "",
      }),
      dishes: {},
      opened: JSON.stringify(group),
      changed: false,
      confirm: false,
    };
  },
  update: ($, message) => {
    const { model } = $;

    switch (message._tag) {
      case "Changed":
        return $.evolve({
          form: ServingValidation.change(model.form, message.name, message.value),
          changed: true,
        });
      case "SentDish":
        return $.evolve({ dishes: { ...model.dishes, [message.mealId]: message.to }, changed: true });
      case "Submitted": {
        const form = ServingValidation.submit(model.form);

        return Option.match(ServingValidation.validate(form).value, {
          onNone: () => $.evolve({ form }),
          onSome: ({ label, serveAt }) =>
            $.props.busy
              ? model
              : $.evolve({ form }).emit(
                  ServingEvents.PutServing({
                    groupId: $.props.groupId,
                    label,
                    serveAt: minuteOf(serveAt),
                    dishes: model.dishes,
                    opened: model.opened,
                  }),
                ),
        });
      }

      case "Closed":
        if ($.props.busy) return model;

        return model.changed ? $.evolve({ confirm: true }) : $.emit(ServingEvents.Closed());
      case "KeptEditing":
        return $.evolve({ confirm: false });
      case "Discarded":
        return $.emit(ServingEvents.Closed());
    }
  },
  view: (h, model) => {
    const { groups, dishes, groupId, busy, error } = h.props;
    const { fields } = ServingValidation.validate(model.form);

    const field = (name: "label" | "serveAt", label: string, type: string) =>
      Field(h, {
        key: name,
        props: { invalid: fields[name]._tag === "Invalid", disabled: busy },
        view: (parts) =>
          parts.root(h.div.class("agenda-field")).children(
            parts.label(h.label).children(label),
            h.span.class("agenda-control").children(
              parts
                .control(h.input.attrs({ type, autocomplete: "off" }))
                .value(fields[name].value)
                .on("input", ({ value }) => ServingMessage.Changed({ name, value })),
            ),
            fields[name]._tag === "Invalid" &&
              parts.error(h.p.class("field-error"))?.children(fields[name].errors[0]),
          ),
      });

    return Dialog(h, {
      title: "Edit serving time",
      close: ServingMessage.Closed(),
      shareable: false,
      children: Form(h, {
        onEmit: { Submitted: () => ServingMessage.Submitted() },
        view: (parts) =>
          parts.root(h.form.class("modal-form agenda-form")).children(
            h.div
              .key("when")
              .class("agenda-fields two")
              .children(field("label", "Meal", "text"), field("serveAt", "Serve at", "time")),
            h.p
              .key("note")
              .class("agenda-outcome")
              .children(
                icon(h, "Clock3", 16),
                h.span("Unfinished steps move with the meal. Checked steps and running timers stay put."),
              ),
            h.div
              .key("dishes")
              .class("agenda-served")
              .children(
                dishes
                  .filter((dish) => dish.groupId === groupId)
                  .map((dish) =>
                    h.label.key(dish.mealId).children(
                      h.span(dish.title),
                      h.select
                        .attr("aria-label", `When to serve ${dish.title}`)
                        .value(model.dishes[dish.mealId] ?? groupId)
                        .disabled(busy)
                        .on("change", ({ value }) =>
                          ServingMessage.SentDish({ mealId: dish.mealId, to: value }),
                        )
                        .children(
                          h.option.attr("value", groupId).children("With this meal"),
                          groups
                            .filter((group) => group.id !== groupId)
                            .map((group) =>
                              h.option
                                .key(group.id)
                                .attr("value", group.id)
                                .children(`With ${group.label}, ${clock(group.serveAt)}`),
                            ),
                          dishes.filter((item) => item.groupId === groupId).length > 1 &&
                            h.option.attr("value", ownServing).children("At its own time"),
                          dishes.length > 1 && h.option.attr("value", noServing).children("Off the agenda"),
                        ),
                    ),
                  ),
              ),
            error && h.p.key("error").class("error").attr("role", "alert").children(error),
            model.confirm
              ? confirmation(
                  h,
                  "Discard your changes?",
                  { label: "Discard", on: ServingMessage.Discarded() },
                  { label: "Keep editing", on: ServingMessage.KeptEditing() },
                )
              : h.div
                  .key("actions")
                  .class("form-actions")
                  .children(
                    h.button
                      .class("primary")
                      .disabled(busy)
                      .children(busy ? "Saving…" : "Save"),
                  ),
          ),
      }),
    });
  },
});
