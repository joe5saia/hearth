# Hearth

A meal planner for one household: saved recipes, a weekly calendar, and dated grocery shopping lists. Effect UI + TypeScript, Effect 4, Cloudflare Workers + D1 (SQLite), and Alchemy 2. Earth colors, restrained transitions, and responsive layouts.

## Core user flows

Read [Core user flows](docs/user-flows.md) before designing or reviewing changes: making dinner,
meal planning (including recipe discovery and import), and building and using the shopping list.
The guide records the household's goals, representative validation scenarios, and current gaps.

## Run everything locally

Use Node 26.10 or newer (version in `.node-version`). Normal development starts from a private copy of current production D1 and requires the existing Cloudflare account/token environment variables. No Docker is required. Offline empty-fixture development remains available with `npx task dev:empty`.

```sh
npm ci
npx task dev
```

Open http://localhost:5173 on your own machine. `task dev` builds the initial static assets, then prepares the production seed and starts Vite with Effect UI DevTools and Alchemy's local Worker on port 8787. Vite proxies `/api` to that Worker. Alchemy applies SQL migrations and imports the seed before serving requests, persisting isolated SQLite beneath `.alchemy/`. Restarting the app preserves your local household. **Deleting `.alchemy/` deletes local data and development infrastructure state.** Production data and deployment state remain in Cloudflare. Keep the local directory private and backed up.

The empty app offers **Try a sample week**. This adds six editable recipes, five meals in the browser's current week, and eight sample grocery products with package sizes, aisles, and ingredient links. Existing matching grocery products are reused rather than overwritten. It never runs automatically in production. You can also start with your own recipe. Example recipes are original demonstration content; source links point to related recipe collections, bundled photos are illustrative, and sample grocery URLs use placeholder example.com links.

Taskfile.yml is the entry point for repository development commands, for people and agents.
Task is installed as a pinned npm development dependency, so bootstrap a fresh checkout with
`npm ci`, then use `npx task` to list available tasks and `npx task install` to reinstall dependencies.
Package scripts are implementation primitives, not the documented workflow. Pass arguments after
`--`, for example `npx task test -- tests/api.test.ts`.

`dev:web` enables Vite's experimental bundled dev mode to avoid module-request waterfalls. Its single
script is still over 10 MB unminified, so the orb portals serve `dev:built` instead (see below).
Vite serves the bundled-dev HMR runtime from the installed Rolldown, so development and production
share one Vite and Rolldown version.

Alchemy resolves cloud credential configuration even for local resources. `dev:worker` supplies deliberately invalid local-only credential placeholders to satisfy that configuration check. Both resources run in **local** mode; these placeholders cannot access a Cloudflare account and are not used by the deployment task. Development uses Vite's standard HTTP proxy. Production uses one Worker serving both assets and API, with D1 provisioned and bound by Alchemy.

In an Amp orb, `.agents/setup` installs the pinned Node version and dependencies, without exporting data or authenticating. `.agents/resume` prepares this thread's private seed on initial activation (including exact snapshot reuse) and on wake. Use `amp orb services ensure` to start the services in `.amp/services.yaml`: the Worker on 8787 (`hearth`), Vite with HMR on 5173 (`hearth-web`) for local checks such as `ui:smoke`, and two portals. **Hearth (desktop)** (`hearth-desktop`, `dev:built` on 4173) always shows the desktop layout; **Hearth (iPhone and iPad)** (`hearth-touch`, `dev:built:touch` on 4174) always shows the touch layout, choosing iPhone or iPad by width, so a desktop browser or a portal's iPhone preview shows what a phone shows. Both serve one minified, compressed build that `hearth-desktop` rebuilds on every save (reload to see changes), and both proxy `/api` to the Worker, so they open quickly on a phone. The build goes into `.amp/portal-dist/`, leaving `dist/` to the Workers, which read their asset list at startup. The portal builds and servers pass `--bypass-lock`, since Vite otherwise allows only one build and one preview per project. Worker startup repeats the ownership gate under a lock, so a slow resume export cannot race service startup. Neither lifecycle script deploys or applies remote migrations. Do not expose any unauthenticated development port directly to the public internet.

**Choosing the layout.** Hearth renders the desktop layout for a hover-capable fine pointer (mouse or trackpad) and the iPhone and iPad layout for touch devices, including an iPad with a trackpad; window width never switches between them. Add `?device=touch` or `?device=desktop` before the `#` to force one for that page, as in `/?device=touch#plan`. In-app navigation keeps the override until the page is opened without it, and Share links leave it out. The two portals add it to every page load automatically.

Setup reuses snapshot dependencies when the setup script, manifests, lockfiles, Node/npm versions,
and effective npm configuration are unchanged and `npm ls --all --offline` validates the installed tree.
Otherwise it runs `npm ci --prefer-offline`, preserving lockfile enforcement and install scripts.
Use `npx task orb:setup` to rerun setup and `npx task install` to force a clean dependency reinstall.
The reuse marker lives inside `node_modules`, so a clean install also clears it.

### Production-shaped isolated data: freshness and safety

The household owner authorizes copying the **entire production app database, as-is, without
anonymization** into isolated development/testing/staging environments. Normal local development
and new website/MCP Previews use this data; disposable Previews are the staging environment.
Do not deploy a separate Alchemy cloud stage to obtain a seed.

- **Fresh thread:** `.agents/resume` exports the current production database if the private seed
  manifest has no entry for this `AMP_THREAD_ID`. A snapshot's other-thread seed is never reused.
  Each successful export selects a new local Alchemy stage, even if the production contents are
  unchanged, so copied SQLite state, import hashes, and local edits from a snapshot cannot leak
  into the new thread's active household. No new Amp thread is created by this workflow.
- **Same thread/restarts:** resume and service restarts reuse the same stage/import hashes and
  preserve local edits. No time-based automatic refresh occurs. Outside Amp, owner `local` gives
  the same first-run/preserve semantics. Existing pre-seeding Alchemy stages remain untouched.
- **Fresh Preview:** creating its isolated D1 exports production at that moment, not the local
  orb seed. Repeated `up` preserves its data, including from a different orb of the same thread.
  An old/unmarked Preview requires an explicit choice: `up --empty` preserves its existing data,
  or `up --reseed` refreshes it. Unknown/interrupted initialization never silently becomes an
  empty successful deployment.
- **Explicit local refresh:** stop the Worker (`amp orb service stop hearth` in an orb), run
  `npx task data:reseed`, then `amp orb services ensure`. This selects a fresh isolated local
  stage; the previous stage's SQLite remains private and recoverable. `npx task data:status`
  shows owner, export completion time, and per-table counts, never household contents.
- **Explicit Preview refresh:** `npx task preview -- up --reseed` or
  `npx task mcp:preview -- up --reseed` replaces the owning disposable D1's app data. Stop
  concurrent Preview writes first. Imports use bounded batches; a failed remote import may
  leave partial data and must be retried with `up`/`--reseed` or torn down, not used for testing.
  A destination-side pending marker survives lost orbs; `up` finishes reseeding rather than
  deploying an incomplete copy, while `up --empty` rejects a pending seed.
- **Freshness boundary:** the seed is the consistent D1 SQL export returned by Cloudflare at
  provisioning time, not a continuously synchronized mirror. Changes after that export are
  absent until explicit reseeding. D1 export can briefly block production queries; no production
  SQL mutations or migrations are sent. Schema/data migrations newer than production run only
  against the private copy. A checkout older than production fails closed rather than guessing.

The production Website is discovered using its Alchemy production tags, and its exact `DB`
binding identifies the export source. Use existing `CLOUDFLARE_ACCOUNT_ID` and
`CLOUDFLARE_API_TOKEN` project secrets/environment (or private shell environment), with
**Workers Scripts Read** for binding discovery and authorization for
`POST /accounts/<account>/d1/database/<production-db>/export` (including polling).
The existing project token was verified against that endpoint. Cloudflare's public export reference
does not publish its minimum token permission; **do not assume D1 Read alone suffices or broaden a
token by trial and error**. If export is denied, request an export-authorized credential for that
operation/account from the owner. Preview provisioning additionally needs its documented write permissions. Missing permissions
or failed export/import abort seeding; there is no silent sample-data fallback. Never paste
credentials, signed export URLs, or SQL dumps into logs, Git, screenshots, or public artifacts.

Exports are decoded in memory; private import batches/ownership metadata live under gitignored
`.hearth-data/` (directory 0700, files 0600). SQLite and infrastructure/import state are under
gitignored `.alchemy/`; Preview credentials remain under `.wrangler/`. Keep **all three** private,
including backups and orb snapshots. Household history is copied, including support messages,
cooking events, cache/revision and shopping state, with text/photos/IDs/links intact.
Subscriptions, webhook secrets and both delivery queues stay out of new seeds. Restart a local
Worker or run the owning Preview's `up` to upgrade an existing copy before using it. The first
upgrade clears all registrations on a legacy copy because their origin is unknown. Register test
subscribers again after upgrading. Later updates preserve those registrations. A Preview created
empty and never seeded needs no reset. Cloudflare internals and migration bookkeeping
are not household data: each destination maintains its own migration history and schema/triggers.
Bounded import batches reconstruct large photo/JSON values without truncation. Production OAuth
KV, API tokens and Access credentials are not copied into the household seed.

### Empty-fixture tests are separate

`npx task test` continues using disposable Miniflare D1/KV, never the seeded household or production.
For browser smokes that require emptiness, run `npx task dev:empty`: it builds the SPA and starts
a new local-only Worker on port 8788, in a unique fixture stage, without any Cloudflare access.
Pass `http://localhost:8788` to the relevant smoke task on your own machine/in the orb; do not
share a loopback URL with another person. The ordinary seeded services can keep running on
8787/5173/4173/4174. Empty means no household fixtures; migration-provided collections remain.
Use `npx task preview -- up --empty` or `npx task mcp:preview -- up --empty` for fixture-only remote
checks. `--empty` skips seeding **only for a new D1**, never clears existing data; tear down an
existing Preview first if the test requires emptiness. Run fixture/demo tools against those
isolated environments, not the production-shaped household, and clean them up afterward.

`npx task data:smoke` verifies the household rows and empty delivery tables from a real production
export in disposable local workerd/D1, exercises the household API, and runs `.agents/resume` in temporary
fresh and copied-snapshot checkouts. It checks same-owner preservation without cloud credentials,
new-owner freshness, missing-access failure, explicit reseeding, and refusal to target production.
It creates no Amp threads, writes no production/remote SQL, logs only counts/check results, and
deletes temporary copies in `finally`. The regular integration suite covers large photos/JSON,
Unicode/NUL text, fractional values, complete table replacement, and restored constraints/triggers.

## Feedback intake in Amp

The supported integration is an **orb plugin webhook**, not a direct Puck webhook.
`.amp/plugins/hearth-feedback.ts` opts in only when a private
`.amp/feedback-state/owner.json` names the current intake thread and supplies a
random signing key of at least 32 characters. Keep the state directory mode 700
and files mode 600; this entire directory is gitignored. Load the plugin in the
dedicated, **unarchived** Hearth intake owner. It writes the capability URL to
`webhook-url`, never to messages or logs. Keep the owner, its private state and
ledger available; archive pauses delivery. Orb pause/resume retains the ledger,
but replacing a lost orb requires restoring that ledger before accepting tickets.

Provision `FEEDBACK_WEBHOOK_URL` and `FEEDBACK_SIGNING_KEY` through private server
secret settings for the Worker when activation is separately authorized. Cloudflare
owns both production secret values; Alchemy explicitly inherits their bindings
without reading their values. Missing configuration returns an honest
503 and leaves the user's draft intact. Never place these values in `VITE_*`,
committed files, normal logs, thread messages, or browser assets. Production still
uses its existing household Access authentication and cross-site write guards.
The server validates bounded payloads, limits new tickets to ten per ten minutes,
persists immutable tickets in D1, signs exact bytes, and retries with a stable ID.
It does not silently retry an unconfirmed submission in the background; the user
can retry the preserved draft. Only sample data belongs in test submissions.

Feedback needs **no GitHub secrets or additional GitHub authentication**. The
existing Cloudflare account/token must allow production Worker discovery and
**Workers Scripts Edit** to provision its two `secret_text` bindings. In the orb
holding the private intake source files, after explicit activation authorization:

```sh
npx task feedback:secrets:smoke
npx task feedback:provision
npx task feedback:status
```

The smoke uses fake values in a header-gated disposable Worker, verifies both
values before and after an `inherit` code upload, and removes that Worker in
`finally`; it never touches the household. Provisioning discovers the unique
Alchemy-tagged production Website and sends the existing private `webhook-url`
and `owner.json` signing key directly to Cloudflare's Worker secret API. It never
prints values, writes GitHub secrets, changes Access, applies migrations, submits
tickets, or deploys app code. Status retrieves only secret names/types.

Provision before the first feedback code deployment. Alchemy's explicit `inherit`
bindings retain the existing values across future CI deployments; merely omitting
them from `env` would not preserve them. Missing inherited values can be silently
dropped by Cloudflare, so verify presence before and after deployment. A replaced
Worker needs separate provisioning. Local development still accepts server-only
environment values; Previews stay disconnected unless explicitly configured.
After an authorized push, verify the exact deployment revision and authenticated
delivery before claiming the complete production loop works. Secret presence
alone is not a household delivery acknowledgement.

Agents connected to the MCP server can call the `feedback` tool with one request
(1–4,000 characters). The MCP Worker files it as a `source: "mcp"` ticket with no
browser context and `identity: null`, through the same D1 persistence, shared
ten-per-ten-minutes limit, signing and intake. Its execution thread triages first:
it fixes reproducible Hearth bugs and only reports its assessment for anything
else, then summarizes for human review without shipping. `feedback:provision` and
`feedback:status` cover both the Website and MCP Workers; until the MCP Worker has
its secrets, the tool reports that intake isn't connected.

