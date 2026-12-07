import { useState } from "react";
import { CookingPot } from "lucide-react";
import { type Recipe } from "./domain";

/** Photo hosts whose `w` query parameter serves the same image at a smaller width. */
const resizablePhotoHosts = new Set(["www.umami.recipes"]);

/** Smaller widths offered to the browser, below the saved photo's own `w`. */
const photoWidths = [320, 640, 1024];

/**
 * A `srcset` of smaller copies of a photo on a host that resizes by `w`, ending with the saved
 * size, so a thumbnail never downloads the full 2048 px image. Other photos have none.
 */
function photoSrcSet(photo: string): string | undefined {
  let url: URL;

  try {
    url = new URL(photo);
  } catch {
    // Same-origin paths and other non-URL photos load as saved.
    return undefined;
  }

  const saved = Number(url.searchParams.get("w"));

  if (!resizablePhotoHosts.has(url.hostname) || !Number.isInteger(saved) || saved <= 0) return undefined;

  return [...photoWidths.filter((width) => width < saved), saved]
    .map((width) => {
      url.searchParams.set("w", String(width));

      return `${url.href} ${width}w`;
    })
    .join(", ");
}

/**
 * A recipe photo over its placeholder. `sizes` is the CSS width the photo needs in its slot,
 * as for `<img sizes>`: the box's width, or more when `object-fit: cover` crops a wide photo
 * to a tall box. The browser multiplies it by the screen's pixel ratio.
 */
export function Photo({
  recipe,
  className = "",
  sizes,
}: {
  recipe: Pick<Recipe, "photo" | "title">;
  className?: string;
  sizes: string;
}) {
  const [failed, setFailed] = useState("");
  const [loaded, setLoaded] = useState("");

  return (
    <div className={`photo-placeholder ${className}`}>
      <CookingPot size={32} aria-hidden="true" />
      {recipe.photo && failed !== recipe.photo && (
        <img
          key={recipe.photo}
          className={loaded === recipe.photo ? "photo-loaded" : ""}
          src={recipe.photo}
          srcSet={photoSrcSet(recipe.photo)}
          sizes={sizes}
          alt={recipe.title}
          loading="lazy"
          decoding="async"
          fetchPriority="low"
          onLoad={() => setLoaded(recipe.photo)}
          onError={() => setFailed(recipe.photo)}
        />
      )}
    </div>
  );
}
