import { useEffect, useRef, useState } from "react";
import { Schema } from "effect";
import { ArrowRight } from "lucide-react";
import { RecipeSchema, type Recipe } from "./domain";
import { ApiError, api } from "./api";

/** Reads a recipe from a public URL into an unsaved draft; nothing is saved. Rejects with a message to show. */
export async function fetchImportedRecipe(url: string) {
  try {
    const response = await api("recipes/import", "POST", { url });

    return Schema.decodeUnknownSync(
      Schema.Struct({ recipe: RecipeSchema, warnings: Schema.Array(Schema.String) }),
    )(await response.json());
  } catch (failure) {
    throw new Error(
      failure instanceof ApiError
        ? failure.message
        : "The recipe couldn’t be imported. Check the link or add the recipe manually.",
    );
  }
}

/** Imports a recipe from a public URL into an unsaved draft for review; nothing is saved here. */
export function RecipeImport({
  imported,
}: {
  imported: (recipe: Recipe, warnings: readonly string[]) => void;
}) {
  const [url, setUrl] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const active = useRef(true);

  useEffect(() => {
    active.current = true;

    return () => {
      active.current = false;
    };
  }, []);

  const submit = async () => {
    setLoading(true);
    setError("");

    try {
      const result = await fetchImportedRecipe(url);

      if (active.current) imported(result.recipe, result.warnings);
    } catch (failure) {
      if (active.current && failure instanceof Error) setError(failure.message);
    } finally {
      if (active.current) setLoading(false);
    }
  };

  return (
    <form
      className="modal-form"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <p>Paste a recipe link. We’ll try to fill in a draft for you to review and save.</p>
      <label>
        Recipe URL
        <input
          type="url"
          required
          autoFocus
          maxLength={4000}
          placeholder="https://example.com/recipe/…"
          value={url}
          disabled={loading}
          onChange={(event) => setUrl(event.target.value)}
        />
      </label>
      <p className="field-hint">
        Works with sites that share structured recipe data. Some sites block imports. NYT unlocked share links
        are supported, and your original link is kept.
      </p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <button className="primary" disabled={loading || !url.trim()}>
        {loading ? "Importing…" : "Import and review"}
        <ArrowRight size={16} />
      </button>
      {loading && <p role="status">Reading the recipe. This can take up to 20 seconds.</p>}
    </form>
  );
}
