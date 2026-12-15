import { initializeBrowserTelemetry } from "./browser-observability";
import { device } from "./device";
import { installDismissal } from "./dismiss";
import { installSelectOnFocus } from "./select-on-focus";
import { mount } from "./ui/App";
import "@fontsource-variable/dm-sans";
import "@fontsource-variable/lora";
// Italic Lora for `.open-day p`; browsers download it only when italic text is shown.
import "@fontsource-variable/lora/wght-italic.css";
import "./styles.css";
import "./desktop/desktop.css";

const root = document.getElementById("root");

document.documentElement.dataset.device = device;

initializeBrowserTelemetry();

installDismissal();

installSelectOnFocus();

if (root) mount(root, device);
