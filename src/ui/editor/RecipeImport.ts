import { Effect, Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { api, ApiError } from "../../api";
import { RecipeSchema } from "../../domain";
import { icon } from "../../icons";
import { Action, type Builder, type State } from "../State";

const imported = Schema.Struct({ recipe: RecipeSchema, warnings: Schema.Array(Schema.String) });

/** Both entry points replace the current dialog only after a successful import. */
export const importMessages = {
  RequestedImport: {},
  Imported: imported.fields,
  FailedImport: { error: Schema.String },
};

const Message = UiSchema.TaggedEnum({ ...importMessages, EditedUrl: { value: Schema.String } });

/** Reads a draft for review. Closing the initiating editor discards late responses. */
export const ImportRecipe = Command.make("editor/ImportRecipe", { args: { url: Schema.String } }, ({ url }) =>
  Effect.tryPromise({
    try: async () => (await api("recipes/import", "POST", { url })).json(),
    catch: (failure) => failure,
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(imported)),
    Effect.match({
      onSuccess: Message.Imported,
      onFailure: (failure) =>
        Message.FailedImport({
          error:
            failure instanceof ApiError
              ? failure.message
              : "The recipe couldn’t be imported. Check the link or add the recipe manually.",
        }),
    }),
  ),
);

const ImportForm = Html.component({
  name: "RecipeImport",
  restore: false,
  model: Schema.Struct({ url: Schema.String, error: Schema.String }),
  message: Message,
  events: Action,
}).make({
  init: () => ({ url: "", error: "" }),
  update: {
    EditedUrl: ($, { value }) => $.evolve({ url: value }),
    RequestedImport: ($) => $.evolve({ error: "" }).run(ImportRecipe.make({ url: $.model.url })),
    FailedImport: ($, { error }) => $.evolve({ error }),
    Imported: ($, { recipe, warnings }) =>
      $.emit(Action.Opened({ modal: { kind: "editor", recipe, warnings, isNew: true } })),
  },
  view: (h, { url, error }) => {
    const loading = h.isRunning(ImportRecipe);

    return h.form
      .class("modal-form")
      .on("submit", Message.RequestedImport())
      .children(
        h.p("Paste a recipe link. We’ll try to fill in a draft for you to review and save."),
        h.label(
          "Recipe URL",
          // The browser focuses the dialog's first control when it opens, before URL entry.
          h.input
            .attrs({
              type: "url",
              required: "",
              maxlength: "4000",
              placeholder: "https://example.com/recipe/…",
            })
            .value(url)
            .disabled(loading)
            .on("input", ({ value }) => Message.EditedUrl({ value })),
        ),
        h.p
          .class("field-hint")
          .children(
            "Works with sites that share structured recipe data. Some sites block imports. NYT unlocked share links are supported, and your original link is kept.",
          ),
        error && h.p.class("error").attr("role", "alert").children(error),
        h.button
          .class("primary")
          .disabled(loading || !url.trim())
          .children(loading ? "Importing…" : "Import and review", icon(h, "ArrowRight", 16)),
        loading && h.p.attr("role", "status").children("Reading the recipe. This can take up to 20 seconds."),
      );
  },
});

/** The stand-alone import dialog keeps its URL and rejection local until review. */
export function RecipeImport(h: Builder, _state: State) {
  return ImportForm(h, { onEmit: (action) => action });
}
