import { RecipeChecklist } from "../RecipeChecklist";
import type { Hearth } from "../App";

/** iPad and iPhone recipe checklist page, opened in its own tab from the shopping list. */
export function ChecklistPage({ hearth }: { hearth: Hearth }) {
  const { data, error, loaded, route, search, setSearch, updateRoute } = hearth;

  return (
    <RecipeChecklist
      recipes={data.recipes}
      groceries={data.groceries}
      meals={data.meals}
      loaded={loaded}
      error={error}
      search={search}
      setSearch={setSearch}
      selected={route.selected}
      setSelected={(selected) => updateRoute({ selected }, true)}
      selectedMeals={route.selectedMeals}
      setSelectedMeals={(selectedMeals) => updateRoute({ selectedMeals }, true)}
      showList={route.checklist}
      setShowList={(checklist) => updateRoute({ checklist })}
    />
  );
}
