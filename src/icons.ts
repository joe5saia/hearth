// Drawings and aliases from lucide-react 1.91.0. ISC and MIT notices: public/lucide-LICENSE.txt.
import type { Html } from "effect/ui/html";

const drawings = {
  ArrowDown: {
    classes: "lucide lucide-arrow-down",
    tags: [
      ["path", { d: "M12 5v14" }],
      ["path", { d: "m19 12-7 7-7-7" }],
    ],
  },
  ArrowDownToLine: {
    classes: "lucide lucide-arrow-down-to-line",
    tags: [
      ["path", { d: "M12 17V3" }],
      ["path", { d: "m6 11 6 6 6-6" }],
      ["path", { d: "M19 21H5" }],
    ],
  },
  ArrowRight: {
    classes: "lucide lucide-arrow-right",
    tags: [
      ["path", { d: "M5 12h14" }],
      ["path", { d: "m12 5 7 7-7 7" }],
    ],
  },
  ArrowUp: {
    classes: "lucide lucide-arrow-up",
    tags: [
      ["path", { d: "m5 12 7-7 7 7" }],
      ["path", { d: "M12 19V5" }],
    ],
  },
  ArrowUpDown: {
    classes: "lucide lucide-arrow-up-down",
    tags: [
      ["path", { d: "m21 16-4 4-4-4" }],
      ["path", { d: "M17 20V4" }],
      ["path", { d: "m3 8 4-4 4 4" }],
      ["path", { d: "M7 4v16" }],
    ],
  },
  BellRing: {
    classes: "lucide lucide-bell-ring",
    tags: [
      ["path", { d: "M10.268 21a2 2 0 0 0 3.464 0" }],
      ["path", { d: "M22 8c0-2.3-.8-4.3-2-6" }],
      [
        "path",
        {
          d: "M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326",
        },
      ],
      ["path", { d: "M4 2C2.8 3.7 2 5.7 2 8" }],
    ],
  },
  BookOpen: {
    classes: "lucide lucide-book-open",
    tags: [
      ["path", { d: "M12 5v16" }],
      [
        "path",
        {
          d: "M20.001 19A2 2 0 0 0 22 17V5a2 2 0 0 0-1.999-2L16 3.002A5 5 0 0 0 12 5a5 5 0 0 0-4-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 1.999 2H8a5 5 0 0 1 4 2 5 5 0 0 1 4-2z",
        },
      ],
    ],
  },
  CalendarCheck: {
    classes: "lucide lucide-calendar-check",
    tags: [
      ["path", { d: "M8 2v3" }],
      ["path", { d: "M16 2v3" }],
      ["rect", { x: "3", y: "3", width: "18", height: "18", rx: "2" }],
      ["path", { d: "M3 9h18" }],
      ["path", { d: "m9 15 2 2 4-4" }],
    ],
  },
  CalendarDays: {
    classes: "lucide lucide-calendar-days",
    tags: [
      ["path", { d: "M8 2v3" }],
      ["path", { d: "M16 2v3" }],
      ["rect", { x: "3", y: "3", width: "18", height: "18", rx: "2" }],
      ["path", { d: "M3 9h18" }],
      ["path", { d: "M8 13h.01" }],
      ["path", { d: "M12 13h.01" }],
      ["path", { d: "M16 13h.01" }],
      ["path", { d: "M8 17h.01" }],
      ["path", { d: "M12 17h.01" }],
      ["path", { d: "M16 17h.01" }],
    ],
  },
  Check: { classes: "lucide lucide-check", tags: [["path", { d: "M20 6 9 17l-5-5" }]] },
  ChevronDown: { classes: "lucide lucide-chevron-down", tags: [["path", { d: "m6 9 6 6 6-6" }]] },
  ChevronLeft: { classes: "lucide lucide-chevron-left", tags: [["path", { d: "m15 18-6-6 6-6" }]] },
  ChevronRight: { classes: "lucide lucide-chevron-right", tags: [["path", { d: "m9 18 6-6-6-6" }]] },
  Clock3: {
    classes: "lucide lucide-clock-3",
    tags: [
      ["circle", { cx: "12", cy: "12", r: "10" }],
      ["path", { d: "M12 6v6h4" }],
    ],
  },
  CookingPot: {
    classes: "lucide lucide-cooking-pot",
    tags: [
      ["path", { d: "M2 12h20" }],
      ["path", { d: "M20 12v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8" }],
      ["path", { d: "m4 8 16-4" }],
      ["path", { d: "m8.86 6.78-.45-1.81a2 2 0 0 1 1.45-2.43l1.94-.48a2 2 0 0 1 2.43 1.46l.45 1.8" }],
    ],
  },
  ExternalLink: {
    classes: "lucide lucide-external-link",
    tags: [
      ["path", { d: "M15 3h6v6" }],
      ["path", { d: "M10 14 21 3" }],
      ["path", { d: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" }],
    ],
  },
  GripVertical: {
    classes: "lucide lucide-grip-vertical",
    tags: [
      ["circle", { cx: "9", cy: "12", r: "1" }],
      ["circle", { cx: "9", cy: "5", r: "1" }],
      ["circle", { cx: "9", cy: "19", r: "1" }],
      ["circle", { cx: "15", cy: "12", r: "1" }],
      ["circle", { cx: "15", cy: "5", r: "1" }],
      ["circle", { cx: "15", cy: "19", r: "1" }],
    ],
  },
  Link2: {
    classes: "lucide lucide-link-horizontal lucide-link-2",
    tags: [
      ["path", { d: "M9 17H7A5 5 0 0 1 7 7h2" }],
      ["path", { d: "M15 7h2a5 5 0 1 1 0 10h-2" }],
      ["line", { x1: "8", x2: "16", y1: "12", y2: "12" }],
    ],
  },
  List: {
    classes: "lucide lucide-list",
    tags: [
      ["path", { d: "M3 5h.01" }],
      ["path", { d: "M3 12h.01" }],
      ["path", { d: "M3 19h.01" }],
      ["path", { d: "M8 5h13" }],
      ["path", { d: "M8 12h13" }],
      ["path", { d: "M8 19h13" }],
    ],
  },
  ListChecks: {
    classes: "lucide lucide-list-checks",
    tags: [
      ["path", { d: "M13 5h8" }],
      ["path", { d: "M13 12h8" }],
      ["path", { d: "M13 19h8" }],
      ["path", { d: "m3 17 2 2 4-4" }],
      ["path", { d: "m3 7 2 2 4-4" }],
    ],
  },
  MapPin: {
    classes: "lucide lucide-map-pin",
    tags: [
      [
        "path",
        {
          d: "M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0",
        },
      ],
      ["circle", { cx: "12", cy: "10", r: "3" }],
    ],
  },
  MessageCircle: {
    classes: "lucide lucide-message-circle",
    tags: [
      [
        "path",
        {
          d: "M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719",
        },
      ],
    ],
  },
  MessagesSquare: {
    classes: "lucide lucide-messages-square",
    tags: [
      [
        "path",
        {
          d: "M16 10a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 14.286V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z",
        },
      ],
      [
        "path",
        {
          d: "M20 9a2 2 0 0 1 2 2v10.286a.71.71 0 0 1-1.212.502l-2.202-2.202A2 2 0 0 0 17.172 19H10a2 2 0 0 1-2-2v-1",
        },
      ],
    ],
  },
  MoreHorizontal: {
    classes: "lucide lucide-ellipsis lucide-more-horizontal",
    tags: [
      ["circle", { cx: "12", cy: "12", r: "1" }],
      ["circle", { cx: "19", cy: "12", r: "1" }],
      ["circle", { cx: "5", cy: "12", r: "1" }],
    ],
  },
  Package: {
    classes: "lucide lucide-package",
    tags: [
      [
        "path",
        {
          d: "M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z",
        },
      ],
      ["path", { d: "M12 22V12" }],
      ["polyline", { points: "3.29 7 12 12 20.71 7" }],
      ["path", { d: "m7.5 4.27 9 5.15" }],
    ],
  },
  Pencil: {
    classes: "lucide lucide-pencil",
    tags: [
      [
        "path",
        {
          d: "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z",
        },
      ],
      ["path", { d: "m15 5 4 4" }],
    ],
  },
  PencilLine: {
    classes: "lucide lucide-pencil-line",
    tags: [
      ["path", { d: "M13 21h8" }],
      ["path", { d: "m15 5 4 4" }],
      [
        "path",
        {
          d: "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z",
        },
      ],
    ],
  },
  Plus: {
    classes: "lucide lucide-plus",
    tags: [
      ["path", { d: "M5 12h14" }],
      ["path", { d: "M12 5v14" }],
    ],
  },
  RefreshCw: {
    classes: "lucide lucide-refresh-cw",
    tags: [
      ["path", { d: "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" }],
      ["path", { d: "M21 3v5h-5" }],
      ["path", { d: "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" }],
      ["path", { d: "M8 16H3v5" }],
    ],
  },
  Search: {
    classes: "lucide lucide-search",
    tags: [
      ["path", { d: "m21 21-4.34-4.34" }],
      ["circle", { cx: "11", cy: "11", r: "8" }],
    ],
  },
  Send: {
    classes: "lucide lucide-send",
    tags: [
      [
        "path",
        {
          d: "M10.03 15.76a3 3 0 0 0-1.8-1.8l-5.71-2.08a1 1 0 0 1 .1-1.8l17-7a1 1 0 0 1 1.3 1.3l-7 17a1 1 0 0 1-1.86-.04z",
        },
      ],
      ["path", { d: "M20.7 3.3 9.34 14.66" }],
    ],
  },
  Share2: {
    classes: "lucide lucide-share-2",
    tags: [
      ["circle", { cx: "18", cy: "5", r: "3" }],
      ["circle", { cx: "6", cy: "12", r: "3" }],
      ["circle", { cx: "18", cy: "19", r: "3" }],
      ["line", { x1: "8.59", x2: "15.42", y1: "13.51", y2: "17.49" }],
      ["line", { x1: "15.41", x2: "8.59", y1: "6.51", y2: "10.49" }],
    ],
  },
  ShoppingBasket: {
    classes: "lucide lucide-shopping-basket",
    tags: [
      ["path", { d: "m15 11-1 9" }],
      ["path", { d: "m19 11-4-7" }],
      ["path", { d: "M2 11h20" }],
      ["path", { d: "m3.5 11 1.6 7.4a2 2 0 0 0 2 1.6h9.8a2 2 0 0 0 2-1.6l1.7-7.4" }],
      ["path", { d: "M4.5 15.5h15" }],
      ["path", { d: "m5 11 4-7" }],
      ["path", { d: "m9 11 1 9" }],
    ],
  },
  SlidersHorizontal: {
    classes: "lucide lucide-sliders-horizontal",
    tags: [
      ["path", { d: "M10 5H3" }],
      ["path", { d: "M12 19H3" }],
      ["path", { d: "M14 3v4" }],
      ["path", { d: "M16 17v4" }],
      ["path", { d: "M21 12h-9" }],
      ["path", { d: "M21 19h-5" }],
      ["path", { d: "M21 5h-7" }],
      ["path", { d: "M8 10v4" }],
      ["path", { d: "M8 12H3" }],
    ],
  },
  Sprout: {
    classes: "lucide lucide-sprout",
    tags: [
      [
        "path",
        {
          d: "M14 9.536V7a4 4 0 0 1 4-4h1.5a.5.5 0 0 1 .5.5V5a4 4 0 0 1-4 4 4 4 0 0 0-4 4c0 2 1 3 1 5a5 5 0 0 1-1 3",
        },
      ],
      ["path", { d: "M4 9a5 5 0 0 1 8 4 5 5 0 0 1-8-4" }],
      ["path", { d: "M5 21h14" }],
    ],
  },
  Timer: {
    classes: "lucide lucide-timer",
    tags: [
      ["line", { x1: "10", x2: "14", y1: "2", y2: "2" }],
      ["line", { x1: "12", x2: "15", y1: "14", y2: "11" }],
      ["circle", { cx: "12", cy: "14", r: "8" }],
    ],
  },
  Trash2: {
    classes: "lucide lucide-trash lucide-trash-2",
    tags: [
      ["path", { d: "M10 11v6" }],
      ["path", { d: "M14 11v6" }],
      ["path", { d: "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" }],
      ["path", { d: "M3 6h18" }],
      ["path", { d: "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" }],
    ],
  },
  Users: {
    classes: "lucide lucide-users",
    tags: [
      ["path", { d: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" }],
      ["path", { d: "M16 3.128a4 4 0 0 1 0 7.744" }],
      ["path", { d: "M22 21v-2a4 4 0 0 0-3-3.87" }],
      ["circle", { cx: "9", cy: "7", r: "4" }],
    ],
  },
  Volume2: {
    classes: "lucide lucide-volume-2",
    tags: [
      [
        "path",
        {
          d: "M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z",
        },
      ],
      ["path", { d: "M16 9a5 5 0 0 1 0 6" }],
      ["path", { d: "M19.364 18.364a9 9 0 0 0 0-12.728" }],
    ],
  },
  X: {
    classes: "lucide lucide-x",
    tags: [
      ["path", { d: "M18 6 6 18" }],
      ["path", { d: "m6 6 12 12" }],
    ],
  },
} as const;

/** Inline decorative icons use the surrounding text color and the original Lucide view box. */
export function icon<M>(h: Html.H<M>, name: keyof typeof drawings, size: number, className = "") {
  const { classes, tags } = drawings[name];

  return h.svg
    .class(className ? `${classes} ${className}` : classes)
    .attrs({
      xmlns: "http://www.w3.org/2000/svg",
      width: String(size),
      height: String(size),
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    })
    .children(
      tags.map(([tag, attrs]) => {
        switch (tag) {
          case "path":
            return h.path.attrs(attrs);
          case "rect":
            return h.rect.attrs(attrs);
          case "circle":
            return h.circle.attrs(attrs);
          case "line":
            return h.line.attrs(attrs);
          case "polyline":
            return h.polyline.attrs(attrs);
        }
      }),
    );
}
