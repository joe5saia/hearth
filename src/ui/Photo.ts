import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import type { Recipe } from "../domain";
import { icon } from "../icons";

function photoSrcSet(photo: string) {
  const url = URL.parse(photo);

  if (!url || url.hostname !== "www.umami.recipes") return undefined;
  const saved = Number(url.searchParams.get("w"));

  if (!Number.isInteger(saved) || saved <= 0) return undefined;

  return [...[320, 640, 1024].filter((width) => width < saved), saved]
    .map((width) => {
      url.searchParams.set("w", String(width));

      return `${url.href} ${width}w`;
    })
    .join(", ");
}

const Message = UiSchema.TaggedEnum({ Loaded: { photo: Schema.String }, Failed: { photo: Schema.String } });

const Image = Html.component({
  name: "Photo",
  props: Schema.Struct({
    photo: Schema.String,
    title: Schema.String,
    sizes: Schema.String,
    className: Schema.String,
  }),
  model: Schema.Struct({ loaded: Schema.String, failed: Schema.String }),
  message: Message,
}).make({
  init: () => ({ loaded: "", failed: "" }),
  update: {
    Loaded: ($, { photo }) => $.evolve({ loaded: photo }),
    Failed: ($, { photo }) => $.evolve({ failed: photo }),
  },
  view: (h, { loaded, failed }) => {
    const { photo, title, sizes, className } = h.props;

    return h.div.class(`photo-placeholder ${className}`).children(
      icon(h, "CookingPot", 32),
      photo &&
        failed !== photo &&
        h.img
          .key(photo)
          .class(loaded === photo ? "photo-loaded" : "")
          .attrs({
            srcset: photoSrcSet(photo),
            sizes,
            alt: title,
            loading: "lazy",
            decoding: "async",
            fetchpriority: "low",
            src: photo,
          })
          .on("load", Message.Loaded({ photo }))
          .on("error", Message.Failed({ photo })),
    );
  },
});

/** The placeholder stays visible until this URL loads; sizes describes the slot including cover cropping. */
export function Photo<M>(
  h: Html.H<M>,
  {
    key,
    recipe,
    sizes,
    className = "",
  }: {
    key?: string;
    recipe: Pick<Recipe, "photo" | "title">;
    sizes: string;
    className?: string;
  },
) {
  return Image(h, { key, props: { photo: recipe.photo, title: recipe.title, sizes, className } });
}
