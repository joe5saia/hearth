import { KitchenTimers } from "../KitchenTimers";
import { ArrowRight, Check, CookingPot, Sprout } from "lucide-react";
import type { Hearth } from "../App";
import { Dialogs } from "./Dialogs";
import { GroceriesPage } from "./GroceriesPage";
import { MessagesPage } from "./MessagesPage";
import { HeaderActions } from "./HeaderActions";
import { PlanPage } from "./PlanPage";
import { RecipesPage } from "./RecipesPage";
import { ShoppingPage } from "./ShoppingPage";
import { DesktopShell } from "./DesktopShell";

// MIGRATION(effect-ui/markup): Port each view file to one `h`-builder file with the same tags, classes,
// attributes, text and child order; the CSS, the Playwright smokes and telemetry all select on today's
// markup. No restructuring during the port. The icons stay the same lucide drawings: copy the ones in use
// from `lucide-react` 1.90.0 into one `src/icons.ts` of SVG builders with identical attributes, since
// `lucide-react` needs React to render.
/** Desktop app: lays out the shared household state with this family's frame, pages, and dialogs. */
export function DesktopApp({ hearth }: { hearth: Hearth }) {
  const {
    busy,
    data,
    error,
    followAppLink,
    listBuilder,
    loadSampleWeek,
    loaded,
    modal,
    page,
    retryLoad,
    runUndo,
    setTimerHeaderHost,
    shoppingMode,
    timerDialogHost,
    timerHeaderHost,
    toast,
    undo,
  } = hearth;

  return (
    <DesktopShell
      page={page}
      focused={page === "shopping" && (shoppingMode || listBuilder)}
      recipeCount={loaded ? data.recipes.length : undefined}
      onClick={followAppLink}
      timerHost={setTimerHeaderHost}
      actions={<HeaderActions hearth={hearth} />}
      overlays={
        <>
          <KitchenTimers
            host={timerDialogHost ?? timerHeaderHost}
            recipeName={modal?.kind === "recipe" ? modal.recipe.title : ""}
            interactive={modal?.kind !== "meal"}
          />
          {toast && (
            <div className="toast" role="status">
              <Check size={17} />
              {toast}
            </div>
          )}
          {undo && !toast && (
            <div className="toast" role="status">
              <Check size={17} />
              <span className="toast-message">{undo.message}</span>
              <button className="toast-undo" onClick={runUndo}>
                Undo
              </button>
            </div>
          )}
          <Dialogs hearth={hearth} />
        </>
      }
    >
      {error && !modal && (
        <div className="error" role="alert">
          {error} <button onClick={retryLoad}>Retry</button>
        </div>
      )}
      {!loaded ? (
        <div className="empty-state">
          <CookingPot size={40} />
          <h2>{error ? "Let’s reconnect" : "Setting the table…"}</h2>
          <p>{error || "Your recipes and plans will be right here."}</p>
        </div>
      ) : (
        <>
          {page === "groceries" && <GroceriesPage hearth={hearth} />}
          {data.recipes.length === 0 && (page === "plan" || page === "recipes") && (
            <section className="welcome">
              <Sprout size={36} />
              <div>
                <h2>Welcome to your everyday table.</h2>
                <p>Start with a family favorite, or explore a sample week with six recipes.</p>
              </div>
              <button className="secondary" disabled={busy} onClick={loadSampleWeek}>
                Try a sample week <ArrowRight size={16} />
              </button>
            </section>
          )}
          {page === "plan" && <PlanPage hearth={hearth} />}
          {page === "recipes" && <RecipesPage hearth={hearth} />}
          {page === "shopping" && <ShoppingPage hearth={hearth} />}
          {page === "messages" && <MessagesPage />}
        </>
      )}
    </DesktopShell>
  );
}
