import { ListSwitcher, listName } from "../ShoppingLists";
import { ArrowRight, BookOpen, ExternalLink, ListChecks, Plus, Search, ShoppingBasket } from "lucide-react";
import { dateKey } from "../domain";
import { ShoppingItems } from "../ShoppingItems";
import type { Hearth } from "../App";

/** iPad and iPhone shopping list page. */
export function ShoppingPage({ hearth }: { hearth: Hearth }) {
  const {
    addExistingGrocery,
    addToList,
    aisles,
    arranging,
    builderSearch,
    busy,
    catalog,
    closeExtraMatches,
    createExtraGrocery,
    createList,
    currentList,
    data,
    editExtra,
    extra,
    extraAisle,
    extraInput,
    extraMatches,
    isChecked,
    listBuilder,
    listEntries,
    navigate,
    removeFromList,
    renameAisle,
    saveOrder,
    savePackages,
    setError,
    setExtraAisle,
    setModal,
    setSearch,
    shoppingMode,
    shoppingPending,
    submitExtra,
    toggleChecked,
    totalCompleted,
    totalItems,
    updateRoute,
    visibleItems,
  } = hearth;

  return (
    <>
      {/* The tab root is the only place a list is chosen; Builder, Shop Mode and Add from meals use it. */}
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
        <div className="shopping-summary">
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
          <div className="shopping-controls">
            {!listBuilder && !shoppingMode && (
              <>
                <button
                  className="secondary"
                  disabled={busy || shoppingPending > 0}
                  onClick={() => {
                    setError("");
                    setModal({ kind: "shopping-recipes" });
                  }}
                >
                  <BookOpen size={16} /> Add from meals
                </button>
                <a className="secondary" href="#recipe-checklist" target="_blank" rel="noopener noreferrer">
                  <ListChecks size={16} /> Recipe checklist <ExternalLink size={14} />
                </a>
              </>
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
                {shoppingMode ? "Exit" : "Shop Mode"}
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
                {listBuilder ? "Exit Builder" : "List Builder"}
              </button>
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
        <div className="shopping-layout">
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
                    ? "Add groceries from your meals, open List Builder, or add an item below."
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
          <aside className="shopping-side">
            <section className="extras-panel">
              <h2>Add an item</h2>
              <p>
                Add anything to the {listName(currentList)} list. New items are saved to Groceries for next
                time.
              </p>
              <form
                className="extra-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void submitExtra();
                }}
              >
                <input
                  ref={extraInput}
                  aria-label="New household item"
                  placeholder="e.g. coffee, apples, oat milk"
                  required
                  maxLength={150}
                  value={extra}
                  onChange={(event) => editExtra(event.target.value)}
                />
                <input
                  className="extra-aisle"
                  aria-label="Aisle for this item (optional)"
                  placeholder="Aisle (optional)"
                  list="extra-aisles"
                  maxLength={150}
                  value={extraAisle}
                  onChange={(event) => setExtraAisle(event.target.value)}
                />
                <datalist id="extra-aisles">
                  {aisles.map((aisle) => (
                    <option key={aisle} value={aisle} />
                  ))}
                </datalist>
                <button
                  className="primary"
                  aria-label="Add household item"
                  disabled={busy || shoppingPending > 0 || !extra.trim() || extraMatches !== null}
                >
                  <Plus size={18} />
                </button>
              </form>
              {extraMatches && (
                <div className="extra-matches" role="group" aria-labelledby="extra-matches-title">
                  <h3 id="extra-matches-title">Did you mean…</h3>
                  {extraMatches.map((item, index) => {
                    const entry = listEntries.find((candidate) => candidate.groceryId === item.id);

                    return (
                      <button
                        type="button"
                        className="extra-match"
                        key={item.id}
                        aria-label={`Use existing ${item.name}`}
                        aria-describedby={`extra-match-${index}`}
                        autoFocus={index === 0}
                        disabled={busy}
                        onClick={() => addExistingGrocery(item)}
                      >
                        <span>
                          <strong>{item.name}</strong>
                          <small id={`extra-match-${index}`}>
                            {item.aisle ? `Aisle ${item.aisle}` : "No aisle"}
                            {entry ? " · On this list" : ""}
                          </small>
                        </span>
                        <span className="extra-match-use">Use</span>
                      </button>
                    );
                  })}
                  <div className="extra-match-actions">
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy || shoppingPending > 0}
                      onClick={() => void createExtraGrocery()}
                    >
                      <Plus size={16} /> Create “{extra.trim()}”
                    </button>
                    <button type="button" className="text-button" onClick={closeExtraMatches}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </section>
          </aside>
        </div>
      )}
    </>
  );
}
