import { Effect, Schema } from "effect";
import { Command } from "effect/ui";
import { feedbackURL } from "../feedback-contract";
import { readableDate } from "../format";
import { readRoute } from "../navigation";
import { Action, LocationState } from "./State";

/** Captures the page before opening the transient ticket dialog. */
export const Capture = Command.make(
  "CaptureFeedback",
  {
    args: {
      route: LocationState,
      collection: Schema.optional(Schema.String),
      date: Schema.optional(Schema.String),
    },
  },
  ({ route: { page, week, mode }, collection, date }) =>
    Effect.sync(() => {
      const listBuilder = mode === "builder";
      const shoppingMode = mode === "focus";
      const url = feedbackURL(location.href);
      // Derive structured fields from the redacted URL too: a search could contain a token.
      const capturedRoute = readRoute(new URL(url).hash);

      return Action.Opened({
        modal: {
          kind: "feedback",
          context: {
            app: { name: "Hearth", build: import.meta.env.HEARTH_BUILD_VERSION },
            page: {
              name: page,
              url,
              detail: (page === "plan"
                ? `Meal plan · week of ${readableDate(week)}`
                : page === "recipes"
                  ? `Recipes${collection ? ` · ${collection}` : ""}`
                  : page === "shopping"
                    ? `Shopping list${date ? ` ${date}` : ""} · ${listBuilder ? "Build list" : shoppingMode ? "Shopping mode" : "My list"}`
                    : page === "messages"
                      ? "Marcus"
                      : "Groceries"
              ).slice(0, 300),
              view: {
                week: capturedRoute.week,
                mode: capturedRoute.mode,
                // Feedback schema v2 still carries the retired Hide checked toggle and recipe checklist.
                hideChecked: false,
                collection: capturedRoute.collection.slice(0, 200),
                search: capturedRoute.search.slice(0, 300),
                selected: [],
                checklist: false,
              },
            },
            browser: {
              userAgent: navigator.userAgent.slice(0, 1000),
              language: navigator.language.slice(0, 50),
              timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone.slice(0, 100),
              display:
                matchMedia("(display-mode: standalone)").matches ||
                ("standalone" in navigator && navigator.standalone === true)
                  ? "standalone"
                  : "browser",
              viewport: { width: innerWidth, height: innerHeight, pixelRatio: devicePixelRatio },
              touchPoints: navigator.maxTouchPoints,
              pointer: matchMedia("(pointer: coarse)").matches
                ? "coarse"
                : matchMedia("(pointer: fine)").matches
                  ? "fine"
                  : "none",
              online: navigator.onLine,
            },
          },
        },
      });
    }),
);
