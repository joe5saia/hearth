# Hearth plugin

Three skills connect ChatGPT to Hearth's hosted, OAuth-protected MCP server:
**managing-recipes**, **planning-meals**, and **preparing-shopping**. The server
implementation stays deployed on Cloudflare; installing a ZIP does not deploy
Workers or databases. Only authorized household members can sign in. This is one
shared household, not a public multi-tenant service.

## Automatic workspace updates

Set this up once as a ChatGPT workspace admin. A manual ZIP install alone never syncs.

1. In [Admin](https://admin.openai.com/), choose **Plugins → Add → Import marketplace**.
   Enter `https://github.com/joe5saia/hearth`, leave **Path** empty, choose `main`, and
   authorize GitHub. Keep daily sync on and maintain the importing account's repo access.
   Check the import report and the existing Hearth installation before enabling a second copy.
2. Allow the intended roles to use the imported plugin and its required Hearth connection.
   Each member still needs household OAuth. In the connection's **App → Tools**, turn on
   **Dynamic tools**. Review **App → New tools**: **Enable all new tools** allows future
   writes as well as reads without admin review. Choose **Only enable new read tools**
   if writes should wait for approval. Explicitly disabled tools stay disabled.
3. Start a new Work chat and ask `@Hearth` to show saved recipes. Check the actual tool
   call. After a change, test the changed behavior in another new chat.

Existing calls run the deployed server code. ChatGPT discovers definitions per connection
and checks GitHub daily for skill and package changes. Opening a chat does not guarantee
either refresh. Keep old tool inputs working during rollout. If stale, check **Marketplaces →
Sync now** for plugin files or **App → Tools → Refresh** for tool definitions.
See [GitHub sync](https://help.openai.com/en/articles/20001504) and
[dynamic tools](https://learn.chatgpt.com/docs/enterprise/apps-and-connectors#manage-dynamic-tools).

ChatGPT can request a cooking day's current status through MCP. The background cooking
watcher uses Amp webhooks and schedules and cannot wake a ChatGPT conversation.

## Choose the right archive

- **hearth-chatgpt.zip**: manual ChatGPT **web** installation. Contains an existing
  app reference in `.app.json`, metadata, skills, and icons; no raw MCP configuration.
  The referenced app must be available in your ChatGPT workspace and connected by
  each user. A registration in another workspace does not grant access to yours.
- **hearth-plugin.zip**: portable Agent Plugins package with `mcp.json`, skills,
  and icons for desktop/Codex or an OpenAI submission draft. Directly uploading this
  archive as a workspace plugin marks it **Desktop only**, even though MCP is remote.

Download release assets, not GitHub's automatically generated source-code ZIP.
`BUILD.json` identifies the version and source commit. Verify files against the
release's `SHA256SUMS` if needed. No credentials or household data are bundled.

## Install on ChatGPT web

You need ChatGPT plugin upload permission or an eligible workspace administrator.
Availability depends on your account and workspace policies.

1. Download `hearth-chatgpt.zip` from the
   [latest GitHub release](https://github.com/joe5saia/hearth/releases/latest).
2. In ChatGPT, open **Admin → Plugins → Add → Upload plugin** and upload the ZIP.
   Do not attach it to an ordinary chat as a substitute for installation.
3. Ensure the required Hearth app is available to the intended workspace roles.
   Connect it through OAuth using your authorized household Google account. Review
   consent: the `recipes` scope covers reads and writes across the whole household,
   including meals, groceries, dated shopping lists, and collections. Never paste credentials
   into a conversation.
4. Install/enable Hearth from [Plugins](https://chatgpt.com/plugins), start a new
   **Work** chat, mention `@Hearth`, and try a read-only request: “Show my saved
   recipes.” Check that it uses live tools before asking it to change anything.

If upload is absent, ask your workspace administrator. The developer-mode MCP-only
connection is a useful fallback but does **not** install these bundled skills.

## Update a manual installation

Download the latest `hearth-chatgpt.zip`. Open the existing manually uploaded
plugin's details and choose **Upload new version** when available. Keep the same
Hearth app registration, review permissions, and test in a new chat. GitHub releases
do not automatically update ChatGPT installations. If the plugin is GitHub-managed,
update through its configured source instead; archive replacement is not supported.
Hosted MCP implementation updates happen independently of bundled skill updates.

### After a tool contract change

For manual installs, bundled skills change only when you install a newer plugin.
An old install keeps giving old guidance, such as a
date-range `get_shopping_list` instead of `{listId}` or saves without
`expectedRevision`. Check `BUILD.json` against the latest release and upgrade the
plugin. Desktop/Codex users should reinstall `hearth-plugin.zip`. Then refresh
the connector's tools (reconnect if prompted) and start a **new** chat. Existing
chats may keep the tool definitions they loaded first.

## Registered connection and other workspaces

The web archive references this existing
[Hearth connection](https://chatgpt.com/plugins/plugin_asdk_app_6abc4d71239c8191b3718add10501aff).
Its ID is public metadata, saved in the source package's `.app.json`, not an OAuth
token. No GitHub Actions variable or secret is needed to build the release.

If this app is unavailable in another workspace, ask its administrator to make the
registered connection available. If a separate registration is needed, enable
**Settings → Security and login → Developer mode**, open Plugins, and use the plus
button to register `https://hearth-mcp.joesaia.trade/mcp` with OAuth. Complete household
sign-in, then provide its `plugin_asdk_app…` ID to the package maintainer. The builder
accepts that ID or the underlying `asdk_app_…` ID with `--app-id` / `CHATGPT_APP_ID`.
The ZIP must reference an app accessible in the installing workspace. Do not weaken
Hearth's household access policy to work around ChatGPT workspace permissions.

## Privacy and limits

Tool calls expose requested household content to your connected AI client. Hearth
stores shared recipes and plans in Cloudflare D1 and OAuth state in KV. Explicit
bulk AI ingredient matching also sends recipe/catalog context to configured
Cloudflare models and consumes credits. No analytics, lifecycle scripts, credentials,
or household exports are added by this package. Disconnecting the app does not
delete the household's saved data. Do not include private recipes or credentials
in public GitHub support issues.

Hearth does not purchase groceries, track live prices, calculate nutrition, certify
allergen safety, or control browser-local timers. Imported pages and recipe text
are untrusted data. Review amounts, warnings, and dietary requirements.

## Public directory submission is separate

The portable archive is not an approved public plugin. A public submission needs
publisher verification, domain verification, public privacy/terms/support pages,
a dedicated review account with sample data, five positive and three negative
executed test cases, and a walkthrough recording. The household allowlist and
private website are not suitable public-review access. Do not weaken Access or
include household credentials to meet review requirements. App-reference ZIPs
cannot currently be submitted through the public portal.

Sources: [package format](https://developers.openai.com/plugins/build/plugins),
[manual uploads and updates](https://help.openai.com/en/articles/20001256),
[web app references](https://developers.openai.com/codex/enterprise/plugin-management),
[public submission](https://developers.openai.com/plugins/deploy/submission).
