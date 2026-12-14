import { type MealDraft } from "./domain";

// The plan repeats the same few label formats across all rendered weeks.
const dateFormats = new Map<string, Intl.DateTimeFormat>();

/** Formats a calendar day in US English, independent of the device time zone. */
export const readableDate = (
  date: MealDraft["date"],
  options: Intl.DateTimeFormatOptions = { month: "long", day: "numeric" },
) => {
  const key = JSON.stringify(options);
  let format = dateFormats.get(key);

  if (!format) {
    format = new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" });
    dateFormats.set(key, format);
  }

  return format.format(new Date(`${date}T12:00:00Z`));
};
