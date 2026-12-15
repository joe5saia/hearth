import hearthApps from "../../../plugins/hearth/.app.json";
import { icon } from "../../icons";
import type { Builder, State } from "../State";

const releases = "https://github.com/joe5saia/hearth/releases/latest";

/** Links to the registered connection and the release ZIP; neither authorizes household access. */
export function ChatGPTSetup(h: Builder, _state: State) {
  const external = (href: string) => h.a.attrs({ href, target: "_blank", rel: "noreferrer" });

  return h.div.class("chatgpt-setup").children(
    h.p(
      "Plan meals, organize recipes, and prepare your shopping list in a conversation. Hearth’s plugin includes guided workflows and connects to your shared household.",
    ),
    h.div.class("chatgpt-actions").children(
      h.a
        .class("primary")
        .attr("href", `${releases}/download/hearth-chatgpt.zip`)
        .children(icon(h, "ArrowDownToLine", 17), " Download ChatGPT ZIP"),
      external(releases).children("Release notes & checksums ", icon(h, "ExternalLink", 14)),
    ),
    h.p
      .class("chatgpt-notice")
      .children(
        "Requires ChatGPT plugin upload permission and an authorized Hearth household account. Installing the ZIP does not grant access. Saved changes affect everyone in the household.",
      ),
    h.h3("Install on ChatGPT web"),
    h.ol(
      h.li(
        "Download ",
        h.strong("hearth-chatgpt.zip"),
        " above. Use the release asset, not the source-code ZIP or the desktop-only portable package.",
      ),
      h.li(
        "In ChatGPT, open ",
        h.strong("Admin → Plugins → Add → Upload plugin"),
        " and select the ZIP. If upload is missing, ask your workspace administrator.",
      ),
      h.li(
        "Open the ",
        external(`https://chatgpt.com/plugins/plugin_${hearthApps.apps.hearth.id}`).children(
          "registered Hearth connection",
        ),
        ", make it available to your workspace, and connect with your household Google sign-in. Review the read/write permissions before allowing access.",
      ),
      h.li(
        "Install Hearth from ",
        external("https://chatgpt.com/plugins").children("ChatGPT Plugins"),
        ". Start a new ",
        h.strong("Work"),
        " chat, mention ",
        h.strong("@Hearth"),
        ", and try “Show my saved recipes” before asking it to make changes.",
      ),
    ),
    h.details(
      h.summary("Update an existing plugin"),
      h.p(
        "Download the latest ZIP, open Hearth’s plugin details, and choose ",
        h.strong("Upload new version"),
        ". Keep the same app connection and test in a new chat. GitHub releases do not update ChatGPT automatically. GitHub-managed plugins must update through their configured source.",
      ),
    ),
    h.details(
      h.summary("First-time connection or no upload access?"),
      h.p(
        "Enable ",
        h.strong("Developer mode"),
        " in ChatGPT’s ",
        h.strong("Settings → Security and login"),
        ". Open Plugins, select the plus button, and register this MCP endpoint with OAuth:",
      ),
      h.code("https://hearth-mcp.joesaia.trade/mcp"),
      h.p(
        "Use the registered connection above when available. A separate registration in another workspace needs a web ZIP referencing its own app ID; ask the maintainer to configure it. The MCP-only connection works without the ZIP, but does not include the bundled skills.",
      ),
    ),
    h.p
      .class("chatgpt-help")
      .children(
        "The server stays hosted by Hearth; no local server is needed. Grocery ordering, nutrition analysis, and kitchen timers are not supported through the plugin. Never paste sign-in credentials into chat. See the ",
        external("https://github.com/joe5saia/hearth/blob/main/plugins/hearth/README.md").children(
          "full installation guide",
        ),
        ".",
      ),
  );
}
