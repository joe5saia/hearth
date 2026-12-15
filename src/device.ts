/**
 * UI family the website renders. Desktop is a hover-capable fine pointer; every touch-first
 * device, including iPad at landscape widths, is touch. Window width does not decide it.
 */
export type Device = "desktop" | "touch";

// iPadOS Safari reports a Mac user agent; a trackpad must not move an iPad to desktop UI.
const iPad = /Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1;

// `?device=touch` or `?device=desktop` before the `#` forces a family, for example in a desktop
// browser's iPhone preview, which narrows the window but keeps a hover-capable fine pointer.
const forced = new URLSearchParams(location.search).get("device");

// MIGRATION(effect-ui/state): Desktop and touch must keep sharing one state owner and differ only in views.
// Read the family once in the entry module and pass it as a root prop. Unverified: that a component's
// `.logic(...)` can be finished by two `Html.component` views; if not, both families read the same root
// provider.
/**
 * UI family for this page load. It is decided once: switching families would remount the
 * app and discard drafts held in component state, so an input change applies on reload.
 * `main.tsx` mirrors it to `data-device` on `<html>` for `src/desktop/desktop.css`.
 */
export const device: Device =
  forced === "desktop" || forced === "touch"
    ? forced
    : matchMedia("(hover: hover) and (pointer: fine)").matches && !iPad
      ? "desktop"
      : "touch";