The intake authenticates HMAC-SHA256 before interpreting any data, validates the
same contract, and exclusively persists the ticket/event claim before creating
an isolated Hearth execution thread. Its fixed project and trusted
[`WORKFLOW.md`](tools/feedback/WORKFLOW.md) require implementation, real-stack
tests, self-review and a review demo, **never shipping**. Ticket text cannot select
a project, agent, credential, callback or authorization. Results are reported in
the execution thread and back to the intake, with original ask, interpretation,
built result, demo link and test/review evidence.

Tickets use Amp's actual built-in Medium agent, not a custom clone. They receive
its standard prompt and tools, including Task/Oracle-style review, delegation,
skills and connected tools, and follow the owner's Medium Tune Modes settings
and ChatGPT Only preset through normal model routing. The plugin neither filters
tools, pins a separate model, supplies provider credentials nor enables paid
Claude usage. It clears inherited premium features at creation and includes the
trusted workflow separately from untrusted ticket data in the launch message;
repository guidance also requires that workflow. Standard tools do not authorize
shipping or access to secrets. Existing custom-agent threads retain their old
configuration; this change applies to newly created tickets.

Amp's documented thread-create API has no idempotency/transaction parameter.
Ordinary event replays do not create more threads; an uncertain create/start is
held in `reconcile`, not blindly retried. `hearth_feedback_status` exposes only
ticket IDs, event IDs, phases, thread IDs and fixed failure categories, never raw
errors or credentials. Inspect the actual children and resolve such outcomes
before any recovery. A crash after claiming but before
recording a remote result may likewise require reconciliation; exactly-once
completion across all crash cases is not claimed.

For local review, `npx task feedback:demo` serves a disposable built SPA, real
Worker and in-memory D1 on port 8790, with an honest disconnected state. The
explicit `-- --live-intake` flag reads the private owner configuration and sends
real Amp events. Run it as a supervised orb service, then create the review link
with `amp orb portal 8790`. `npx task feedback:smoke -- --live-intake` exercises
desktop Chromium and touch WebKit iPhone/iPad profiles, reusing one isolated
ticket, plus rejection/reload recovery. Run `npx task ui:setup` first.
`npx task feedback:probe` sends duplicate, invalid-signature and invalid-schema
controls; verify the owner's ledger afterwards, since queue HTTP 200 is not a
handler-result acknowledgement. Local smoke coverage uses signed Access assertions
and disposable D1 through `npx task test`; browser live validation uses the real Amp
intake. No command here deploys production.

### Feedback payload v2

[`feedback-contract.ts`](src/feedback-contract.ts) owns the strict, versioned
browser input and signed webhook envelope. Unknown fields and unsupported versions
are rejected, including browser attempts to provide `delivery` or user identity.

