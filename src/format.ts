import { type MealDraft } from "./domain";

/** Formats a calendar date in US English at local noon, so time zones never shift the day. */
export const readableDate = (
  date: MealDraft["date"],
  options: Intl.DateTimeFormatOptions = { month: "long", day: "numeric" },
) => new Date(`${date}T12:00:00`).toLocaleDateString("en-US", options);
