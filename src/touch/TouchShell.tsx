import { BookOpen, CalendarDays, MessagesSquare, Package, ShoppingBasket } from "lucide-react";
import type { MouseEventHandler, ReactNode } from "react";
import type { Page } from "../navigation";
import { ShareLink } from "../ShareLink";

/** What `TouchApp` places in the iPad and iPhone frame. */
type ShellProps = {
  /** Top-level page being shown; the recipe checklist renders without a shell. */
  page: Exclude<Page, "recipe-checklist">;
  /** Shopping mode or list building, which hide the navigation and header. */
  focused: boolean;
  /** Saved recipe count, or undefined until the household has loaded. */
  recipeCount: number | undefined;
  /** Routes in-app navigation links through the app's history handling; attach to the shell root. */
  onClick: MouseEventHandler<HTMLDivElement>;
  /** Receives the header element kitchen timers render their header controls into. */
  timerHost: (element: HTMLDivElement | null) => void;
  /** Page-specific header actions: the add button and the page options menu. */
  actions: ReactNode;
  /** Main page content, below the header. */
  children: ReactNode;
  /** Kitchen timers, toasts, and dialogs, rendered after the main region. */
  overlays: ReactNode;
};

/**
 * iPad and iPhone frame: sidebar navigation that collapses to a bottom tab bar on narrow
 * screens, and the page header. Desktop renders `DesktopShell` instead, so desktop changes
 * never reach this frame.
 */
export function TouchShell({
  page,
  focused,
  recipeCount,
  onClick,
  timerHost,
  actions,
  children,
  overlays,
}: ShellProps) {
  return (
    <div className={`app-shell${focused ? " shopping-mode" : ""}`} onClick={onClick}>
      <aside className="sidebar">
        <a className="brand" href="#plan" aria-label="Hearth meal plan">
          <img src="/brand/logo.svg" alt="Hearth" width="184" height="50" />
        </a>
        <nav aria-label="Main navigation">
          <a
            href="#plan"
            aria-current={page === "plan" ? "page" : undefined}
            className={page === "plan" ? "active" : ""}
          >
            <CalendarDays size={19} /> <span className="nav-label">Meal plan</span>{" "}
            <span className="nav-dot" />
          </a>
          <a
            href="#recipes"
            aria-current={page === "recipes" ? "page" : undefined}
            className={page === "recipes" ? "active" : ""}
          >
            <BookOpen size={19} /> <span className="nav-label">Recipes</span>{" "}
            {recipeCount !== undefined && <span className="nav-count">{recipeCount}</span>}
          </a>
          <a
            href="#shopping"
            aria-current={page === "shopping" ? "page" : undefined}
            className={page === "shopping" ? "active" : ""}
          >
            <ShoppingBasket size={19} /> <span className="nav-label">Shopping list</span>
          </a>
          <a
            href="#groceries"
            aria-current={page === "groceries" ? "page" : undefined}
            className={page === "groceries" ? "active" : ""}
          >
            <Package size={19} /> <span className="nav-label">Groceries</span>
          </a>
          <a
            href="#messages"
            aria-current={page === "messages" ? "page" : undefined}
            className={page === "messages" ? "active" : ""}
          >
            <MessagesSquare size={19} /> <span className="nav-label">Marcus</span>
          </a>
        </nav>
      </aside>
      <main>
        <header className="topbar">
          <a className="mobile-brand" href="#plan" aria-label="Hearth meal plan">
            <img src="/brand/icon-small.svg" alt="Hearth" width="28" height="28" />
          </a>
          {/* The plan's title repeats the active tab, so it stays only for assistive technology. */}
          <h1 className={page === "plan" ? "sr-only" : undefined}>
            {page === "plan"
              ? "Meal plan"
              : page === "recipes"
                ? "Recipes"
                : page === "groceries"
                  ? "Groceries"
                  : page === "messages"
                    ? "Marcus"
                    : "Shopping list"}
          </h1>
          <div className="timer-slot" ref={timerHost} />
          {page !== "plan" && <ShareLink compact />}
          {actions}
        </header>
        {children}
      </main>
      {overlays}
    </div>
  );
}