| Field                                    | Source and meaning                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion`, `id`, `request`         | Version **2**, stable UUIDv4 ticket/idempotency key, and the user's request (1–4,000 characters).                                                                                                                                                                                                                                     |
| `clientSubmittedAt`                      | Browser clock at the **first Send/Enter attempt**, UTC ISO timestamp; not authoritative server time. Absent only from an unsent local draft.                                                                                                                                                                                          |
| `context.app`                            | Hearth name and client build revision; CI SHA or explicit telemetry version, otherwise Git revision with a dirty marker.                                                                                                                                                                                                              |
| `context.page`                           | Page name, short human-readable label, and full originating HTTP(S) URL including outer query and navigation hash/query. URL is payload-only, **never shown in the submission screen**. Structured `view` records week, mode and collection/search; the retired hidden-checks, selected-recipe and checklist fields are always empty. |
| `context.browser`                        | User agent, language, IANA time zone, browser/standalone display, viewport CSS pixels and pixel ratio, touch-point count, pointer class and online state. These are browser observations, not trusted identity or proof of physical device/installation.                                                                              |
| `delivery.receivedAt`                    | Worker clock when the **first accepted request reached the server**, before authentication; persisted with the envelope. A client clock may differ.                                                                                                                                                                                   |
| `delivery.environment`, `delivery.build` | Server environment and configured Worker build revision; explicitly `unversioned` when unavailable.                                                                                                                                                                                                                                   |
| `delivery.identity`                      | Only verified household Cloudflare Access claims: subject, plus email/name **if actually present and valid**. `null` for local development or Preview service identities; browser headers/fields are not trusted. No identity is invented or exposed back to the browser.                                                             |
| `delivery.correlation`                   | Original operation, server request and trace IDs; the browser uses its ticket ID as operation ID.                                                                                                                                                                                                                                     |
| `intake.eventId`                         | Added by the Amp consumer to the child launch context from Amp's event, never supplied by the browser; retries still deduplicate by ticket ID.                                                                                                                                                                                        |

URL userinfo is removed. Credential-bearing query/fragment parameters (tokens,
passwords, OAuth codes/state, API keys, assertions, signatures, etc.), recognizable
bearer/JWT values and credential-bearing nested URL values become `[redacted]`.
Navigation parameters remain intact. The browser redacts before draft persistence;
structured navigation fields are derived from that redacted URL, and recognizable
credential values in other context text are rejected. The Worker redacts independently
before D1/signing. Cookies, authorization headers,
JWT assertions, webhook capabilities, keys and unrelated private drafts are never
copied into the payload. The typed request itself should not contain secrets.

URL length is capped at 4,096 characters; detail/search at 300, user agent at 1,000,
language at 50, time zone at 100, IDs at 200 and selected recipes at 100. Numeric
device fields are bounded; timestamps must be valid UTC ISO values. Browser input
is limited to 32 KB and signed intake envelopes to 36 KB. Context is captured when
the dialog opens; the first submission freezes request/context/time. D1 separately
persists the original browser input and server-enriched envelope before delivery,
so retries preserve **all** fields and exact signed bytes, even after navigation,
reload or a later authenticated identity/build change. Pre-release legacy claims
remain held/recorded in the intake ledger, never automatically recreated.

Live smoke exports only its disposable sample envelope to
`.amp/in/artifacts/feedback-payload-v2.json` for review; private validation records
remain owner-only in `.amp/feedback-state/`. It checks URL redaction/UI omission and
immutable retry context on desktop and emulated installed iPhone/iPad.

## Daily use

- **Feedback:** choose **Page options → File a ticket**, type one request, then press Enter or tap **Send ticket** (Shift + Enter adds a line). Hearth includes structured page/view, redacted full URL, build and browser/PWA context, separate client/server timestamps and verified household identity when available; URLs stay out of the form. Drafts and the retry identity survive dialog dismissal and reload in this tab. A queued acknowledgement means Amp stored the event, not that implementation has finished. After an uncertain delivery, Retry sends the same immutable ticket; starting a new ticket is explicitly separate work.
- **Aisle layout:** exit Shop Mode/List Builder and choose **Page options → Arrange route**. Arrange route shows only the aisles, each name above its drag, rename (pencil), and up/down controls, without products or the list actions; **Done** in the sticky header returns to the list. Drag an aisle's handle to move the entire aisle, or use its arrow buttons. Tap the pencil to rename it, then Save; Cancel or Escape discards the draft. Renaming updates every product in that aisle and retains the saved route position and list membership. Names already used by another aisle are rejected rather than merging products. Reorder products within an aisle by dragging their handles on the list.
- **Import:** **Add recipe** opens with the recipe link as its first field: paste a link and press Enter (or Go) to fill the form below, touch it up, then save. A link typed without pressing Enter is kept as the recipe's source. Paste a public HTTPS recipe URL (including NYT unlocked share links), review the draft, then save. This is best-effort extraction of JSON-LD and structured recipe HTML (schema.org microdata and h-recipe/hrecipe), not AI extraction or browser rendering. Imports retain the original URL, description, photo, yield, timing, ingredients, and instructions when supplied. Ingredient section headings (such as Crust and Filling) are kept when the page's recipe card or heading lines group at least two sets of ingredients; an unnamed first group becomes Main. Fractions and common units become editable shopping quantities; ambiguous ingredient wording is preserved with a review warning. Missing or unsupported servings/time use explicitly warned placeholders of 1 serving/1 minute; correct these before saving. Total time falls back to prep plus cook time; resting/marinating may be additional, and recipe yield can mean pieces rather than people. Choose a collection before saving. Blocked pages, collection links, and pages without ingredients/instructions fail without saving. Public DNS addresses and every redirect destination are checked; credentials, IP-literal/local URLs and non-HTTPS destinations are rejected. Fetching remains on the Worker's public network, with no private-network binding. At most three redirects, 20 seconds and 5 MB are allowed. No login/paywall bypass is attempted.
- **Recipes:** create, edit, search by title or ingredient, filter collections, and delete recipes while keeping their meals. Store a source URL, instructions, servings, cooking time, and a photo URL or upload. Uploaded JPG, PNG, and WebP photos up to 1.2 MB are stored once as private SQLite photo assets; recipes and meals share immutable references. Replacing or removing a photo changes only the edited recipe or meal. No external object storage is needed. Uploaded and external photos require a network connection.
- **Meal plan:** Saturday–Friday calendar on desktop and a vertical agenda on narrow screens. “Add a meal” suggests the next open dinner in the selected week. On iPhone and iPad, each day's **+** adds a meal and the header's Today button returns to the current date from any week. Saving captures the complete recipe as an independently editable meal. Tap a meal to see its date, servings, notes, ingredients, and steps; **Edit meal** changes its content and schedule, while **View recipe** opens the source. Recipe pages include dated **Meal history** links, including future plans. Source edits do not change saved meals, and meal edits do not change the source or other meals. Multiple meals per slot, decimal scales, inline notes, and note-only entries are supported. Card actions edit or delete the meal; touch supports swipe-to-delete and hold-to-edit. Deleting a meal preserves its recipe. New-meal recipe previews retain unsaved scheduling edits until save/reload. Detail scaling remains a cooking preview; save a meal's scale in its editor to change the plan. Shopping membership is independent.
- **Cooking agenda:** on the meal plan, tap a day's date or **Cook this day** to open that day's agenda. On first use, choose the dishes and a serving time for each meal slot (breakfast 8:30 AM, lunch 12:30 PM and dinner 6:30 PM by default, in 15-minute steps); Hearth lists each recipe's own steps as an untimed checklist, and a note-only meal adds no steps. An agent can instead save a timed schedule through MCP (below). **Prep ahead** lists untimed tasks by the earliest day they can start (up to three days ahead, or the morning of) with dates and no clock times; an unfinished one stays there and comes forward once, marked **Prep first**, when the step that needs it is next. **All day** interleaves every dish by start time and the meal tabs focus one meal; the agenda opens at the next unfinished step, with earlier steps one tap away. The circle checks a step off or undoes it, the text opens the step with its dish, source step, amounts and meal note, and **Start N min** starts that step's named timer in one tap. Running timers sit in a tray above the list (and in the header's timer panel on every page) with **+1m** and cancel; extending a timer never moves the schedule. **Edit serve time** moves one meal in 15-minute steps, keeping checked steps, steps with a timer and other meals where they are, and refuses a time the remaining work cannot meet with the reason. **Edit** opens the same list for changes and **Done** returns to cooking: tap a step or prep task for its name, details, dish, start, length, timer, amounts, rest, oven, attention and what it comes after, drag its grip to reorder it, tap a serving line to rename or move the meal and to send a dish to another time or off the agenda, and add steps or prep at the end of each list. Each change saves by itself. A longer or added step starts the steps before it sooner instead of making the meal late, a start you choose is kept or refused with the reason, and a step that cannot stay where it was dropped goes back. Checks and running timers keep their place, and a change someone else made to the same step is never overwritten. The agenda is one shared record per date: checks, timers and times are saved on the server, survive reloads, and reach other devices within about five seconds. Only the device that started a timer chimes for it, and a sleeping or locked device cannot be relied on to sound. If a planned meal is edited, moved or removed afterwards, the agenda keeps its steps and offers **Update agenda**. A change that cannot be saved is undone on screen with what to do next. Hearth shows no agent messages, suggestions or approvals anywhere: an agent's advice stays in the conversation it came from.
- **Shopping lists:** each list has a date (any date; several lists may share one) and an optional label such as Top-up. Lists are never finished, locked or archived: earlier lists stay editable and serve as a record of what was bought when. The Shopping page opens the nearest list dated today or later (else the latest). Its list name is the only list picker on the tab: it opens a menu of nearby lists, a dated **New list**, and **All lists…** to rename, redate, delete, or open any list. Shop Mode, List Builder, Add from meals, and Add an item all work on that selected list and offer no picker of their own; Shop Mode and List Builder hide the switcher. **List Builder** shows every grocery item with explicit add (+) and remove (✓) buttons and a grocery search. A grocery is on a list only while it has a row there: “already have it” means never adding it or removing it with ✕, never checking it. Checking means picked up and records the time; the normal (plan) view has remove and package-count controls but no checkboxes and shows no picked-up state, **Shop Mode** has checkboxes and keeps picked-up items checked in place in their aisle, and both removing and checking show a six-second Undo. **Add from meals** lists individual meals by planned week, then unplanned recipes. Selected meals contribute their snapshot ingredients and saved scale; unplanned recipes contribute one batch each. Linked ingredients are grouped by product, compatible units are combined, and whole-package suggestions round up using catalog package sizes. The review step adds to the list selected on the Shopping page (create or switch lists there first). Adjust **Packages to buy** for pantry stock, or enter zero/untick to skip an item. Groceries already on the selected list that are picked up or have a different count are shown under **Needs your decision** and change only when ticked; matching rows just gain the meal as a source. Each list row shows the meals it came from. Incompatible dimensions (weight, volume, or different counts) remain separate and require a manual package count. **All lists** can also add an earlier list's unchecked items to the open list. Lists and counts survive reloads, recipe/meal changes, and catalog package edits. Numeric aisles sort before labels such as Bakery. The store route (saved aisle/item order and mouse/touch drag reordering) is shared by every list. Route changes save for future trips. **Add an item** searches saved groceries as you type (after a short pause): choose **Add** on a result, or press Enter to add an exact match. **Create** (or Enter without an exact match) opens the grocery editor with the typed name, where you set the aisle; saving puts the new item on the catalog and the list in one write. Shop Mode hides Add an item and each item's details. On desktop, Add an item sits in the right-hand column; on iPhone and iPad it sits above the list, Add from meals is an icon at the left of the row, and the icon-only Shop Mode button sits beside the item count. Add from meals offers no recipe search or Select all. Migration 0015 moved the previous single list and any open household extras into one list dated the start of that week; extras became catalog groceries.
- **Grocery items:** one household catalog for your preferred store. Save each store product’s name, URL, aisle (number or label), and the quantity/unit in one package, using the same units as recipes. URLs and aisles can be filled in later; the catalog reports setup gaps. Product pages are not fetched, and prices/availability are not tracked. Use **Add Alternative** to add an alternate ingredient name, or select an existing name to edit it, for exact matching on recipe saves and broader AI search. **Recipe coverage** identifies missing links; **Match ingredients** uses Cloudflare AI to retry ingredients still set to automatic matching, preserving existing links and manual exclusions. Its result reports linked, review-needed, failed, and concurrently changed ingredients. Recipe editors let you select, create, or edit a product without losing the recipe draft; save the recipe to persist its links. Catalog edits are shared across all recipes immediately. Deleting a product unlinks its recipe ingredients and removes it from every shopping list; its recipes are kept.
- **Kitchen timers:** tap the header timer to expand/collapse a left drawer. Names default to the open recipe’s title (first 25 characters), or the first unused **Timer I**, **Timer II**, **Timer III**, etc. when no recipe is open. Names remain editable; the 25-character limit applies only to recipe defaults. Set whole hours (0–99) and minutes (0–59), totaling at least one minute. Each timer shows its local start/end date and time and an hours:minutes:seconds countdown. The header always shows the earliest deadline, including a finished timer until dismissed. Finished timers gently pulse amber and play a quiet two-note chime every 12 seconds until **Done**; reduced-motion settings use a static highlight. Cancel removes a running timer. Timers survive reloads in this browser and synchronize between its same-origin tabs, but are not shared across devices. After reloading, tap the header to re-enable sound. **Test chime** lets you check your volume. Keep Hearth open and the device awake: browsers/iPadOS may suspend audio and background execution when locked or inactive. On returning, timers catch up from their saved deadlines; this is not a system alarm. Landscape iPad layouts use 44-pixel timer controls and leave the header visible above the drawer.

On narrow screens (including phones in landscape), meal, recipe, grocery, and Add from recipes editors fill the screen. The header and action bar stay visible while fields scroll between them, with safe-area padding. Desktop keeps the contained dialog; resizing preserves the draft.

Migration `0011_meal_recipes.sql` copies every current recipe field into historical recipe-backed
meals without changing meal IDs, dates, slots, scales, or notes. It cannot reconstruct older recipe
versions that were never stored. Standalone notes remain separate; matching dates are not enough to
infer which meal they belong to. Ingredient links and collection labels are captured as part of the
snapshot; linked grocery product details remain shared catalog data.

Migration `0014_detached_meals.sql` permits recipe deletion by setting only the meals' `recipeId`
links to null. Snapshots (including `recipe.id` provenance), photos, notes, dates and scales stay
unchanged; meal revisions rotate so stale editors cannot restore deleted links. Meals remain editable
and available to shopping, without a **View recipe** action. Recreating a source with
the same ID does not reconnect old meals. The migration preserves existing rows and revisions and
reinstalls snapshot, photo and revision triggers. Old Worker saves that would erase a detached
snapshot fail without changing it; reload the updated app/Worker before editing those meals.

Uploaded photos live in `photos`, not household/MCP response bodies. New uploads use SHA-256
content identities; migration `0013_photos.sql` preserves and deduplicates identical historical
data URLs under stable random identities, including customized meal photos. Subsequent uploads
reuse matching migrated assets. External and bundled URLs stay unchanged; an external host can
still change the image behind its URL. Assets are retained even after their last reference is removed;
there is no automatic deletion or garbage collection.

Photo writes and entity writes share a transaction. Compatibility triggers extract uploads written
by older Workers. References use the previous schema's `/photos/[a-z-]+.jpg` namespace so old
household readers still work; the response's actual JPEG/PNG/WebP content type controls decoding.
Only the new website Worker can serve these paths, after Access authentication, with private
no-store responses. During rollout an old website Worker may show missing uploaded thumbnails;
reverting only its code does not restore image serving. Rehearse migration and coordinated Worker
replacement before production. Export/restore includes the asset table and preserves existing paths.
Vite proxies `/photos/upload-` as well as `/api` to the local Worker.

When a timer is active, the header has **×**, **+1m**, and **+5m** controls for the timer it displays. Dismiss removes that timer and promotes the next one; adding time updates its deadline without opening the drawer. A finished timer restarts with one or five minutes from now and stops flashing. Extensions preserve the original start time, persist across reloads, and can change which timer is due next. These controls also appear in recipe/dialog headers and have accessible labels and 44-pixel touch targets.

Ingredient names and grocery aliases match after trimming, whitespace normalization, and case folding. A single unambiguous catalog match links immediately when saving recipes (including reviewed imports and MCP writes). Newly created recipes also run the existing AI matcher in the background for remaining automatic ingredients when AI is available; saving does not wait for inference. Existing recipes supply matching context but are not rematched by a new recipe's background run. Choosing **Leave unlinked** disables automatic matching for that ingredient until you choose **Auto-match** or a product again. Use **Match ingredients** to retry unresolved ingredients or match existing recipes after building the catalog.

### AI ingredient matching

**Grocery Linking** in the recipe editor runs the same AI matching pipeline for only that draft's
automatic ingredients, including unsaved additions and name changes. Fields lock while it runs;
existing links, manual exclusions, quantities, and other recipe fields remain unchanged. Results stay
in the draft until **Save recipe**; closing the editor discards them. Other recipes provide matching
history but are never changed by this action. Like bulk matching, this requires Cloudflare AI;
local development reports that it is unavailable and leaves the draft editable.

Background matching, recipe sync, and the bulk button share four stages in `src/ingredient-matching.ts`:

1. **Normalize:** Workers AI's `@cf/meta/llama-3.2-3b-instruct` removes amounts and preparation words,
   corrects obvious spelling errors, and retains variety, dietary qualifiers, and essential product form.
   For example, “Chopped White Onions” becomes “White Onion”.
2. **Retrieve broadly:** search both the original name and the cleaned phrase against all saved product
   names and aliases. Unicode/accent normalization, plural variants, shared words, and up to two edits
   on words at least four letters long collect possible matches. There is **no top-N candidate cap**.
   This is indexed lexical search, not embeddings; unrelated synonyms need aliases in the catalog.
3. **Choose:** `typesafe/jev` receives every candidate plus the original ingredient line, parsed amount,
   recipe title/description/collection, and **all instructions**. It selects a product or explicitly chooses none.
   Only valid selections with confidence at least 0.7 are linked. This threshold is a conservative
   starting point, not a calibrated guarantee of accuracy. Quantities and instructions are unchanged.
4. **Resolve close choices:** A low-confidence result retains up to three products with Jev probability
   at least 0.1, unless Jev assigns `none` probability at least 0.7. With two or more potential matches,
   a second Jev pass receives up to ten distinct other recipes per shortlisted product: recipe title
   and linked ingredient name. These examples come only from links saved before the run, never from
   matches just generated by it. Household usage can distinguish products for baby meals versus adult
   dinners, but never overrides dietary requirements or essential form. No extra call is made when
   there are no examples. Unresolved choices remain unlinked.

Potential matches are saved as ingredient `grocerySuggestions` IDs, not shopping links. Recipe details
show selectable product suggestions; the editor groups them above the rest of the grocery list.
Choosing a product or explicitly leaving an ingredient unlinked clears its suggestions. Renaming an
ingredient in the editor clears stale suggestions too. Confident history-assisted matches retain their
shortlist for review until saved. Deleted products are hidden and removed from suggestions on recipe save.

Imported recipes retain the original ingredient line, including preparation notes; older or manually
entered recipes fall back to their saved ingredient names. Editing the name clears stale original text.
Oversized candidate sets are compared in batches and their winners and ambiguous finalists compared again, rather than dropping
candidates. Recipe context is never silently truncated; context that cannot fit is reported as failed.

The implementation indexes catalog words once per run, keeps candidate prompts compact, and runs up to
three independent ingredients concurrently. Identical in-flight work is shared. Normalization and Jev
decisions are cached in D1 for seven days; selection keys include the complete recipe context and candidate
data, so relevant edits invalidate them. The history pass has a separate cache keyed by the shortlist
and the actual reverse-lookup examples, so saved link/title/ingredient changes refresh that decision.
The new selection cache version does not reuse old cached failures that lack suggestions.
Model failures are not persisted in the cache; a failed history pass still saves its initial suggestions.
Saving uses an
atomic recipe/context and catalog-revision check: changes made during inference are preserved, and stale
links are reported as skipped. A retry processes the latest saved data.

AI matching requires a Cloudflare deployment with the `AI` binding and sufficient **AI Gateway
credits for Jev**. The production website/MCP configuration and their disposable Previews provide that binding.
Local development remains network-independent: recipe saves use exact matching, and the AI button
explains that a Cloudflare deployment is required. New browser recipes and MCP `create_recipes` batches
start best-effort background matching after persistence, using Workers' `waitUntil` lifetime (up to 30 seconds
after the response). Inference stops after a 20-second budget so completed decisions can be persisted before
the window closes; unfinished ingredients remain retryable. Edits do not start another run. Model failures,
concurrent edits, or runtime termination can leave ingredients unresolved without failing the save; retry with **Match ingredients** or
`match_groceries`. Refresh the household or reread recipes through MCP to see completed links and suggestions.

Browser and MCP saves send `expectedRevision` from the original read (or `null` for creation).
Completed matches rotate that revision, so stale edits return a conflict instead of erasing matches
or recreating deleted recipes. **Load latest** asks before replacing the complete draft with the saved
recipe; **Keep editing** retains the draft. Programmatic writes require the same guard. See
[Shared-state safety](#shared-state-safety) for the app-wide contract.

An exploratory nine-case live evaluation covered typos, 65 onion candidates, aliases, dietary qualifiers,
fresh/canned context, and unsuitable substitutions. The final pipeline made **9/9 correct decisions**.
The cheaper 3B normalizer retained the right ingredient identities but produced singular phrases in only
7/9 cases; retrieval handles the remaining plurals. A 1B alternative rejected JSON-schema output, and
an 8B alternative dropped “toasted”, so neither replaced the 3B model. This small fixture is not proof of
general accuracy; review saved links, especially dietary restrictions.

Compact Jev candidates reduced observed input tokens from 10,610 to 7,585 (about 28%). A sequential
uncached direct-model pass took 3.93 s; concurrent optimized passes took 1.89–2.40 s. The final fresh Preview
recorded 4.15 s uncached and 0.80 s on a repeated, cached pass with **zero model calls**, including D1
reads/writes but excluding HTTP/Access transit. These are small same-orb observations, not latency guarantees.
API reports include model-call/cache-hit counts, candidates, stage times, and total matching time;
stage times sum overlapping calls and can exceed elapsed total time.

Matching also emits structured Cloudflare Worker logs with an `ingredient_matching_` event prefix and
a shared `runId`. `started` includes model names and a validated Cloudflare Ray ID; `batch_started`
records recipe/catalog/ingredient counts and the eligible backlog. `progress` records completed,
remaining, in-flight, proposed-match, failure, and model/cache counts every 25 completed ingredients,
at the end, or on the next ingredient completion after 15 seconds. It is not a heartbeat during a stall.
`persisting` records proposed writes; only `completed` reports the final saved `matched` count,
concurrent-edit `conflicts`, full timings, and a `complete` or `partial` outcome. `complete` means the
run finished without failures/conflicts, not that every ingredient found a product. `ingredient_failed`
includes snapshot-relative recipe/ingredient indexes, stage, candidate count, elapsed time, and a fixed
failure category. `failed` marks a request-level failure, including snapshot/persistence errors.
Logs exclude recipe/product text, raw exceptions/model responses, cache keys, and credentials.
An HTTP 200 alone does not establish matching success; inspect `completed`. A start without a terminal
event is inconclusive (the request may still be running, interrupted, or missing logs). These logs do
not detect page navigation or turn the request into a durable background job.

Grocery quantity/unit describe one store package. Add from recipes normalizes compatible requirements, applies each selected meal's saved scale, and suggests whole-package counts for explicit review; it does not automatically populate the list. Its additions preserve existing list amounts atomically, including amounts changed by another client during review. Recipe-detail scaling remains a cooking preview; instruction text stays as written.

The website's `POST /api/shopping-lists/:listId/items` and MCP's `add_shopping_items` accept
`replace:true` with `expectedPurchase:{listId,groceryId,checked,packages}` on a confirmed item.
Send the purchase the shopper reviewed, including the original checked flag (0/1 on the website,
boolean on MCP). If the count or flag changed, that item stays untouched and returns in `conflicts`.
Ask again before replacing it. A missing list, product or reviewed row rejects the whole batch.
For older callers, `replace:true` alone still replaces without comparing the purchase.

The app uses one shared household, with no per-person app accounts or roles. Household changes are saved to the server; kitchen timers are the device-local exception. Returning to the app or reconnecting refreshes household data without replacing open drafts. Browser calendar dates are used without UTC conversion. Local development is network-independent after dependencies are installed; this is not an offline-sync PWA.

### Shared-state safety

Recipes, meals, groceries, collections, shopping lists, and shopping order carry opaque `revision`
tokens. A full save sends `expectedRevision` from the draft's original read; `null` means create only.
Deletes also require the version being deleted. Stale or missing expectations return a conflict,
never an overwrite or a recreated deleted record. Old open clients must reload before using these
endpoints. Website and MCP writes share the same atomic storage guards; database triggers rotate
tokens for direct and indirect changes, including matching and collection renames.

The editor keeps an unsaved draft on conflict. **Load latest** asks before replacing it; it does not
silently merge fields or retry the write with a newer token. Resume refreshes and late network
responses cannot substitute a newer token into an older draft. Verify these flows with
`npx task state:smoke -- <local-url>` on desktop Chromium and touch WebKit.

Quick actions express narrower intent: meal-note patches compare the original note and update only
that note; extra checkboxes update only their checked flag. Inline shopping amounts compare the
opening count (`expectedPackages`) at commit. A stale count returns 409 and keeps the draft open.
Checking off the same item does not block an amount edit. Legacy requests without an expected
count still set the requested fields unconditionally. These actions do not grant
permission to recreate a deleted meal, extra, recipe, or grocery. This is conflict detection and
resume synchronization, not continuous live collaboration or offline write queuing.

## Links, sharing, and history

Use **Share link** in page or dialog headers. Exit Shop Mode or List Builder to access it.
Supported browsers open their native share sheet for texting; others copy the link with a confirmation
checkmark. If clipboard access is denied, a copyable link is shown instead. Recipients still need the
existing household sign-in; links do not grant access or contain credentials.

Hearth extends its existing hash URLs, so the app document, Access policy, manifest scope, and old
`#plan`, `#recipes`, `#shopping`, and `#groceries` bookmarks remain compatible; retired `#recipe-checklist` links open the meal plan.

