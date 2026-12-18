import { Option, Schema } from "effect";
import { Route as RouterRoute } from "effect/ui";
import { validDate, weekStart } from "./domain";

/** Recipe list orders, in menu order; "az" is the default and is omitted from URLs. */
export const recipeSorts = ["az", "za", "newest", "oldest"] as const;

const page = Schema.Literals(["plan", "recipes", "shopping", "groceries", "messages"]);

const mode = Schema.Literals(["list", "focus", "builder", "arrange"]);

const sort = Schema.Literals(recipeSorts);

const text = Schema.optional(Schema.String);

const detail = {
  view: Schema.optional(
    Schema.Literals([
      "recipe",
      "editor",
      "meal",
      "grocery",
      "collection",
      "collections",
      "import",
      "chatgpt",
      "shopping-recipes",
      "shopping-lists",
      // The cooking agenda for `date`: a view of the plan page, not a dialog.
      "cook",
    ]),
  ),
  id: text,
  meal: text,
  recipe: text,
  date: text,
  scale: Schema.optional(Schema.Number),
};

const search = {
  week: text,
  list: text,
  mode: Schema.optional(mode),
  collection: text,
  search: text,
  sort: Schema.optional(sort),
  ...detail,
};

/** The hash router owns only shareable state. Drafts and pending writes never enter browser history. */
export const Routes = RouterRoute.union({
  plan: RouterRoute.make("/plan", { search }),
  recipes: RouterRoute.make("/recipes", { search }),
  shopping: RouterRoute.make("/shopping", { search }),
  groceries: RouterRoute.make("/groceries", { search }),
  messages: RouterRoute.make("/messages", { search }),
  fallback: RouterRoute.make("/*"),
});

// Browser telemetry reads the first route before BrowserRouter.layerHash starts.
Routes.setBase("#");

/** Selected defaults for inactive tabs stay in memory until the next browser traversal. */
export const LocationState = Schema.Struct({
  page,
  week: Schema.String,
  mode,
  collection: Schema.String,
  sort,
  search: Schema.String,
  list: text,
  ...detail,
});

/** Saved navigation state; merging undefined clears a dialog or list selection. */
export type Route = { -readonly [K in keyof typeof LocationState.Type]: (typeof LocationState.Type)[K] };

/** Top-level tab. */
export type Page = Route["page"];

/** A shareable dialog. */
export type View = NonNullable<Route["view"]>;

/** Selected recipe order. */
export type RecipeSort = Route["sort"];

/** Normalize both old and new links, falling back per invalid field. */
export function readRoute(hash = location.hash): Route {
  const parsed = Option.getOrUndefined(Routes.parse(hash));
  const route = parsed && parsed._tag !== "fallback" ? parsed : Routes.plan();
  const { week, mode, view, collection, sort, search, list, scale, id, meal, recipe, date } = route.search;

  return {
    page: route._tag,
    week: week && validDate(week) ? weekStart(week) : weekStart(),
    mode: mode ?? "list",
    collection: collection || "all",
    sort: sort ?? "az",
    search: search || "",
    list: list || undefined,
    scale: scale && scale > 0 && scale <= 100 ? scale : undefined,
    view,
    id: id || undefined,
    meal: meal || undefined,
    recipe: recipe || undefined,
    date: date && validDate(date) ? date : undefined,
  };
}

/** Exclude inactive tabs and defaults from the URL without losing them from the current model. */
export function destination({
  page,
  week,
  list,
  mode,
  collection,
  sort,
  search,
  view,
  id,
  meal,
  recipe,
  date,
  scale,
}: Route) {
  const catalog = page === "recipes" || page === "groceries";

  return Routes[page]({
    search: {
      week: page === "plan" ? week : undefined,
      list: page === "shopping" ? list : undefined,
      mode: page === "shopping" && mode !== "list" ? mode : undefined,
      collection: catalog && collection !== "all" ? collection : undefined,
      search: (catalog || (page === "shopping" && mode === "builder")) && search ? search : undefined,
      sort: page === "recipes" && sort !== "az" ? sort : undefined,
      ...(view && { view, id, meal, recipe, date, scale: view === "recipe" ? scale : undefined }),
    },
  });
}

/** Print a shareable hash without browser query parameters. */
export function routeHash(route: Route) {
  return Routes.print(destination(route));
}

/** Reconstructs a root URL from the parsed route, excluding auth queries and unknown URL fields. */
export function shareURL(): string {
  return `${location.origin}/${routeHash(readRoute())}`;
}

/** Uses native sharing, falling back to clipboard except on cancellation; clipboard failures reject. */
export async function shareLocation(): Promise<"shared" | "copied" | "cancelled"> {
  const url = shareURL();

  if (navigator.share) {
    try {
      await navigator.share({ title: "Hearth", url });

      return "shared";
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return "cancelled";
      // Some installed browsers expose share but cannot deliver it; still allow copying.
    }
  }

  await navigator.clipboard.writeText(url);

  return "copied";
}
