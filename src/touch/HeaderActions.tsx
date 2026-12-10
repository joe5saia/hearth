import {
  ArrowDownToLine,
  CalendarCheck,
  MessageCircle,
  MoreHorizontal,
  Package,
  Pencil,
  Plus,
  SlidersHorizontal,
} from "lucide-react";
import { dateKey, newGrocery } from "../domain";
import type { Hearth } from "../App";

/** iPad and iPhone page header actions: the page's add button and its options menu. */
export function HeaderActions({ hearth }: { hearth: Hearth }) {
  const {
    arranging,
    busy,
    fileTicket,
    jumpToDate,
    navigate,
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
        // Each day's plus button adds meals here, so the header keeps only the jump back to today.
        <button
          className="icon-button page-today"
          aria-label="Go to today"
          title="Today"
          onClick={() => jumpToDate(dateKey(new Date()))}
        >
          <CalendarCheck size={20} />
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
              <button
                onClick={(event) => {
                  event.currentTarget.closest("details")?.removeAttribute("open");
                  navigate("groceries");
                }}
              >
                <Package size={16} /> Manage grocery items
              </button>
            </>
          )}
          {page === "recipes" && (
            <>
              <button
                onClick={(event) => {
                  event.currentTarget.closest("details")?.removeAttribute("open");
                  setError("");
                  setModal({ kind: "import" });
                }}
              >
                <ArrowDownToLine size={16} /> Import recipe
              </button>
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
