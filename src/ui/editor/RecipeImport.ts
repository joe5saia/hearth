import { Layer, Schema } from "effect";
import { Command, Component, UiHttpApi, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { failureText, HouseholdClient } from "../../api";
import { RecipeSchema } from "../../domain";
import { HouseholdApi } from "../../household-api";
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

/** Reads a draft from a link for review; nothing is saved. Closing the initiating editor discards late responses. */
export class ImportRecipe extends UiHttpApi.CommandService<ImportRecipe>()("editor/ImportRecipe", {
  api: HouseholdApi,
  client: HouseholdClient,
  group: "recipes",
  endpoint: "importRecipe",
  args: { url: Schema.String },
  request: ({ url }) => ({ payload: { url } }),
}) {}

/** Starts an import; its draft or its rejection comes back as `Imported` or `FailedImport`. */
export const importRecipe = (url: string) =>
  ImportRecipe.make({ url }).pipe(
    Command.match({
      onSuccess: (draft) => Message.Imported(draft),
      onFailure: (failure) =>
        Message.FailedImport({
          error: failureText(
            failure,
            "The recipe couldn’t be imported. Check the link or add the recipe manually.",
          ),
        }),
    }),
  );

const ImportForm = Html.component({
  name: "RecipeImport",
  restore: false,
  model: Schema.Struct({ url: Schema.String, error: Schema.String }),
  message: Message,
  events: Action,
})
  .make({
    init: () => ({ url: "", error: "" }),
    update: {
      EditedUrl: ($, { value }) => $.evolve({ url: value }),
      RequestedImport: ($) => $.evolve({ error: "" }).run(importRecipe($.model.url)),
      FailedImport: ($, { error }) => $.evolve({ error }),
      Imported: ($, { recipe, warnings }) =>
        $.emit(Action.Opened({ modal: { kind: "editor", recipe, warnings, expectedRevision: null } })),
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
          loading &&
            h.p.attr("role", "status").children("Reading the recipe. This can take up to 20 seconds."),
        );
    },
  })
  .pipe(Component.provide(ImportRecipe.layer.pipe(Layer.provide(HouseholdClient.layer))));

/** The stand-alone import dialog keeps its URL and rejection local until review. */
export function RecipeImport(h: Builder, _state: State) {
  return ImportForm(h, { onEmit: (action) => action });
}