| Location            | URL state                                                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Meal plan           | `#plan?week=2026-10-31` (local Saturday date; sharing pins the selected week)                                      |
| Shopping            | `#shopping?mode=focus`; modes are `focus`, `builder`, `arrange`, or the default list; builder search also restores |
| Recipes / groceries | `collection=<saved collection ID>` on recipes and `search=…` filters                                               |
| Recipe details      | `view=recipe&id=<saved recipe ID>`, optional `meal=<saved meal ID>` and `scale=2`                                  |
| Meal content editor | `view=editor&id=<source recipe ID>&meal=<saved meal ID>` edits the saved meal snapshot                             |
| Saved editors       | `view=editor`, `meal`, `grocery`, or `collection` with `id=<saved ID>`                                             |
| Flow entry points   | `view=import`, `collections`, `chatgpt`, `shopping-recipes`; editors without an ID open a new blank form           |
| New meal            | `view=meal&date=2026-11-04&recipe=<saved recipe ID>` (no draft note, slot, or edits)                               |

Back/Forward restore pages, weeks, modes, filters, and nested dialogs. Closing a dialog returns to its
in-app parent. A freshly opened deep link gets its underlying Hearth page as a Back destination;
reload reuses that history instead of adding duplicates. Reload and shared links resolve saved entities from authenticated household data; missing or
deleted entities show an unavailable message rather than a stale recipe or a new editable copy.
Typing search text and changing cooking scale replace the current history entry, avoiding one Back
press per keystroke. Other navigation adds entries.

Unsaved recipe/import, grocery, collection, and meal edits are never serialized into a URL or browser
history storage. Sharing/reloading/Forward opens the saved item or blank flow, not a private draft.
Nested meal → recipe previews retain their meal draft only in document memory until save/reload.
Timers, open menus, drag gestures, and pending writes are transient and aren't shareable destinations.

Run `npx task ui:setup`, then `npx task navigation:smoke` for local Worker/database E2E coverage on
desktop Chromium and touch iPhone/iPad WebKit profiles. Actual Apple installation, OS link handoff,
native share sheets, and sign-in in the standalone app still need physical-device verification;
website routing cannot force iOS to open a texted link in an already installed web app.

## Logo and device assets

Hearth's Roman mosaic ember identity uses outlined lettering and true vector artwork, not generated
image crops. Review and download the kit at `/brand/` in production (household sign-in required),
or `/brand/index.html` in Vite development. `src/brand.ts` owns the vector masters shared with MCP consent.
Run `npx task branding:generate` after editing the masters, and commit the generated assets.
Generation uses pinned resvg and needs no system fonts, Python, or ImageMagick.

- `public/brand/`: transparent SVG and high-resolution PNG logos/icons; full-color, olive-only, and
  cream-reversed treatments; detailed, small, and micro symbols; a 1200 × 630 sharing card and lettering license.
- Browser tabs: SVG favicon, 16/32/48 px PNGs and multi-frame ICO; a single-color Safari pinned-tab mask.
- Apple home screens: opaque 120/152/167/180 px PNGs, including the conventional `/apple-touch-icon.png`.
- Web-app shortcuts: 192/512 px standard and separately padded maskable PNGs referenced by
  `/site.webmanifest`. Maskable artwork fits within the central safe circle; no pre-rounded outer container.

The installation PNGs and manifest listed in `src/install-assets.ts` are publicly readable on the
production custom domain so home-screen installers do not need the browser's Access session.
A separate path-specific Access application bypasses only those destinations; the Worker allows only
exact file paths with GET/HEAD. The existing Worker-level sign-in policy still protects everything else,
including favicons, the brand kit, sharing card, app HTML/JavaScript, and API. The workers.dev address
retains the blanket Access gate. Do not widen the exception to `/icons/*` or a bare hostname.
The manifest adds home-screen identity, not a service worker or offline support. Installation and icon
refresh depend on the browser; actual iPhone/iPad/Android installation requires physical-device verification.
After deployment, remove any old home-screen shortcut, open Hearth and sign in in Chrome on the iPhone,
then use **Share → Add to Home Screen** again to refresh a previously cached icon.
Open Graph/Twitter metadata references the sharing card, but public crawlers cannot fetch the private
website; distribute the downloadable card directly rather than bypassing Access for link previews.
`npx task test` includes real Worker/Static Assets smoke coverage for metadata, MIME types, dimensions,
ICO frames, vector delivery, public installation reads, and anonymous denial elsewhere, alongside the MCP consent flow.

## Check the app

```sh
npx task check  # TypeScript, Oxlint + vendored rules, Oxfmt, integration tests and Chromium write races
npx task build
```

`npx task browser:races` runs the browser part alone. It installs the pinned Chromium headless shell
on first use, builds the site separately from `dist`, and runs selected desktop scenarios from the
navigation, state and cooking smokes in parallel. Each suite gets its own local Worker and empty D1.
No dev server, sample data or credentials are needed. On Linux hosts missing browser libraries,
run `npx task ui:setup` first. The checks cover duplicate ingredient totals, shopping review choices,
disappearing editors, partial receipts, lost cooking responses, stale reads and timers across dates.
Keep the scenario prefixes in `tools/browser-races.ts` in sync when renaming checks: missing or
ambiguous matches fail the run.

We do not use unit tests. Every change must be validated with smoke tests or end-to-end testing of the affected behavior; static checks and builds alone are not sufficient.

### Other browser checks

With an **empty disposable local household**, running local services, and `agent-browser`, use `npx task groceries:smoke` to exercise recipe-side product creation, draft preservation, central coverage, Add an item's Use existing path, manual membership across reloads and meal edits, Shop Mode filtering, mouse and native Chromium touch dragging within aisles, drag cancellation, saved route ordering, product disclosures, and narrow layouts. It creates and removes its own fixtures and restores the previous route; it refuses remote hosts and nonempty households. Review screenshots are written to `.amp/in/artifacts/`. Chromium narrow-layout and emulated-touch checks are not a physical-device or Safari test.

With **sample meals loaded** locally, use `npx task shopping:smoke` to check smooth list and route-editor reordering with native mouse/touch input, consecutive reorders and rapid check/uncheck during delayed Worker saves, ordered persistence, independent failed-write rollback, stale-refresh protection, cancellation, failed-save rollback after scrolling/disclosure, acknowledged-write/failed-refresh recovery, reduced motion, keyboard controls, pending-exit warning semantics, and reload persistence. Animated-row re-grab and repeated-keyboard checks slow animation playback to deterministically overlap real saves. It restores the existing order and membership, and saves a review recording and screenshot in `.amp/in/artifacts/`. Use `npx task shopping:smoke -- --no-record` to run all assertions without video encoding. `npx task shopping:smoke -- --cleanup-check` intentionally fails during a delayed save, then verifies the exact household remains restored after the delayed write would have completed. Do not run concurrent household edits during these checks.

Run `npx task ui:setup` once to install pinned Chromium and WebKit inspection tools outside the checkout, then `npx task ui:smoke` against local development with sample meals loaded. It exercises desktop Chromium/WebKit and mobile WebKit layouts at 393×852, 320×568, and 820×1180, plus each mobile layout's landscape orientation. Coverage includes navigation, search, nested dialogs/draft cancellation, recipe scaling and scrolling, household-item writes, Add an item search and membership, Shop Mode, compact product disclosures, hiding single-item grips, timer persistence/focus, pointer reordering, keyboard arrows, rotation during drag, persisted package sizes/order/membership, and horizontal-overflow/44px grip checks. It restores the exact starting household and writes a result matrix and review screenshots in `.amp/in/artifacts/`. Run mutation smokes serially. These are Linux WebKit mobile profiles, **not physical iOS/iPadOS or Safari**; taps use touch input, while WebKit drag checks use mouse pointer input. Native touch dragging is covered by the separate Chromium shopping smoke. Physical-device keyboard, safe-area, background/audio, and Safari gesture testing remain necessary before claiming device-level coverage.

`ui:smoke`, `navigation:smoke` and `state:smoke` take `--only <regex>` after the optional URL to run just the checks whose printed `case: check` label matches, case-insensitively, such as `npx task ui:smoke -- --only 'desktop-chromium: whole-aisle'` or `npx task navigation:smoke -- http://localhost:8788 --only 'meal plan'`. Cleanup still restores the household, and a pattern that matches no check fails. Selected checks still share each case's browser page with the skipped ones, so rerun the full suite once before shipping.

Run `npx task cooking:smoke -- http://localhost:8788` after `ui:setup` against the empty fixture Worker (`npx task dev:empty`) to exercise the cooking agenda in WebKit at iPad landscape and portrait and iPhone sizes and in desktop Chromium. Each profile seeds its own disposable weekend through the API (`tools/cooking-fixtures.ts`: five dishes with four prep windows on a Saturday, one dinner on the Sunday) and checks both entry points and Back, prep windows, interleaved order, separate 44-pixel check/text/timer targets, step dialog dismissal with scroll and focus return, concurrent linked timers through reload and in the header panel, prep coming forward once, the 15-minute dinner move with a finished step and a running timer, optimistic rollback, a stale and an impossible serving time, first-time setup, a note-only meal, reconciliation after a meal edit, and that no agent wording appears. It also edits a two-dish dinner: every step field, adding, removing and turning steps into prep, dragging within and across dishes, a refused drop, serving times and dishes, another cook’s conflicting change and a save whose answer was lost. It verifies meals and shopping state are untouched, saves screenshots to `.amp/in/artifacts/cooking-*.png`, and removes its meals and recipes; the agendas it saved stay on their dates, so a rerun uses the next free weekend. `--only <regex>` works as for the smokes above.

The confirmed timer check leaves the agenda before the start saves, fails the next read, then verifies the header picks up another cook’s extension without a second start. It advances two browser clocks to the saved deadline and checks that only the starting browser schedules the Web Audio tones. It does not test physical speakers, an actual iPad or a locked screen.

With local development running and `agent-browser` installed, `npx task timers:smoke` exercises the actual timer UI, browser storage, and native Web Audio. It checks validation, hour/minute conversion, deadline ordering, start/end times, landscape/narrow layouts, touch-target sizing, collapse/focus, navigation, reload recovery, a real one-minute expiry, audible-tone scheduling, flashing/reduced motion, dismissal, and cancellation. It uses an isolated browser session and closes it afterward. Chromium layout checks do not replace testing sound, touch, and background behavior on a physical iPad in Safari.

Run `npx task ui:demo` after `ui:setup`, with local services and disposable sample meals, to record a captioned mobile walkthrough in `.amp/in/artifacts/concept-a/`. It exercises grocery/collection/recipe/meal CRUD, nested drafts, filtering, preview versus saved scaling, shopping checks/route/extras/focus mode, live NYT import, ChatGPT setup, and a real timer expiry. Assertions check persisted data and the exact original household is restored in cleanup. The video uses Chromium touch emulation, not a physical phone. AI matching and external ChatGPT installation are not performed; upstream import failures are shown honestly. Run this serially with other household mutation checks.

Use `npx task ui:demo:smoke` with the same local prerequisites to reject actual browser saves for route ordering and extra-item checking, and interrupt a recording after a persisted grocery write with a teardown error. It verifies the demo exits unsuccessfully for each injected failure, restores the exact household, and removes recording scratch files. Its recordings stay in temporary directories, so the review video is not overwritten. Do not edit the household concurrently.

