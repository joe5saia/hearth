import { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { dateKey } from "../../domain";

/** Keep adjacent text nodes separate in these client-only views: merging them changes Chromium's glyph spacing. */
export function textRuns<M, E, N>(element: Html.Element<M, never, E, N>, ...runs: (string | number)[]) {
  const node = View.build(element, []);

  return { ...node, children: [...node.children, ...runs.map((run) => View.text(String(run)))] };
}

/** Formats a list date as a weekday and day, adding the year only when it differs from today's. */
export function listDate(date: string, today = dateKey(new Date())) {
  const options: Intl.DateTimeFormatOptions = { weekday: "short", month: "short", day: "numeric" };

  if (date.slice(0, 4) !== today.slice(0, 4)) options.year = "numeric";

  return new Date(`${date}T12:00:00`).toLocaleDateString("en-US", options);
}

/** Names a list by its date and optional label, as shown in pickers and headings. */
export function listName(list: { date: string; label: string }) {
  return `${listDate(list.date)}${list.label ? ` · ${list.label}` : ""}`;
}
