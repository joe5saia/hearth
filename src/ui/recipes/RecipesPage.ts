import { matchesRecipeSearch } from "../../domain";
import { icon } from "../../icons";
import { recipeSorts } from "../../navigation";
import { Photo } from "../Photo";
import { Action, type Builder, type State } from "../State";

/** Both layouts use the route as the source of the search, collection filter and sort order. */
export function RecipesPage(h: Builder, { data, route }: State) {
  const { search, collection, sort } = route;
  const selected = data.collections.find((entry) => entry.id === collection);
  const addedOrder = new Map(data.recipesAdded.map((id, index) => [id, index]));
  const titles = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

  const matchingRecipes = data.recipes
    .filter(
      (recipe) =>
        matchesRecipeSearch(recipe, search) &&
        (collection === "uncollected" ? !recipe.category : !selected || recipe.category === selected.name),
    )
    .sort((a, b) => {
      const byTitle = titles.compare(a.title, b.title);

      if (sort === "az") return byTitle;

      if (sort === "za") return -byTitle;
      const added = (addedOrder.get(a.id) ?? addedOrder.size) - (addedOrder.get(b.id) ?? addedOrder.size);

      return (sort === "newest" ? -added : added) || byTitle;
    });

  return [
    h.div.class("recipe-toolbar").children(
      h.label.class("search-box").children(
        icon(h, "Search", 18),
        h.input
          .attrs({ "aria-label": "Search recipes", placeholder: "Search recipes" })
          .value(search)
          .on("input", ({ value }) => Action.ChangedRoute({ patch: { search: value }, replace: true })),
      ),
      h.label.class("collection-filter").children(
        h.span.class("sr-only").children("Collection"),
        icon(h, "BookOpen", 17),
        h.select
          .attr("aria-label", "Filter by collection")
          .value(selected || collection === "uncollected" ? collection : "all")
          .on("change", ({ value }) => Action.ChangedRoute({ patch: { collection: value } }))
          .children(
            h.option.attr("value", "all").children("All recipes"),
            h.option.attr("value", "uncollected").children("Uncollected"),
            data.collections.map((entry) =>
              h.option.key(entry.id).attr("value", entry.id).children(entry.name),
            ),
          ),
        icon(h, "ChevronDown", 16),
      ),
      h.label.class("recipe-sort").children(
        h.span.class("sr-only").children("Sort"),
        icon(h, "ArrowUpDown", 17),
        h.select
          .attr("aria-label", "Sort recipes")
          .value(sort)
          .on("change", ({ value }) =>
            Action.ChangedRoute({
              patch: { sort: recipeSorts.find((candidate) => candidate === value) ?? "az" },
            }),
          )
          .children(
            h.option.attr("value", "az").children("A–Z"),
            h.option.attr("value", "za").children("Z–A"),
            h.option.attr("value", "newest").children("Newest"),
            h.option.attr("value", "oldest").children("Oldest"),
          ),
        icon(h, "ChevronDown", 16),
      ),
    ),
    h.p
      .class("muted small")
      .children(
        `${matchingRecipes.length} ${matchingRecipes.length === 1 ? "recipe" : "recipes"}`,
        selected && ` · ${selected.name}`,
      ),
    h.div.class("recipe-list").children(
      matchingRecipes.map((recipe) =>
        h.article
          .key(recipe.id)
          .class("recipe-row")
          .children(
            h.button
              .class("recipe-row-main")
              .on("click", Action.Opened({ modal: { kind: "recipe", recipe } }))
              .children(
                Photo(h, { key: recipe.id, recipe, sizes: "200px" }),
                h.div(
                  h.span.class("category-label").children(recipe.category || "Uncollected"),
                  h.h2(recipe.title),
                  h.p(recipe.description),
                  h.div
                    .class("row-meta")
                    .children(
                      h.span(icon(h, "Clock3", 14), `${recipe.minutes} min`),
                      h.span(icon(h, "Users", 14), `${recipe.servings} servings`),
                      h.span(`${recipe.ingredients.length} ingredients`),
                    ),
                ),
              ),
            h.div.class("recipe-row-actions").children(
              h.button
                .class("secondary small-button")
                .on("click", Action.StartedMeal({ recipeId: recipe.id }))
                .children(icon(h, "Plus", 15), " Add to plan"),
            ),
          ),
      ),
    ),
    matchingRecipes.length === 0 &&
      h.div
        .class("empty-state")
        .children(
          icon(h, "BookOpen", 32),
          h.h2(search ? "No recipes found" : "Your collection starts here"),
          h.p(search ? "Try another name or ingredient." : "Add a recipe you love to cook."),
        ),
  ];
}