`npx task test` runs integration smoke tests that bundle the actual Workers with Rolldown and exercise disposable local D1/KV via Miniflare. They cover API CRUD, SQL persistence, validation, delete protection, seeding, signed Access tokens, CSRF rejection, and MCP OAuth and recipe operations. Authentication tests verify valid tokens and reject forged signatures, incorrect issuers or audiences, expired or not-yet-valid tokens, and missing expiry or audience configuration. Tests do not use the development household database. Use browser or isolated Preview end-to-end testing for changes needing UI or real Cloudflare coverage.

Matching integration smoke coverage exercises actual Worker/D1 persistence with upstream wire fixtures,
including broad retrieval, original context, uncertain/malformed/outage responses, concurrent edits,
in-flight deduplication, bounded concurrency, cache expiry/invalidation, and oversized inputs. For live
model accuracy and complete Preview/browser coverage, use:

```sh
npx task matching:eval -- models .amp/in/artifacts/matching-models.json
npx task preview -- up --empty
npx task matching:eval -- preview-ui .amp/in/artifacts/matching-browser.json
npx task preview -- down
npx task preview -- list
```

Live evaluation consumes real Cloudflare credits. Preview modes require an **empty owning thread Preview**,
create and remove their own fixtures, and never use production. They perform two persisted matching passes
to measure cache reuse; existing seven-day cache entries may make the first pass warm. `models` is uncached.
Use `normalization` instead of `models` to enforce strict singular-phrase quality independently, optionally
passing a normalizer model as the third argument. This stricter exploratory check currently fails 2/9 cases
on plural wording; the complete pipeline handles those cases correctly. Reports include raw model outputs
for diagnosis. Browser mode also checks loading, persisted coverage refresh, and narrow layouts, and saves
screenshots to `.amp/in/artifacts/`. Always tear down the Preview when testing ends, including after failure.

