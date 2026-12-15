import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { browserEvent, initializeBrowserTelemetry } from "./browser-observability";
import { device } from "./device";
import { installDismissal } from "./dismiss";
import { installSelectOnFocus } from "./select-on-focus";
import "@fontsource-variable/dm-sans";
import "@fontsource-variable/lora";
// Italic Lora for `.open-day p`; browsers download it only when italic text is shown.
import "@fontsource-variable/lora/wght-italic.css";
import "./styles.css";
import "./desktop/desktop.css";

// MIGRATION(effect-ui/cutover): Add the Effect UI root beside React: when the URL has `?ui=effect` before the
// `#`, mount it here with `BrowserHost.mount` and skip `createRoot`; otherwise render React as today. Both
// share the fonts, CSS, `data-device`, telemetry and the two installers below. Port pages in the order
// messages, groceries, recipes, plan, shopping; when the golden suite passes for all of them, make Effect UI
// the only root and remove `react`, `react-dom`, `lucide-react` and `@vitejs/plugin-react`. The new root must
// still report `browser_error` for a failed render, which `createRoot`'s callbacks do today.
const root = document.getElementById("root");

document.documentElement.dataset.device = device;

initializeBrowserTelemetry();

installDismissal();

installSelectOnFocus();

if (root)
  createRoot(root, {
    onUncaughtError: () => browserEvent("browser_error", { reason: "render_error", outcome: "error" }),
    onRecoverableError: () =>
      browserEvent("browser_error", { reason: "recoverable_render_error", outcome: "error" }),
  }).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
