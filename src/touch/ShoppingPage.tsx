import { ListSwitcher } from "../ShoppingLists";
import { ArrowRight, BookOpen, List, ListChecks, Plus, Search, ShoppingBasket } from "lucide-react";
import { useEffect, useState } from "react";
import { dateKey, newGrocery, type GroceryItem } from "../domain";
import { ShoppingItems } from "../ShoppingItems";
import type { Hearth } from "../App";

/** Typing pause before the add-item search runs, so each keystroke does not reshuffle the results. */
const searchDelay = 200;

/** iPad and iPhone shopping list page. */
export function ShoppingPage({ hearth }: { hearth: Hearth }) {
  const {
    addExistingGrocery,
    addToList,
    arranging,
    builderSearch,
    busy,
    catalog,
    createList,
    currentList,
    data,
    editExtra,
    extra,
    extraInput,
    findExtraMatches,
    isChecked,
    listBuilder,
    listEntries,
    navigate,
    removeFromList,
    renameAisle,
    saveOrder,
    savePackages,
    setError,
    setModal,
    setSearch,
    shoppingMode,
    shoppingPending,
    toggleChecked,
    totalCompleted,
    totalItems,
    updateRoute,
    visibleItems,
  } = hearth;

  // The add-item field doubles as a live search of saved groceries; null means no search has run.
  const [found, setFound] = useState<ReturnType<typeof findExtraMatches> | null>(null);

  useEffect(() => {
    if (!extra.trim()) return setFound(null);
    const timer = setTimeout(() => setFound(findExtraMatches(extra)), searchDelay);

    return () => clearTimeout(timer);
  }, [extra, data.groceries]);

  // A new grocery opens the editor, prefilled with the typed name, to set its aisle and package.
  const createNew = () => setModal({ kind: "grocery", item: newGrocery(extra.trim()), addToList: true });

  /** Puts a saved grocery on the list, then clears the search for the next item. */
  const addFound = (item: GroceryItem) => {
    addExistingGrocery(item);
    editExtra("");
    extraInput.current?.focus();
  };

  return (
    <>
      {/* The tab root is the only place a list is chosen; Builder, Shop Mode, Add from meals and Add an item use it. */}
      {currentList && !shoppingMode && !listBuilder && (
        <ListSwitcher
          lists={data.shoppingLists}
          items={data.shoppingItems}
          current={currentList}
          busy={busy || shoppingPending > 0}
          select={(list) => updateRoute({ list: list.id })}
          create={createList}
          manage={() => {
            setError("");
            setModal({ kind: "shopping-lists" });
          }}
        />
      )}
      {currentList && (
        // One row: Add from meals on the left; Shop Mode, then the item count, on the right.
        <div className="shopping-summary summary-row">
          {/* Arranging the route needs only the aisles; Done in the header returns to the list. */}
          {!arranging && (
            <div className="shopping-controls">
              {!listBuilder && !shoppingMode && (
                <button
                  className="secondary"
                  aria-label="Add from meals"
                  disabled={busy || shoppingPending > 0}
                  onClick={() => {
                    setError("");
                    setModal({ kind: "shopping-recipes" });
                  }}
                >
                  {/* Ingredients go from the recipe book to the list. */}
                  <span className="book-to-list" aria-hidden="true">
                    <BookOpen size={16} />
                    <ArrowRight size={12} />
                    <List size={16} />
                  </span>
                </button>
              )}
              {!shoppingMode && (
                <button
                  className={listBuilder ? "primary" : "secondary"}
                  aria-label={listBuilder ? "Exit List Builder" : "List Builder"}
                  aria-pressed={listBuilder}
                  onClick={() => {
                    // The URL keeps search only in the builder; clear the in-memory copy too so reopening starts unfiltered.
                    updateRoute({ mode: listBuilder ? "list" : "builder", search: "" });
                  }}
                >
                  <ListChecks size={16} />
                  {/* Narrow phones keep only the icon until the builder is open, so the row fits. */}
                  {listBuilder ? "Exit Builder" : <span className="builder-label">List Builder</span>}
                </button>
              )}
              {!listBuilder && (
                <button
                  className={shoppingMode ? "primary" : "secondary"}
                  aria-label={shoppingMode ? "Exit shopping mode" : "Shopping mode"}
                  aria-pressed={shoppingMode}
                  onClick={() => {
                    updateRoute({ mode: shoppingMode ? "list" : "focus" });
                  }}
                >
                  <ShoppingBasket size={16} />
                  {/* Entering is icon-only to save room; the way out keeps its word. */}
                  {shoppingMode && "Exit"}
                </button>
              )}
            </div>
          )}
          <div role="status" className={listBuilder || shoppingMode ? "sr-only" : undefined}>
            <strong className={shoppingPending > 0 ? "shopping-save-status" : undefined}>
              {shoppingPending > 0
                ? "Saving…"
                : totalItems === 0
                  ? "Empty list"
                  : !shoppingMode
                    ? `${totalItems} ${totalItems === 1 ? "item" : "items"}`
                    : totalCompleted === totalItems
                      ? "All done!"
                      : `${totalItems - totalCompleted} left`}
            </strong>
            {shoppingMode && (
              <span>
                {totalCompleted} of {totalItems} checked
              </span>
            )}
          </div>
        </div>
      )}
      {currentList && listBuilder && (
        <div className="builder-toolbar">
          <p className="field-hint builder-hint" id="builder-hint">
            Tap + to add a grocery to this list, or ✓ to take it off.
          </p>
          <label className="search-box">
            <Search size={18} aria-hidden="true" />
            <input
              type="search"
              aria-label="Search grocery items"
              aria-describedby="builder-hint"
              placeholder="Search grocery items"
              value={builderSearch}
              onChange={(event) => setSearch(event.target.value)}
            />
          </label>
        </div>
      )}
      {!currentList ? (
        <div className="empty-state">
          <ShoppingBasket size={32} />
          <h2>No shopping lists yet</h2>
          <p>Create a list for the day you plan to shop, then add groceries from your meals.</p>
          <button className="primary" disabled={busy} onClick={() => void createList(dateKey(new Date()))}>
            <Plus size={16} /> Start a list for today
          </button>
          <button
            className="text-button"
            onClick={() => {
              setError("");
              setModal({ kind: "shopping-lists" });
            }}
          >
            Choose another date <ArrowRight size={15} />
          </button>
        </div>
      ) : (
        <div className={`shopping-layout add-first${arranging ? " is-arranging" : ""}`}>
          {/* On phones and iPads, adding an item comes before the list; Shop Mode keeps only the list. */}
          {!arranging && !shoppingMode && (
            <aside className="shopping-side">
              <section className="extras-panel">
                <h2>Add an item</h2>
                <form
                  className="extra-form"
                  onSubmit={(event) => {
                    event.preventDefault();

                    // Enter adds an exact match; anything else becomes a new grocery for next time.
                    if (shoppingPending > 0) return;
                    const { exact } = findExtraMatches(extra);

                    if (exact) addFound(exact);
                    else createNew();
                  }}
                >
                  <input
                    ref={extraInput}
                    aria-label="New household item"
                    type="search"
                    enterKeyHint="go"
                    placeholder="Search or add, e.g. coffee"
                    required
                    maxLength={150}
                    value={extra}
                    onChange={(event) => editExtra(event.target.value)}
                  />
                  <button
                    className="primary"
                    aria-label="Add household item"
                    disabled={busy || shoppingPending > 0 || !extra.trim()}
                  >
                    <Plus size={18} />
                  </button>
                </form>
                {found && (
                  <div className="extra-matches" role="group" aria-label="Matching groceries">
                    {found.matches.map((item, index) => {
                      const entry = listEntries.find((candidate) => candidate.groceryId === item.id);

                      return (
                        <button
                          type="button"
                          className="extra-match"
                          key={item.id}
                          aria-label={`Use existing ${item.name}`}
                          aria-describedby={`extra-match-${index}`}
                          disabled={busy}
                          onClick={() => addFound(item)}
                        >
                          <span>
                            <strong>{item.name}</strong>
                            <small id={`extra-match-${index}`}>
                              {item.aisle ? `Aisle ${item.aisle}` : "No aisle"}
                              {entry ? " · On this list" : ""}
                            </small>
                          </span>
                          <span className="extra-match-use">Add</span>
                        </button>
                      );
                    })}
                    {!found.exact && (
                      <div className="extra-match-actions">
                        <button
                          type="button"
                          className="secondary"
                          disabled={busy || shoppingPending > 0}
                          onClick={createNew}
                        >
                          <Plus size={16} /> Create “{extra.trim()}”
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </section>
            </aside>
          )}
          <section className="shopping-panel" aria-label="Grocery shopping list">
            <ShoppingItems
              items={visibleItems}
              groceries={data.groceries}
              order={data.shoppingOrder}
              busy={busy || (arranging && shoppingPending > 0)}
              shoppingMode={shoppingMode || listBuilder}
              variant={listBuilder ? "catalog" : shoppingMode ? "shop" : "plan"}
              arranging={arranging}
              checked={isChecked}
              onList={(item) => !!item.entry}
              toggle={toggleChecked}
              add={(item) => addToList(item.grocery)}
              remove={removeFromList}
              saveAmount={(item, packages) => savePackages(currentList, item, packages)}
              saveOrder={saveOrder}
              renameAisle={renameAisle}
              edit={(item) => setModal({ kind: "grocery", item })}
            />
            {listBuilder && catalog.length > 0 && visibleItems.length === 0 && (
              <div className="empty-state" role="status">
                <Search size={32} />
                <h2>No grocery items found</h2>
                <p>Try another item name or clear your search.</p>
              </div>
            )}
            {!arranging && visibleItems.length === 0 && !(listBuilder && catalog.length > 0) && (
              <div className="empty-state">
                <ShoppingBasket size={32} />
                <h2>Nothing on this list yet</h2>
                <p>
                  {catalog.length
                    ? "Add groceries from your meals, open List Builder, or add an item above."
                    : "Add grocery items to build your shopping list."}
                </p>
                <button
                  className="text-button"
                  onClick={() => (catalog.length ? updateRoute({ mode: "builder" }) : navigate("groceries"))}
                >
                  {catalog.length ? "Open List Builder" : "Add grocery items"} <ArrowRight size={15} />
                </button>
              </div>
            )}
          </section>
        </div>
      )}
    </>
  );
}