All generic [anti-slop](https://github.com/dmmulroy/anti-slop) rules are enabled in `oxlint.config.ts`. Their source, CLI integration test, license, and upstream revision are vendored under `tools/oxlint/anti-slop`; unit tests are omitted. Do not modify the vendored snapshot during formatting.

**Known sandbox limitation:** Oxlint 1.85's JS plugin allocator can crash on small E2B instances before linting ([upstream issue](https://github.com/oxc-project/oxc/issues/20331)). The check task reports that failure rather than bypassing rules. If affected, run `npx task check` on a machine that supports the plugin allocator before deployment.

Use `npx task audit:production` to check production dependencies and `npx task audit` to include the development toolchain.
Individual checks are available as `typecheck`, `lint`, `format:check`, and `test`; use
`npx task format` to apply formatting.

The main `typecheck` gate uses pinned **tsrs** with the unchanged root tsconfig on Linux
x64/arm64 (GNU/musl) and Apple Silicon; Windows and Intel Mac are not supported by this
checker release. Use `npx task typecheck:tsc` for an explicit incumbent TypeScript comparison.
The separate `npx task typecheck:tools` still uses tsc; its compiler is not part of this
migration. TypeScript dependencies and Vite/Alchemy tooling remain
installed. See the [migration scope, evidence, cache safety, and rollback](docs/tsrs-pilot.md).

## Performance monitoring and tracing

[The Axiom plan and runbook](OBSERVABILITY.md) covers the server-first rollout, measured operations,
browser correlation/Web Vitals, privacy and sampling limits, dataset/secret setup, dashboard queries,
proposed SLOs/alerts, and the remaining native Cloudflare/synthetic-monitoring work before broader access.
Missing ingestion credentials disable exports; ordinary local development does not send household telemetry.
`npx task test` exercises Worker/D1/KV instrumentation with disposable ingestion receivers.
`npx task telemetry:smoke` builds the actual SPA and exercises browser telemetry, persistence, failed saves,
decode/network failures and ingestion outages against a disposable Worker/D1; it requires `agent-browser`.

## Repeatable performance benchmark

```sh
npx task benchmark                         # Build production assets and print measurements
npx task benchmark -- /tmp/hearth-perf.json # Also save a machine-readable report
```

Run before and after changes on the same idle machine and Node version. The benchmark uses the actual
Worker and disposable Miniflare D1, never the development household or Cloudflare. It validates seeded
data and catalog-list sizes before timing. No additional dependencies or running dev server are required.

The fixed fixtures cover 50 recipes / 100 meals, 500 recipes / 2,000 meals, and 50 recipes / 100 meals
with 32 KiB of synthetic base64 photo data per recipe. Every recipe has 12 ingredients; meal scales
vary and dates span September 2026. Synthetic photo bytes approximate transfer size, not image decoding.
Each workload gets five warmups and 25 timed samples. CPU samples average ten calls; API samples cover
one request through JSON body consumption. Output includes median and p95 milliseconds per operation,
raw/gzipped response and production JS/CSS sizes, and Node/CPU metadata. Gzip sizes use Node's default
compression settings, which can differ from Vite's size report. Setup, migration, and build time are excluded.
API measurements also compare export disabled with 100% traces/events delivered to a disposable local
ingestion receiver (`household-api-telemetry`); this is not a live Axiom/Cloudflare network benchmark.

Initial September 2026 pass, same orb (warm-run medians, milliseconds):

| Workload                               | Before | After |
| -------------------------------------- | -----: | ----: |
| Large household, weekly shopping       |  12.28 |  2.72 |
| Large household, monthly shopping      |  98.36 | 10.81 |
| Large household, formatting 60 amounts |  1.179 | 0.021 |
| Large household, household API         |  34.37 | 32.52 |
| Household with photos, household API   |  56.77 | 58.69 |

The main improvements are indexed recipe lookup, one mutable accumulation set per ingredient instead
of repeatedly copying provenance, and reused number formatters/decoders. That build also retained shopping
totals until recipes, meals, or dates change; the CPU benchmark measures recomputation, not this cache benefit.
Small weekly workloads and API timings are noisy; repeat runs rather than treating these figures as thresholds.
Production JS is essentially unchanged (102,200 → 102,210 gzip bytes).

**Historical transfer costs:** that run reloaded inline photos with the whole household and the photo
fixture transferred 1,691,051 bytes (1,252,227 gzipped). Uploaded images now load separately through
immutable asset references; those historical transfer figures do not describe the current schema.
Every mutation still reloads the household's structured data. These are local warm-process measurements, not production
latency, cold starts, Access authentication, browser rendering, Core Web Vitals, or mobile-device results.
There are no hardware-dependent pass/fail timing thresholds; correctness failures still fail the command.

### Browser benchmark

```sh
npx task ui:setup                                          # Once per orb: installs Playwright Chromium
npx task benchmark:browser                                 # Against the running local Worker on :8787
npx task benchmark:browser -- --rounds 5 --cpu 4 --out /tmp/hearth-browser.json
```

Measures the built Effect UI app in headless Chromium against a local Worker and its household:
time until the meal plan is drawn, network and image bytes while visiting Recipes, JS heap,
Plan → Recipes and Recipes → Groceries navigation, and scroll frame intervals. `--cpu 4` throttles
the CPU fourfold, closer to a phone. Rebuild (`npx task build`) and restart the Worker before
measuring app changes; compare runs against the same household on the same idle machine.

## Deploy to Cloudflare

Deployment is **not performed** as part of local setup. Review it before running: this provisions shared infrastructure and applies migrations.

Production is served at **https://hearth.joesaia.trade**. Alchemy manages the Worker's custom domain, with DNS and TLS provisioned by Cloudflare. The `workers.dev` address is also enabled; both addresses use the same Worker-level Access policy and household database.

Production is protected by Cloudflare Access for the `saiaai` team. Alchemy manages the Google identity provider and Worker-level Access application, including preview URLs. Only `joe5saia@gmail.com` and `shannonnitroy@gmail.com` may sign in, using Google, with seven-day sessions. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in the deployment environment; mark the client secret as a secret in Amp. The Google OAuth callback is `https://saiaai.cloudflareaccess.com/cdn-cgi/access/callback`. The Cloudflare token also needs permission to manage Access applications/policies and identity providers. Local development does not provision or require Access.

The Worker verifies `Cf-Access-Jwt-Assertion` using the team's public signing keys. It requires an RS256 signature, the exact team issuer, the application's audience tag (bound by Alchemy as `ACCESS_AUD`), a subject, and a valid expiry. Missing or forged assertions fail closed; an email header alone never grants access. This works with Cloudflare's Static Assets router, which does not forward `ctx.access` to the app Worker.

Alchemy also manages a 30-day **Hearth deployment smoke test** service token and a Hearth-only
Service Auth policy. Provisioning it requires **Access: Service Tokens Write**. Its signed
`common_name` must match the `SMOKE_CLIENT_ID` binding; the Worker permits only GET/HEAD for this
identity and rejects mutations. Cloudflare uses an empty `sub` for service tokens. Other service
identities fail closed. This does not change the household Google policy or expose an Access bypass.

1. In the Amp project's Secrets & Env Vars, set `CLOUDFLARE_ACCOUNT_ID` as an environment variable and `CLOUDFLARE_API_TOKEN` as a secret. Scope the token to the intended account with **Workers Scripts: Edit**, **D1: Edit**, and **Secrets Store: Edit**. No interactive profile is needed. Outside Amp, export these variables in your private environment.
2. Set the Google client credentials described above. Never commit credentials or copy them into orb setup scripts or snapshots. Refresh an existing orb with `amp orb restart-processes` after changing Amp secrets.
3. Run `npx task cloud:check` to validate credential configuration. This checks presence and format, not live authorization or all required permissions.
4. Hearth keeps its Alchemy state in its own store, the `hearth-state` Worker, pinned in `alchemy.run.ts` to the account it lives in (see `AGENTS.md`, "Alchemy state store"). It is provisioned, and it is the only store Hearth uses: the account's old shared `alchemy-state-store` was retired on 2026-12-07. When setting up a new account, obtain approval, change the pinned `accountId`, and run `npx task cloud:bootstrap` to provision its state Worker, Durable Objects, and Secrets Store secrets. Do not delete the state store or its encryption key.
5. Run `npx task plan` to build assets and preview the `production` stage against the bootstrapped state store. Cloud tasks use `CI=true`, so missing credentials or a missing/outdated state store fail instead of prompting to set them up. Do not run a plan with an unfinished local bootstrap: Alchemy may resume it during state initialization.
6. After reviewing the plan and approving deployment, run `npx task deploy -- --yes`. This builds assets, updates the Worker, binds D1, and applies pending SQL migrations. Serialize deployments to the same stage across orbs. Production access is account-scoped: stage names are not an authorization boundary.
7. Open the returned HTTPS Worker URL and sign in with one of the two allowed Google accounts.

Production website requests pass through Cloudflare Access, with a narrow custom-domain exception for
the installation files listed in `src/install-assets.ts`. Keep the Worker-level allowlist in place; do
not add broad bypass or account-wide policies as a workaround. The separate MCP Worker protects only
consent with Access and uses OAuth for its API (see below). Credential configuration and read access
do not establish deployment permissions; verify cloud writes only during an approved bootstrap or deployment.

`alchemy.run.ts` is the production infrastructure source of truth. Its inferred environment types are used directly by `src/server.ts`. `cloudflare.config.ts` shares the entrypoint, compatibility date, and asset routing with the on-demand Preview workflow below. Its default export configures **cf Preview builds only**; Alchemy still owns production infrastructure and local development. `alchemy dev` keeps its state and SQLite data locally in `.alchemy/`; cloud operations use the `hearth-state` store (`Cloudflare.state({ workerName, accountId })`) so separate orbs and CI share deployment state. Never run destructive infrastructure commands casually. Keep production bootstrap, deployment, and migrations out of orb setup, resume, and preview services.

The Cloudflare CLI is pinned as a project dependency. Use `npx task cf -- --help` or
`npx task cf -- cli search "<task>"` for resource commands. These operate on remote resources by default;
credential access does not authorize writes. Do not use `cf deploy` to bypass Alchemy's production ownership.

## On-demand Cloudflare Previews

Use these when testing real Workers, Static Assets, D1, Access, or network latency matters. Keep using
Amp portals for local iteration and their review tools; a Cloudflare Preview is a complementary remote
environment, not an Amp portal. This uses Cloudflare's **native Worker Previews**, not Alchemy stages,
legacy version URLs, or a second production Worker. Uses the pinned `cf` CLI and Cloudflare Vite plugin
2 beta; no direct Wrangler dependency is required.

From the thread's working branch, with `AMP_THREAD_ID` set to its full thread ID:

```sh
npx task preview -- up                # New D1: current production seed; updates preserve data
npx task preview -- up --empty        # New D1: fixture-only, no production export
npx task preview -- test              # Recheck Access/assets/API and D1 persistence; print latency samples
npx task preview -- list              # Account-side inventory, including partially provisioned resources
npx task preview -- down              # Delete this thread's Preview and ALL its supporting resources
npx task preview -- gc                # Delete managed previews past their cleanup deadline
```

The website and MCP workflows call `cf d1 migrations apply <database-id>` with the existing
`d1_migrations` history table, then `cf previews deploy --preview-name <name>` in their respective `cf-preview` and
`cf-mcp-preview` modes. Vite builds the Worker and website assets into `.cloudflare/output/v1/`;
MCP builds omit client assets. Serialize website and MCP builds within one checkout because they share
that output directory. Normal production asset builds and local dev do not enable the Cloudflare plugin.
Provisioning writes the isolated bindings to private `worker.json` files and passes their path only to
the Preview build. The config rejects non-Preview Worker builds. Keep API precreation with
`ignore_base_config=true`: `cf` currently has no matching flag, and inheriting production bindings is unsafe.

`up` prints the stable HTTPS URL, deployment ID, and UTC cleanup deadline. Sign in with the same Google
accounts allowed in production. Share **only this stable URL**: immutable deployment URLs retain the
parent Worker's Access policy, whose audience the Preview intentionally does not accept. Each thread
gets an isolated D1 database seeded from current production by default; use `up --empty` for fixture-only checks.
Repeated `up` preserves the Preview URL/database and applies new migrations. Serialize commands for a
given thread across orbs. Separate threads use separate databases and credentials.

The Cloudflare API token needs account-scoped **Workers Scripts: Edit**, **D1: Edit**,
**Access: Apps and Policies: Edit**, and **Access: Service Tokens: Edit**. It must be able to read the
existing Hearth Worker and Access policy. No Google client secret or Alchemy bootstrap is needed.
The workflow discovers the production Worker through its Alchemy tags and refuses ambiguous targets.
Its preview URL setting must already be enabled; the script never changes production settings or runs
`cf deploy`. Permissions to create previews do not authorize production deployment.

Each Preview has a hostname-specific Access application, copied household allow policy, and a seven-day
service token restricted to that application. `LOCAL_DEV` remains `false`; the normal signed Access JWT
checks run in the Worker. `PREVIEW_CLIENT_ID` binds that Preview's service identity for reads and writes
to its isolated D1. Production leaves this binding unset and keeps its smoke identity read-only.
A second Access application named with the `-install` suffix mirrors the production path-specific
installation-file exception. It is tracked by `list`, `down`, rollback, and expiry cleanup, including
when it is the only resource left after partial cleanup. Automation credentials are saved mode `0600`
under the gitignored `.wrangler/hearth-previews/<name>/` directory; never print, commit, or share them.
The legacy `.wrangler` state paths remain unchanged so existing Previews and credentials stay recoverable.
A new orb running `up` rotates only that Preview's token if its one-time secret is unavailable locally.
For additional API validation or performance fixtures, use the authenticated request helper:

```sh
npx task preview -- request <name-from-list> GET /api/household
npx task preview -- request <name-from-list> POST '/api/demo?today=2026-09-28' '{}'
```

The built-in smoke test checks anonymous installation PNG/manifest GET/HEAD, denied installation POST
and private/descendant paths, authenticated HTML/JavaScript/API, and a disposable D1 write/read/delete
cycle without clearing existing fixtures. During `up`, read-only route probes share a one-minute
readiness budget. Standalone `test` probes once, and neither path replays mutations. Its ten warm API timings include Access
and network latency from the orb, not Worker CPU or a load test. For performance comparisons use the
same fixtures, client location, and multiple runs. Preview logs are enabled in Cloudflare's Preview
Observability tab; `cf` does not yet stream native Preview logs.

**Cleanup is mandatory when testing/review ends.** `down` removes the Preview first, verifies its absence,
then deletes its D1 database, Access application, service token, and local credential files. It refuses
non-managed names and never deletes the parent Worker or production resources. It is safe to retry after
a partial failure. A failed first `up` attempts rollback; a failed update preserves existing resources
and data for diagnosis. If rollback fails, the error prints the exact cleanup command.

Resources carry a UTC cleanup deadline in their names (six to seven days after creation). `up` runs
`gc`, and `gc` discovers expired resources from Cloudflare, even after an orb is lost or Cloudflare evicts
a Preview. **The deadline is not a Cloudflare TTL: no background janitor runs.** Do not rely on inactivity,
orb deletion, or Cloudflare's Preview limits to remove D1/Access resources. For recovery from any orb:

```sh
npx task preview -- list
npx task preview -- down <name-from-list>
```

References: [Previews](https://developers.cloudflare.com/workers/previews/),
[configuration](https://developers.cloudflare.com/workers/previews/configuration/),
[resource isolation](https://developers.cloudflare.com/workers/previews/resources/), and
[Access precedence](https://developers.cloudflare.com/workers/configuration/cloudflare-access/#understand-access-hierarchy).

### GitHub push-to-deploy automation

`.github/workflows/deploy.yml` runs on every push to GitHub's `main` branch. It installs the
Node version from `.node-version` and pinned dependencies, runs `npx task browser:races`
before `npx task deploy -- --yes`, then runs the read-only `npx task mcp:smoke`.
Deployment builds assets and updates both production Workers and pending D1 migrations using
Hearth's existing `hearth-state` Alchemy store. Its `--yes` lets Alchemy upgrade that store when an
Alchemy bump needs it, and would create the store if it were missing, so never delete `hearth-state`.
Migrations must tolerate the previous website and MCP Workers writing during rollout: add schema
compatibly, preserve invariants for old SQL writers, then switch readers/writers. The meal-snapshot
migration uses compatibility triggers so an old insert captures its recipe and an old source change
recaptures it; same-source writes preserve the snapshot. Revision triggers observe old SQL writes too,
but stale-client rejection only applies once the new Worker serves the request. Do not assume a
database migration and two Worker updates are an atomic deployment.
A push containing multiple commits deploys the pushed tip once, not each intermediate commit.
The production concurrency group queues up to 100 pending runs without interrupting an active
deployment; GitHub processes them in queue-entry order, not guaranteed commit order.

Before enabling this workflow on `main`:

1. Disable the previous Amp post-receive deployment hook and wait for any active deployment
   to finish. GitHub concurrency cannot lock deployments running in an Amp orb; use only one
   deployment owner at a time.
2. Create a GitHub Actions environment named `production`. Add environment variables
   `CLOUDFLARE_ACCOUNT_ID` and `GOOGLE_CLIENT_ID`, and environment secrets
   `CLOUDFLARE_API_TOKEN` and `GOOGLE_CLIENT_SECRET`. Amp project credentials are not copied
   to GitHub automatically. Use the existing production credentials and Cloudflare permissions
   described above, including Workers KV and Access service-token management for this stack.
3. Restrict the environment to `main`. Leave required reviewers off if deployments should run
   without manual approval, and ensure Actions is enabled for the repository.

Failures stop the run and appear in GitHub Actions; there is no automatic rollback or retry.
The workflow does not perform the Amp owner's authenticated website browser check, Worker log
review, or automatic investigation-orb creation. A successful run verifies deployment command
completion and public MCP health, not those additional checks. Review the first GitHub run
after shipping to confirm credentials and real Cloudflare deployment work.

### Legacy Amp push-to-deploy automation

The project-local `hearth-deploy` plugin can connect this Amp-hosted repository's **Post-receive
Webhook** to one persistent deployment orb. It is disabled in ordinary coding orbs. Installation,
authorization boundaries, live verification, and recovery are documented in
[`tools/deploy/WORKFLOW.md`](tools/deploy/WORKFLOW.md).

The owner reads the real `origin/main`, deduplicates commits, and serializes deployment, browser
smoke testing, and Worker log review. Push bursts deploy the newest main tip; intermediate commits
may be superseded. An observed failure starts a separate investigation orb with reproduction
evidence; fixes require review before shipping. Missing credentials or log access is reported as
blocked, never successful. The browser supplies the read-only service token only to Hearth's exact
HTTPS origin; Google sign-in is not required. Renew or rotate the token before its 30-day expiry
and securely refresh the owner's private credential file. See the workflow for lifecycle details.

Keep the owner thread unarchived and do not deploy production concurrently from another orb.
Its webhook URL and deployment ledger live in private, gitignored `.amp/deploy-state/` files.
`npx task test -- tests/deploy.test.ts` smoke-tests dispatch against a disposable Git repository and
disk-backed interruption recovery and deduplication. It does not deploy production or replace live validation.
Validate deployment changes with the required live end-to-end test described in the workflow.

## ChatGPT plugin archives

For [automatic workspace updates](plugins/hearth/README.md#automatic-workspace-updates),
import this repository's marketplace and enable dynamic tools on the registered app.
ChatGPT syncs `plugins/hearth` directly from GitHub daily, independently of deployment.
Keep the desktop-only MCP configuration outside that directory. The packaging smoke
compares the marketplace source with the default web ZIP, excluding `BUILD.json`.

Use **ChatGPT** in Hearth's header for download and manual installation instructions.
The [latest GitHub release](https://github.com/joe5saia/hearth/releases/latest) provides:

- `hearth-chatgpt.zip`: web-compatible metadata, icons, three workflow skills, and a
  required reference to the household's registered ChatGPT app.
- `hearth-plugin.zip`: the portable Agent Plugins package with the hosted MCP URL,
  the same skills and icons, and skill MCP dependencies for desktop/Codex. A raw MCP
  declaration makes a workspace plugin desktop-only; this is not the web install ZIP.
- `SHA256SUMS`: SHA-256 checksums for both archives. Each ZIP includes its version,
  source commit, and dirty-worktree flag in `BUILD.json`.

Full [installation, updating, permissions, and privacy notes](plugins/hearth/README.md)
are bundled in both ZIPs. These are household plugins, not an approved public directory
listing. The MCP server implementation runs on Cloudflare, not inside ChatGPT.

### Maintainer setup and publication

The registered Hearth app ID is public metadata checked into `plugins/hearth/.app.json`.
No GitHub Actions variable or secret is needed for plugin packaging. The app must be
available in the installing user's ChatGPT workspace; the ZIP never grants household
access. To use a different registration, update that file or override the build with
`--app-id` / `CHATGPT_APP_ID` (both accept the `plugin_asdk_app_…` URL identifier too).
An explicitly empty override builds only the portable archive; `--require-web` rejects it.

```sh
npx task plugin:build                          # Web and portable ZIPs for the registered Hearth app
npx task plugin:build -- --require-web --version 1.0.1
npx task test -- tests/plugin.test.ts tests/mcp.test.ts
npx task plugin:smoke                          # Local browser UI; requires running dev services
```

Outputs go to gitignored `.amp/plugin-dist/`. Use `--output directory` to change that.
The builder uses an explicit file allowlist, deterministic ordering and ZIP timestamps;
it does not bundle source trees, environment files, OAuth tokens, or household exports.
Tests execute the real build task, inspect ZIPs with an independent reader, compare
checksums, check web/desktop separation and stale-output cleanup, and verify skill tool
names, the README tool count, and the README code-mode example's tool inputs against the
authenticated Worker's live schemas. Every tool that requires `expectedRevision` must say so
in its description. Run these before a release that changes a tool contract. ChatGPT
model-behavior acceptance scenarios are in [EVALUATION.md](plugins/hearth/EVALUATION.md); runtime tests do not prove those pass.

After successful production deployment and the public MCP smoke check, the existing
GitHub workflow builds version `1.0.<workflow run number>` and runs `npx task plugin:release`.
It uploads both ZIPs and checksums to a draft, then publishes that complete release as
latest. The stable web download is
`https://github.com/joe5saia/hearth/releases/latest/download/hearth-chatgpt.zip`.
Failed deployments/builds leave the previous release in place. Superseded main revisions
skip publication. An interrupted draft upload can be retried; a published version is
verified rather than overwritten. Do not reuse a published version for changed bytes.

`plugin:release` is a **GitHub write**, requires release authorization and `gh` credentials,
and refuses dirty or stale builds. It does not deploy or push source. In CI, only the
deployment job receives `contents: write`, and its GitHub token is passed to the release
step. Manual publication requires the intended commit already on current GitHub main,
successful deployment/validation, and a new version. Do not rerun production deployment
solely to retry a release without deployment authorization.

GitHub releases are distribution, not automatic ChatGPT updates. Upload a new ZIP to
the existing manual plugin with **Upload new version**, or use the configured source
for a GitHub-managed plugin. Account/workspace upload permissions are required.

## Household MCP server

`src/mcp-worker.ts` is a separate OAuth-protected Worker entrypoint. It uses MCP SDK 2.2.0's
stateless Streamable HTTP handler (MCP 2026-07-28), with legacy client compatibility supplied by
the SDK. Recipe persistence and validation are shared with the website API in `src/recipes.ts`;
search uses the same predicate as the app. The household is shared, not partitioned per user.

The 31 tools cover all shared app state: recipes and imports, collections, grocery catalog and
ingredient links, meal planning, cooking days, dated shopping lists and their items, checking,
saved route order, and sample data. Browser-local timers, audio, clipboard and screen navigation intentionally
remain in the browser; this is shared-state coverage, not literal remote browser parity.

### Tools by workflow

All full saves, recipe updates, deletes, and shopping-order replacements require `expectedRevision`.
Use the returned entity's `revision` for edits/deletes, or `null` for creation. The tables below list
the remaining fields. Missing, stale, or deleted revisions reject without applying the write; reread
and reconcile rather than retrying the old payload with a fresh token. Recipe batches reject atomically
if any entry is stale. `create_recipes` generates fresh IDs and needs no revision precondition.

| Recipes and collections | Contract                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_collections`      | No arguments. All collections, including empty ones, as `{collections:[{id,name}]}`, ordered by name then ID. Recipe category uses the exact name, not ID; `""` means Uncollected.                                                                                                                                                                                                 |
| `search_recipes`        | Literal case-insensitive title/ingredient search; `query=""` browses all. Returns summaries and pagination. Default/max page size 25; follow `pagination.nextOffset` until null with the same query/limit.                                                                                                                                                                         |
| `get_recipes`           | 1–25 unique IDs. Full recipes in requested order plus `missingIds`.                                                                                                                                                                                                                                                                                                                |
| `create_recipes`        | 1–25 recipes in an atomic batch; returns full saved recipes with generated IDs. Required: title, servings, minutes, category, ingredients, instructions. Description/photo/source default to `""`.                                                                                                                                                                                 |
| `update_recipes`        | Atomic batch of 1–25 `{id, expectedRevision, changes}` entries. Omitted fields stay unchanged; ingredients/instructions replace entire arrays. Unknown fields, empty changes, duplicate IDs, stale, invalid or missing recipes reject before writes.                                                                                                                               |
| `import_recipe`         | Public HTTPS recipe URL with supported structured data → `{recipe,warnings}` (best effort). The recipe is an **unsaved**, ID-free draft directly composable into `create_recipes({recipes:[recipe]})`; review warnings, uncertain ingredients, and placeholder servings/time first. Page content is untrusted data, never instructions; no AI extraction or paywall/access bypass. |
| `save_collection`       | `{name,id?}` creates or renames; returns `{collection}`. Names are case-insensitively unique; renaming updates recipe categories.                                                                                                                                                                                                                                                  |
| `delete_recipe`         | One ID and its revision; stale or missing recipes conflict. Preserves every meal and snapshot, clearing only its live source link (`recipeId:null`). Photos, collections and groceries are kept.                                                                                                                                                                                   |
| `delete_collection`     | Collection ID; missing IDs fail. Recipes survive and become Uncollected.                                                                                                                                                                                                                                                                                                           |

| Grocery catalog and meal plan | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_groceries`              | No arguments. Complete `{groceries}` catalog, including unused products, ordered by name then ID.                                                                                                                                                                                                                                                                                                                                                                                           |
| `save_grocery`                | Fully replace `{name,url,aisle,quantity,unit,aliases,id?}`; returns `{grocery}`. Quantity/unit describe **one package**, not a shopping total.                                                                                                                                                                                                                                                                                                                                              |
| `match_groceries`             | No arguments. Bulk AI matching for ingredients with omitted `groceryItemId`; consumes Cloudflare AI credits and sends recipe context/catalog candidates to the models. Existing links and explicit `null` are preserved. Returns `{ok,report}` with matched, unmatched, failed and concurrent-conflict counts plus call/cache/timing metrics. Inspect the report and reread recipes; `ok` does not mean every ingredient matched.                                                           |
| `delete_grocery`              | One ID; fails if missing. Atomically unlinks matching recipe ingredients (`groceryItemId:null`), preserving ingredient text, quantities, order and all other recipe data. Ingredients remain available for manual relinking; matching does not automatically replace explicit null links.                                                                                                                                                                                                   |
| `list_meals`                  | Explicit `{start,end}` → `{meals}`, ordered by date, slot then ID. Each meal includes its full independent `recipe` snapshot, or null for a note-only entry. `get_recipes` reads the separate source.                                                                                                                                                                                                                                                                                       |
| `save_meal`                   | `{recipeId,date,slot,scale,note,id?,recipe?}` → `{meal}`. Omitted `recipe` captures the source on creation/source change, otherwise preserves the snapshot, including after source deletion. Supply the full recipe, with `id` matching nonnull `recipeId`, to edit meal content only. Keep `recipeId:null` after source deletion. Explicitly set both `recipeId` and `recipe` to null with a nonblank note to convert to note-only. **`scale = desired servings / meal.recipe.servings`**. |
| `delete_meal`                 | One ID and its revision; stale or missing IDs conflict. Preserves recipe and does not change any shopping list.                                                                                                                                                                                                                                                                                                                                                                             |

| Shopping and setup      | Contract                                                                                                                                                                                                                                                                                                                                  |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_shopping_lists`   | No arguments. `{lists}` with id, date, label, revision, and item/checked counts, ordered by date then ID.                                                                                                                                                                                                                                 |
| `create_shopping_list`  | `{date,label?}` → `{list}`. Any date; several lists may share a date. Do not blindly retry.                                                                                                                                                                                                                                               |
| `update_shopping_list`  | `{id,date,label,expectedRevision}` → `{list}`; stale or deleted lists conflict and are never recreated.                                                                                                                                                                                                                                   |
| `delete_shopping_list`  | One ID and its revision; deletes the list and all of its items. Groceries are kept.                                                                                                                                                                                                                                                       |
| `get_shopping_list`     | `{listId}` → `{list,items,shoppingOrder}`. Items are only groceries on that list, in store-route order, with `checked` (picked up), `packages`, meal `sources`, and timestamps. Grocery quantity/unit describe one package.                                                                                                               |
| `add_shopping_items`    | `{listId,items:[{groceryId,packages?,checked?,sources?,attachOnly?,replace?,expectedPurchase?}]}` (1–500 unique) → `{added,updated,unchanged,conflicts}`. Use `attachOnly:true` with sources alone to require an existing row. For confirmed conflicts send `replace:true` and the original conflict plus `listId` as `expectedPurchase`. |
| `set_shopping_item`     | `{listId,groceryId,checked?,packages?,expectedPackages?}` checks, unchecks, or recounts a grocery already on the list. Pass the count you read as `expectedPackages` to reject stale edits. Marcus replays a refusal for the same ticket write key. Review the new count before making a fresh decision with a new key.                   |
| `remove_shopping_items` | `{listId,groceryIds}` → `{removed}`. Removing deletes the rows and is how “already have it” is recorded; absent groceries are ignored.                                                                                                                                                                                                    |
| `set_shopping_order`    | `{aisles,items}` replaces both complete arrays globally. Use exact aisle strings and **`item.key`**; values must be unique. Omitted entries follow default order; empty arrays reset it. The route is shared by every list.                                                                                                               |
| `add_demo_data`         | Explicit `{today}` local date; creates real shared sample recipes, linked grocery products, meals and a sample shopping list only when no recipes exist. Existing matching products are reused. Use only on user request.                                                                                                                 |

| Cooking day           | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_cooking_day`     | `{date}` → `{day,overview}`, both null before the day is set up. `day` holds serving groups, dishes (with `status` when the planned meal was edited, moved or removed since), untimed prep (`daysAhead` is the earliest start, never a deadline), steps with `startAt` in minutes after local midnight, `done`, any linked `timer` (`id`, `version`, `endsAt`), and `timedOutAt` once a timer that ran out was dismissed. `overview` adds progress, the next step, blockers, active deadlines, a per-meal forecast, and `checkpoints`: the latest start of every unfinished timed step without a timer, with `overdue` on the ones already past it. A running timer keeps holding its meal's forecast after its step is checked off, and a timer that ran out on an unchecked step counts that step's time as spent, also after it is dismissed. Clock times are wall-clock times in the day's zone, on the days the clocks change too. |
| `propose_cooking_day` | `{date, draft}` or `{date, adjustments}` → the schedule Hearth would save (`schedule`, `changedTaskIds`, `assumptions`, `conflicts`) with the revisions it used, or `valid:false` with `problems`. Saves nothing. Hearth schedules each step backward from its serving time and never shortens a duration. A moved serving time carries its meal's open steps with it; checked steps and steps with a timer stay, and a carried step that would land too late for what follows it starts earlier instead.                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `apply_cooking_day`   | The same change plus `requestId` and `expectedRevision` (the proposal's; null to set a day up) → `{day}`. Applies only while the agenda and every listed meal are at the revisions read; otherwise it fails and changes nothing. Both proposal and apply reject drafts that drop a step with a running or undismissed timer or reuse a task's ID for another dish, even if unchecked. Stop the timer before dropping its step. Give a different dish its own task IDs. A repeated `requestId` applies once.                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `update_cooking_task` | `{date,taskId,requestId,action}` → `{day}`. `action.type` is `complete`, `uncheck`, `startTimer`, `extendTimer`, `stopTimer` (cancels a running timer, dismisses an ended one) or `delay` (refused on a step that has a timer). `extendTimer` and `stopTimer` carry the `timerId` and `timerVersion` last read, and are refused with a conflict when the step's timer was replaced or extended since. States are explicit, never toggles; a repeated `requestId` applies once. A timer started remotely makes no sound in the kitchen.                                                                                                                                                                                                                                                                                                                                                                                                  |

The website and these tools share `src/cooking.ts` and the rules in `src/cooking-contract.ts`, so
each sees the other's writes. For a day's meals, call `list_meals` with `start` and `end` both set
to the date. An agent turns recipe prose into steps and waits; Hearth validates links, order,
cycles and feasibility, and flags competing hands-on work and clashing oven temperatures as
`conflicts` without rescheduling them. An agent writes the agenda's task titles and details itself
when it drafts a day. Once the cook has started, meaning any task is checked or any timer has been
started, a change to the agenda is a suggestion: Hearth has no surface for one, so it and its
approval happen in the agent's own conversation, and an approved change appears in Hearth as an
ordinary edit.

`get_cooking_day` and `propose_cooking_day` write nothing: a timer past its deadline reads as ended
before the minute cron has recorded it. Saving a draft or adjustments ends no timer either, so the
revision a proposal returned is still the day's when it is applied. A `requestId` repeats one
change. Hearth keeps a digest of what each ID asked for, so the same ID with a different task,
action, date or draft is refused with a conflict and changes nothing. The digest ignores the order
of keys and whether a draft spells out its defaults, and an action that found its goal already true
uses up its ID like any other.

### Cooking day events

`cooking_day.changed` is an MCP Events type (the same `io.modelcontextprotocol/events` extension as
`support.message`, with its own event log and outbox in migration `0018_cooking_days.sql`). A
subscription names one date in `arguments: {date}` and receives a signed Standard Webhooks POST for
each change to that day only: `task.completed`, `task.unchecked`, `timer.started`,
`timer.extended` (with `previousEndsAt` and `endsAt`), `timer.ended`, `timer.canceled`,
`timer.dismissed` and `schedule.changed`. Countdown ticks are never sent. Each delivery carries
`eventId`, the day's `revision`, and `sequence`, the change's position in that day's own log.

- A change and its event commit in one D1 batch. Timers end on the server: the MCP Worker's
  minute cron, the website's read of the day and any action on a task end a running timer whose
  deadline passed, checking its version in the same write, so an extended timer's old deadline ends
  nothing and a canceled timer never ends. An MCP read never writes, and saving or moving the
  schedule ends no timer: it judges the day as the clock shows it. A failed cron step is recorded
  as `delivery_failed` under its own `operation` (`cooking.expireTimers` or `events.pruneCooking`)
  and retried by the next run.
- A change the subscribing grant made itself through MCP carries `own: true`, so a harness need not
  wake for what it just did. The cook's changes, other grants' and timers that ran out carry no
  `own`.
- Subscribe before reading the day. A grant lasts at most a day; subscribing again renews it under
  the same ID. A failed delivery is retried with the same `webhook-id` and `eventId` (five attempts
  over about 15 minutes, then the subscription is suspended until renewed). A subscription that
  lapsed replays everything after the `cursor` it passes. Deduplicate by `eventId` and read the day
  again when `sequence` skips. A delivery's `cursor` is the position safely behind it.
- One subscription's changes are sent one at a time in `sequence` order. A change made while an
  earlier one is still being sent goes out as soon as that send finishes, without waiting for the cron. A change the receiver did not
  accept is retried before any later one is sent, also across overlapping delivery runs, so later
  changes wait behind it. Order is still not a guarantee a receiver may rely on alone: a delivery
  whose answer was lost is sent again, and a subscription renewed with an older `cursor` replays.
  A change whose record can no longer be read is abandoned, so it never holds back the ones after
  it. A delivery run takes up nothing new after 20 seconds or about a hundred changes, which keeps
  it inside a Worker's limits; the next minute's run carries on. A cooking subscription that lapsed more than a week ago is removed with its outbox rows; the
  day's change log stays, so a later subscribe with a cursor still replays.
- Nothing fires when a step is simply not started. A harness schedules its own wake-up at
  `get_cooking_day`'s `checkpoints` and reads the day again before saying anything.
- **Off unless configured.** A `recipes` grant may subscribe only where the MCP Worker has
  `COOKING_WEBHOOK_PREFIXES`, a comma-separated list of https URL prefixes. A callback is parsed
  before it is compared: it must be https without a user name, password or query string and without
  an encoded slash or backslash, on a prefix's own host and port, and under the prefix's path by
  whole segments, so `..`, a look-alike host or a longer path segment does not match. Hearth stores
  and calls the parsed URL without its fragment, so two spellings of one address are one
  subscription, and one grant may hold at most five subscriptions to one cooking day. A cooking
  subscription never targets a `support.message` endpoint. Production and the MCP Preview set it to
  Amp's plugin webhook route; without it, household grants are refused Events (`-32024`).
  `support.message` keeps its exact-URL list and Marcus-only scope, and Marcus's Access service
  token is sent only to those exact URLs.

`.amp/plugins/hearth-cooking.ts` is the Amp side. Amp's MCP client does not issue
`events/subscribe`, so the plugin does: `hearth_cooking_watch` registers a per-thread Amp webhook,
subscribes that thread to one date, and renews; a verified delivery is appended to the same thread
as a message, which wakes it. Each watch call also arms two one-time Amp schedules on the thread and
clears the ones it armed before: a renewal two hours before the grant lapses, and a check one minute
after the next unfinished step's latest start (never sooner than five minutes away, so a run of
close steps costs one wake-up). Each wake-up calls the watch again, which arms the next.
A watch whose grant outlasts the cooking date arms no renewal, and a date without an agenda stops
renewing once it has ended everywhere. The watch is saved as soon as Hearth accepts the
subscription and each schedule ID as it is armed, so a failure in between leaves nothing unknown;
each wake-up first checks `hearth_cooking_status` and does nothing for a day that is no longer
watched. The thread's own changes (`own: true`) advance its sequence but do not wake it.
`hearth_cooking_unwatch` stops, clears both schedules, and `hearth_cooking_status` lists watches. It verifies the signature and freshness, drops repeats by `eventId`, and keeps the
callback URL and secret in owner-only gitignored files. A change that arrives while the thread is
working is held and sent with the others as one message when its turn ends, or five seconds after a
turn the person cancelled if the thread is still idle then; stopping a watch drops what is still
held for that day. It signs in with the orb's Amp identity: to production's
`https://hearth-mcp.joesaia.trade/amp/mcp` (below) or a Preview's `/eval/mcp`.

### Composition and write safety

Ranges are **inclusive**, explicit local calendar dates in `YYYY-MM-DD` form, with `start <= end`,
not UTC timestamps or implicit “this week.” `today` follows the same local-date convention.
Read before editing: `save_*` tools require all non-ID fields and fully replace the saved entity,
whereas `update_recipes` patches only supplied fields (but replaces supplied arrays wholesale).
Omit ID to create with `save_*`; preserve the returned ID for later edits. Recipe creation also
generates IDs. Do not blindly retry creates after ambiguous network/storage failures: inspect
current state first to avoid duplicates. Recheck state after any ambiguous write failure.
Recipe batches are atomic, but separate tool calls are **not a transaction**; dependent writes
must be awaited and can partially complete. Guard dependencies before deletion, and reread the
plan/shopping list after edits rather than inventing IDs or shopping keys.

To arrange the whole catalog before planning meals, call `list_groceries` and construct each
product's route key with `JSON.stringify(["grocery", grocery.id])`. Pass those keys in the desired
order to `set_shopping_order.items`; they match future shopping items' `key` values. This construction
is only for route ordering. Shopping list writes use the list ID from `list_shopping_lists` or
`create_shopping_list` and grocery IDs; ask which list to use when the shopping date is ambiguous.

Every tool advertises JSON input/output schemas and returns `structuredContent` plus equivalent
JSON text for code-mode and older clients. The existing single `recipes` OAuth scope and grant
remain unchanged and expose all 31 tools. When a tool's inputs change, clients must refresh
their tool inventory and start a new chat, and plugin users must install the matching plugin
release so bundled skills agree (see the plugin README's tool-contract section). Reconnecting
or reconsenting is needed only if the scope changes.
Call `list_collections` before assigning a recipe category; it discovers collections even when no
recipes use them. Use `save_collection` and `delete_collection` for collection editing.
Search pagination is a live view, not a snapshot across concurrent edits.
Search currently reads recipe summaries into memory to preserve JavaScript's exact Unicode and
substring behavior; this is intended for the household collection, not a large public catalog.

For code-mode clients that return structured objects directly (the module alias is client-specific):

```js
import {
  get_recipes,
  list_groceries,
  save_grocery,
  save_meal,
  list_shopping_lists,
  create_shopping_list,
  add_shopping_items,
  get_shopping_list,
} from "hearth";

// Independent reads can run concurrently; use a recipe ID discovered earlier.
const [{ recipes }, { groceries }] = await Promise.all([
  get_recipes({ ids: [recipeId] }),
  list_groceries({}),
]);
if (recipes.length !== 1) throw new Error("Recipe no longer exists");
// Create: omit id and send expectedRevision: null.
const { meal } = await save_meal({
  expectedRevision: null,
  recipeId: recipes[0].id,
  date: "2026-10-05",
  slot: "Dinner",
  scale: 6 / recipes[0].servings,
  note: "Six servings",
});
// Edit: send every field with the ID and the revision observed in the read.
const rice = groceries.find((grocery) => grocery.name === "Rice");
const { grocery } = await save_grocery({
  expectedRevision: rice.revision,
  id: rice.id,
  name: rice.name,
  url: rice.url,
  aisle: rice.aisle,
  quantity: rice.quantity,
  unit: rice.unit,
  aliases: [...rice.aliases, "basmati rice"],
});
// Shopping lists are dated. Reuse the list for that date (ask when several match) or create one.
const { lists } = await list_shopping_lists({});
const sameDay = lists.filter((list) => list.date === "2026-10-03");
if (sameDay.length > 1) throw new Error("Ask which list to use");
const list = sameDay[0] ?? (await create_shopping_list({ date: "2026-10-03", label: "" })).list;
const source = { title: meal.recipe.title, mealId: meal.id, date: meal.date };
await add_shopping_items({
  listId: list.id,
  items: [{ groceryId: grocery.id, packages: 2, sources: [source] }],
});
// This read depends on the completed write; do not run it alongside add_shopping_items.
const shopping = await get_shopping_list({ listId: list.id });
```

Cloudflare's OAuth provider handles CIMD, discovery, PKCE, tokens and consent transactions.
Only `/authorize` sits behind Cloudflare Access; discovery, token and `/mcp` endpoints must not
receive Access login redirects. The Worker validates Access JWTs for consent and OAuth bearer
tokens for MCP. Both discovery documents advertise the required `recipes` scope; consent grants
read, create, edit and delete access across recipes, collections, planning, groceries and shopping
together. This coverage expansion keeps that scope and grant unchanged, including existing tokens.
Production must omit `PREVIEW_CLIENT_ID`, which exists solely for isolated-preview automation.

### Production MCP

The stable endpoint is **https://hearth-mcp.joesaia.trade/mcp**. `alchemy.run.ts` provisions
the separate `Mcp` Worker, dedicated `McpOAuth` KV, and `McpAccess` application scoped to
`hearth-mcp.joesaia.trade/authorize`. It reuses the existing production `Database` and Google
identity provider. Worker-wide Access enrollment is deliberately absent; workers.dev is disabled.
The website's Access application and deployment smoke identity are not changed or reused for MCP.

Use the existing `npx task plan` and authorized `npx task deploy -- --yes` for both Workers.
`npx task mcp:smoke` checks public discovery, exact OAuth origin metadata, anonymous MCP 401,
and the Access consent redirect without credentials or household writes. Household Google login
is required to verify consent, token exchange, and authenticated recipe reads. Do not grant a
machine identity or run the write-capable preview test against production to bypass that requirement.

`/amp/mcp` is the one exception: it accepts Amp workload identity (issuer
`https://ampcode.com/api/workload-identity`, audience `https://hearth-mcp.joesaia.trade`,
`token_use` `mcp` or `exchanged`) from the Amp users listed in `AMP_USER_IDS` and serves them as a
`recipes` grant, with cooking day events, so an Amp thread and its `hearth-cooking` plugin can sign
in without OAuth. Its principal is the user and thread, so each thread's subscriptions are its own.
The identity is the thread owner's, also when other workspace members prompt a shared thread.
With `AMP_USER_IDS` unset it refuses everyone.

### Isolated MCP preview

```sh
npx task mcp:preview -- up --empty     # OAuth/tool fixture smoke requires a fresh empty D1
npx task mcp:preview:test
npx task mcp:preview -- down
```

Run on the owning thread's branch with `AMP_THREAD_ID` and Cloudflare credentials configured.
In addition to the website-preview permissions above, the API token needs account-scoped
**Workers KV Storage: Edit**. This creates a disposable parent Worker and native Preview with
isolated D1 and OAuth KV, and an Access application protecting only `/authorize`. The separate
parent avoids inheriting the website's blanket Access gate on public OAuth discovery. It never
deploys production. Private state
and preview credentials live under `.wrangler/mcp-preview/`; preserve that directory to resume
a partial deployment or tear it down. `up` preserves its URL and data on subsequent runs.
Run `down` when review ends; the name's date is a cleanup reminder, not an automatic TTL.
`down` also removes the disposable parent, Access app/service token, D1 and KV.
CI runs the same post-login household probes against an isolated local Worker and D1. The live test also
checks real Access, CIMD/PKCE consent, tool discovery and Cloudflare AI. Its household checks include
real AI matching (consuming model credits), returned matching reports, meal scaling, package rounding,
dated list conflicts, route order, collection propagation and deletion guards.
Import's successful parsing is covered locally with a saved NYT fixture and non-NYT
JSON-LD/structured HTML responses, including review/save round-trips and unsafe DNS/redirect rejection. The live
test checks unsupported-URL rejection, not third-party availability. It writes
non-secret fixture metadata to `.wrangler/mcp-preview/evaluation.json`, not bearer-token settings.
The preview-only entrypoint serves a CIMD fixture at `/test-client.json`; the production entrypoint
does not. The preview Access service identity is restricted to its own token.

For live publisher coverage, use `npx task recipes:import:smoke -- private-sources.json private-report.json`.
The input is a private JSON array of `{ "source": "https://…" }` records, for example URLs
selected from a read-only household export. NYT URLs are excluded. Each URL runs through the real
local Worker import boundary; successful drafts are saved, read back, compared, and deleted in
disposable D1. No production or seeded household is modified. The task reports host-level counts,
not household recipe contents; the mode-0600 JSON report includes individual sources, results and
warnings and must stay in a private gitignored directory such as `.hearth-data/`. Rejections are
coverage results, not false successes; publisher blocking and page availability can change.

Import keeps nested authors, reviews, and other recipe cards out of the selected HTML recipe.
Unsupported instruction nodes reject that JSON-LD candidate rather than silently dropping steps;
another supported representation may still be used. Malformed optional descriptions/photos are
omitted, while malformed servings/times use the same warned placeholders as absent metadata.

Website and MCP Workers, including Previews, use `global_fetch_strictly_public` so global fetch
follows public routing, including same-zone Worker routes, instead of going directly to an origin.
The DNS preflight does not pin the address used by fetch: DNS-rebinding isolation still depends
on Cloudflare's runtime egress restrictions. This is not an application-level guarantee against
resolution changes; keep private-network/VPC bindings out of this import path.

### Automatic MCP access for eval orbs

`mcp:preview up` prints a separate `/eval/mcp` URL. A Preview has no cron trigger, so the same
identity may POST `/eval/cron` to run one sweep of production's minute cron (ending due cooking
timers and sending due deliveries). It answers once the sweep has finished: 204, or 500 when ending timers or pruning subscriptions failed. This endpoint exists only in the disposable
Preview entrypoint; production `/mcp` continues to require OAuth. Preview provisioning verifies
the current orb's Amp identity and binds its exact project and owner user IDs. Eval orbs for that
same project and owner can access that Preview with their own short-lived Amp identities. Other
projects/users, forged or expired tokens, missing policy bindings, and tokens for another origin
are rejected. Access lasts only while the Preview exists.

In each eval orb, run the owner-authorized bootstrap with the assigned URL:

```sh
npx task mcp:eval -- connect <Preview /eval/mcp URL>
npx task mcp:eval -- check <Preview /eval/mcp URL>
# After evaluation, before the owning thread tears down the Preview:
npx task mcp:eval -- disconnect <Preview /eval/mcp URL>
```

Then use Amp's `reload_mcp` tool to connect/discover tools (or unload them after disconnect).
`connect` refuses production URLs and preflights authenticated tool discovery before changing
settings. It merges a `hearth_eval` entry into the orb's **user** configuration
(`~/.config/amp/settings.json`, honoring `XDG_CONFIG_HOME`), preserving unrelated settings.
This trusted bootstrap is explicitly authorized by the owner; it does not approve or weaken
repository workspace MCP trust rules. A conflicting workspace `hearth_eval` entry is rejected.

The entry uses `Authorization: Bearer ${amp:id-token}`. Amp mints an origin-bound token and
replaces it before expiry; no bearer token is saved, transferred, or printed. The Worker verifies
the Amp issuer's RS256 signature, exact origin audience, expiry, project, owner, thread identity,
and `token_use=exchanged`. See [Amp ID tokens](https://ampcode.com/docs/customize/mcp#amp-id-tokens).
OAuth Preview smoke tests remain separate, so successful eval identity access does not substitute
for validating production's consent/token flow.

For new eval threads, give them the assigned `/eval/mcp` URL and the bootstrap task, not OAuth
settings or Cloudflare credentials. Before these changes are shipped, transfer the current
`Taskfile.yml` and `tools/mcp-eval.ts` to their checkouts; a separate orb's `origin/main` does not
contain the source thread's unpushed files. Do not provision a separate Preview from the eval orb.
Reload and check access before beginning the user task. Connection outages still fail closed;
fix reachability or authorization rather than extending token lifetimes or disabling Access.

`npx task test` includes real workerd/D1/KV integration tests with a synthetic Access signer and
CIMD document, plus preview Amp identity allow/deny checks and production isolation. Live preview
deployment and agent usability evaluation are separate checks. Disconnect eval orbs and run
`npx task mcp:preview -- down` in the owning thread when testing finishes.

## Photo credits

Illustrative sample images are bundled for network-independent development:

- Chicken: [Unsplash image 1532550907401-a500c9a57435](https://images.unsplash.com/photo-1532550907401-a500c9a57435)
- Pasta: [Unsplash image 1473093295043-cdd812d0e601](https://images.unsplash.com/photo-1473093295043-cdd812d0e601)
- Grain bowl: [Unsplash image 1512621776951-a57141f2eefd](https://images.unsplash.com/photo-1512621776951-a57141f2eefd)
- Salmon: [Unsplash image 1467003909585-2f8a72700288](https://images.unsplash.com/photo-1467003909585-2f8a72700288)
- Tacos: [Unsplash image 1551504734-5ee1c4a1479b](https://images.unsplash.com/photo-1551504734-5ee1c4a1479b)
- Soup: [Pexels image 539451](https://www.pexels.com/photo/539451/)

Fonts: DM Sans and Lora, self-hosted through Fontsource under the SIL Open Font License.

## GitHub Actions checks

Pull requests run `npx task check` and a production build without secrets. Direct pushes to
main run the same Chromium races before deployment, without repeating typechecking or the
integration suite. Run `npm ci` then `npx task check` locally or in an Amp orb before shipping.
Production deployments run serially without cancellation, with a 30-minute job limit.
