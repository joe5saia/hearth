import {
  ArrowUpDown,
  BookOpen,
  ChevronDown,
  Clock3,
  Minus,
  Plus,
  Search,
  ThumbsDown,
  ThumbsUp,
  Users,
} from "lucide-react";
import { Photo } from "../Photo";
import type { Hearth } from "../App";

/** iPad and iPhone recipe collection page. */
export function RecipesPage({ hearth }: { hearth: Hearth }) {
  const {
    addMeal,
    busy,
    collectionFilter,
    data,
    matchingRecipes,
    rateRecipe,
    recipeSort,
    search,
    selectedCollection,
    setCollectionFilter,
    setModal,
    setRecipeSort,
    setSearch,
  } = hearth;

  return (
    <>
      <div className="recipe-toolbar">
        <label className="search-box">
          <Search size={18} />
          <input
            aria-label="Search recipes"
            placeholder="Search recipes"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <label className="collection-filter">
          <span className="sr-only">Collection</span>
          <BookOpen size={17} aria-hidden="true" />
          <select
            aria-label="Filter by collection"
            value={
              selectedCollection
                ? collectionFilter
                : collectionFilter === "uncollected"
                  ? "uncollected"
                  : "all"
            }
            onChange={(event) => setCollectionFilter(event.target.value)}
          >
            <option value="all">All recipes</option>
            <option value="uncollected">Uncollected</option>
            {data.collections.map((collection) => (
              <option key={collection.id} value={collection.id}>
                {collection.name}
              </option>
            ))}
          </select>
          <ChevronDown size={16} aria-hidden="true" />
        </label>
        <label className="recipe-sort">
          <span className="sr-only">Sort</span>
          <ArrowUpDown size={17} aria-hidden="true" />
          <select
            aria-label="Sort recipes"
            value={recipeSort}
            onChange={(event) => setRecipeSort(event.target.value)}
          >
            <option value="az">A–Z</option>
            <option value="za">Z–A</option>
            <option value="newest">Newest</option>
            <option value="oldest">Oldest</option>
          </select>
          <ChevronDown size={16} aria-hidden="true" />
        </label>
      </div>
      <p className="muted small">
        {matchingRecipes.length} {matchingRecipes.length === 1 ? "recipe" : "recipes"}
        {selectedCollection && ` · ${selectedCollection.name}`}
      </p>
      <div className="recipe-list">
        {matchingRecipes.map((recipe) => (
          <article className="recipe-row" key={recipe.id}>
            <button className="recipe-row-main" onClick={() => setModal({ kind: "recipe", recipe })}>
              {/* 146 × 113 px; a 16:9 photo covering it is 200 px wide. */}
              <Photo recipe={recipe} sizes="200px" />
              <div>
                <span className="category-label">{recipe.category || "Uncollected"}</span>
                <h2>{recipe.title}</h2>
                <p>{recipe.description}</p>
                <div className="row-meta">
                  <span>
                    <Clock3 size={14} />
                    {recipe.minutes} min
                  </span>
                  <span>
                    <Users size={14} />
                    {recipe.servings} servings
                  </span>
                  <span>{recipe.ingredients.length} ingredients</span>
                </div>
              </div>
            </button>
            <div className="recipe-row-actions">
              <details className="recipe-rating-picker" data-dismiss>
                <summary aria-label={`Rate ${recipe.title}`}>
                  {recipe.rating === "up" ? (
                    <ThumbsUp size={16} />
                  ) : recipe.rating === "down" ? (
                    <ThumbsDown size={16} />
                  ) : (
                    <Minus size={16} />
                  )}
                  {recipe.rating === "up" ? "Liked" : recipe.rating === "down" ? "Disliked" : "Neutral"}
                </summary>
                <div className="recipe-rating" role="group" aria-label={`Rating choices for ${recipe.title}`}>
                  {(["up", "neutral", "down"] as const).map((rating) => (
                    <button
                      key={rating}
                      type="button"
                      className={`rating-${rating}`}
                      aria-label={`${rating === "up" ? "Thumbs up" : rating === "down" ? "Thumbs down" : "Neutral"} for ${recipe.title}`}
                      aria-pressed={recipe.rating === rating}
                      disabled={busy}
                      onClick={(event) => {
                        event.currentTarget.closest("details")?.removeAttribute("open");
                        rateRecipe(recipe, rating);
                      }}
                    >
                      {rating === "up" ? (
                        <ThumbsUp size={16} />
                      ) : rating === "down" ? (
                        <ThumbsDown size={16} />
                      ) : (
                        <Minus size={16} />
                      )}
                    </button>
                  ))}
                </div>
              </details>
              <button className="secondary small-button" onClick={() => addMeal(undefined, recipe.id)}>
                <Plus size={15} /> Add to plan
              </button>
            </div>
          </article>
        ))}
      </div>
      {matchingRecipes.length === 0 && (
        <div className="empty-state">
          <BookOpen size={32} />
          <h2>{search ? "No recipes found" : "Your collection starts here"}</h2>
          <p>{search ? "Try another name or ingredient." : "Add a recipe you love to cook."}</p>
        </div>
      )}
    </>
  );
}
