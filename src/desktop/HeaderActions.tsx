import { Check, MessageCircle, MoreHorizontal, Pencil, Plus, SlidersHorizontal } from "lucide-react";
import { newGrocery } from "../domain";
import type { Hearth } from "../App";

/** Desktop page header actions: the page's add button and its options menu. */
export function HeaderActions({ hearth }: { hearth: Hearth }) {
  const {
    addMeal,
    arranging,
    busy,
    fileTicket,
    newRecipe,
    page,
    pageOptions,
    setError,
    setModal,
    updateRoute,
  } = hearth;

  return (
    <>
      {page === "plan" ? (
        <button className="primary page-add" aria-label="Add a meal" onClick={() => addMeal()}>
          <Plus size={17} /> <span>Add meal</span>
        </button>
      ) : page === "recipes" ? (
        <button className="primary page-add" aria-label="Add a recipe" onClick={newRecipe}>
          <Plus size={17} /> <span>Add recipe</span>
        </button>
      ) : page === "groceries" ? (
        <button
          className="primary page-add"
          aria-label="Add grocery item"
          disabled={busy}
          onClick={() => setModal({ kind: "grocery", item: newGrocery() })}
        >
          <Plus size={17} /> <span>Add item</span>
        </button>
      ) : page === "shopping" && arranging ? (
        // Stays in the sticky header while a long route scrolls.
        <button className="primary page-done" onClick={() => updateRoute({ mode: "list" })}>
          <Check size={17} /> Done
        </button>
      ) : null}
      <details className="page-options" data-dismiss>
        <summary ref={pageOptions} aria-label="Page options">
          <MoreHorizontal size={20} />
        </summary>
        <div className="page-options-menu">
          <button
            onClick={(event) => {
              event.currentTarget.closest("details")?.removeAttribute("open");
              fileTicket();
            }}
          >
            <Pencil size={16} /> File a ticket
          </button>
          {page === "shopping" && (
            <>
              <button
                aria-pressed={arranging}
                onClick={(event) => {
                  event.currentTarget.closest("details")?.removeAttribute("open");
                  updateRoute({ mode: arranging ? "list" : "arrange" });
                }}
              >
                <SlidersHorizontal size={16} /> {arranging ? "Done arranging" : "Arrange route"}
              </button>
            </>
          )}
          {page === "recipes" && (
            <>
              <button
                onClick={(event) => {
                  event.currentTarget.closest("details")?.removeAttribute("open");
                  setError("");
                  setModal({ kind: "collections" });
                }}
              >
                <SlidersHorizontal size={16} /> Manage collections
              </button>
            </>
          )}
          <button
            aria-label="Use Hearth in ChatGPT"
            onClick={(event) => {
              event.currentTarget.closest("details")?.removeAttribute("open");
              setModal({ kind: "chatgpt" });
            }}
          >
            <MessageCircle size={18} /> Use Hearth in ChatGPT
          </button>
        </div>
      </details>
    </>
  );
}
