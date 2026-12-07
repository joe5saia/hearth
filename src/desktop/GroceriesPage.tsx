import { GroceryManager } from "../GroceryManager";
import type { Hearth } from "../App";

/** Desktop groceries catalog page. */
export function GroceriesPage({ hearth }: { hearth: Hearth }) {
  const { busy, data, matchGroceries, search, setModal, setSearch } = hearth;

  return (
    <GroceryManager
      groceries={data.groceries}
      recipes={data.recipes}
      search={search}
      setSearch={setSearch}
      busy={busy}
      edit={(item) => setModal({ kind: "grocery", item })}
      editRecipe={(recipe) => setModal({ kind: "editor", recipe })}
      match={matchGroceries}
    />
  );
}
