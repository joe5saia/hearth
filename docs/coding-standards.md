# Coding standards

Adapted from [cf-workflow-pool coding standards](https://github.com/dmmulroy/cf-workflow-pool/blob/main/docs/coding-standards.md)
for Hearth's TypeScript, React, Effect, D1, and Cloudflare Workers architecture.
The source project's monorepo, Effect HTTP API/OpenAPI generation, Option-only
representation, and Durable Object service conventions do not apply to this app.

## Ownership and composition

- `src/main.tsx` composes the React website. Components own browser interaction;
  `src/domain.ts` owns household schemas and pure domain rules.
- The website has two UI families. `src/device.ts` picks desktop for a hover-capable fine
  pointer and touch for everything else, including iPad at any orientation; window width
  does not decide it, and it is fixed for the page load. `useHearth` in `src/App.tsx` owns
  household state, routing, writes, and every action, and both families render from it.
  Presentation belongs to the family: `src/desktop/` (`DesktopApp`, `DesktopShell`, the
  pages, `HeaderActions`, `Dialogs`, and `desktop.css`) for desktop, and `src/touch/` for
  iPad and iPhone. Change a desktop workflow's layout there, with styles scoped to
  `:root[data-device="desktop"]`, so iPad and iPhone stay unchanged. Shared widgets and
  forms in `src/` (such as `MealCard`, `RecipeForm`, `ShoppingItems`) are building blocks
  either family may use or replace with its own. Add behavior to `useHearth`, not to a view,
  so both families keep it.
- `src/server.ts` and `src/mcp-worker.ts` are separate transport/authentication
  composition roots. Share household operations through `recipes.ts`, `groceries.ts`,
  `household.ts`, and matching modules; do not route one Worker through the other's
  entrypoint or duplicate its persistence/validation logic.
- Keep request, storage, vendor, and browser adapters beside their owning boundary.
  Inner operations receive meaningful parsed values. Do not create packages, Layers,
  service wrappers, or dependency bundles for hypothetical reuse.
- Alchemy owns production infrastructure. Native Preview tools own disposable
  Preview lifecycle. `cloudflare.config.ts` shares build configuration, not production
  deployment ownership. Use the tasks in `Taskfile.yml` for repeatable workflows.

## Infrastructure and invocation lifetimes

Local application data stays in local D1/KV; integration tests use disposable
Miniflare resources; Previews use isolated D1/KV and Access resources. Never reuse
production data or credentials to work around a missing local capability. Document
intentional shared account infrastructure and read-only production checks separately.
Provision dependencies before consumers, destroy consumers before dependencies,
preserve environment identity, and make ephemeral resources destroyable. Follow
`AGENTS.md` and the README for authorization and Preview cleanup.

Do not retain request-scoped Cloudflare I/O objects across invocations. Pass current
bindings and execution context at the composition root. Bounded pure caches and
documented isolate-local deduplication are not substitutes for cross-isolate locks.

## Provenance, parsing, and types

Treat types as evidence; never erase evidence and assert it back.

- Decode genuinely unknown HTTP/JSON, SQL rows, native storage, configuration, files,
  and vendor output at their owning boundary with Effect Schema or a deliberate domain
  parser. Zod is for `tools/` and `tests/` only; do not add it to `src/`. SQL generics
  alone do not validate stored data.
- Parse the expected contract, not merely a generic record shape. For open-ended
  external formats such as JSON-LD, keep structural inspection inside that adapter.
- Preserve known domain/library types through functions. Do not widen them to
  `unknown`, `object`, or `Record<string, unknown>` for implementation convenience.
- Use a typed decoder when the value matches the schema's actual encoded type.
  Revalidate newly patched/computed constraints with the owning schema/refinement;
  do not round-trip established values through JSON just to refine them.
- Reuse owner-provided types and generics; avoid local approximations of available
  platform/library contracts. Instantiate reusable decoders beside their owner when
  reuse is useful; do not add one-use parser wrappers.
- No chained assertions (`as unknown as`, `as any as`), explicit `any`, or non-null
  assertions. Branch on optional values instead. Literal `as const` preserves inference
  and is not a fabricated runtime proof.
- An unavoidable platform/library assertion must be narrow, immediately adjacent to
  runtime evidence, and documented with `SAFETY`, the upstream typing limitation,
  and the smoke/E2E check that verifies the invariant. Never widen a value first.

Hearth uses native optional properties, `undefined`, `null`, and Effect `Option` as
defined by its owning schema/API. Preserve their distinct meanings: omitted ingredient
links request matching, explicit `null` disables it; omitted recipe patch fields stay
unchanged; nullable optimistic-save guards are not interchangeable with omission.
Do not migrate representation or wire contracts merely to match the source project.

## Effect style and failure translation

Import stable Effect modules as named namespaces from `effect`; unstable modules
use their narrow public entrypoint. Use `Effect.gen` or generator-based `Effect.fn`
for dependent workflows, branches, loops, and named intermediate values. Use pipes
for one pure transform and cross-cutting error handling, tracing, timeout, retries,
and provision. Keep business decisions visible in ordinary control flow.

Translate tagged expected errors explicitly with `catchTag`/`catchTags`; preserve
already-correct errors. `mapError` is appropriate when the entire error channel has
one intentional meaning. Do not hide newly introduced error tags in catch-all
translation. If adding a contextual service/Layer, retain its dependency requirements
until the composition root provides them; do not introduce manual dependency bundles.

Read [error design](errors.md) before changing errors, rendered failure messages,
HTTP statuses, retry guidance, or failure telemetry.

Server code follows the project Effect skill (`.agents/skills/effect`): `Schema.TaggedError` errors,
`Effect.fn("domain.operation")` operations, stored rows decoded with `decodeStored` in `storage.ts`,
outgoing HTTP through `HttpClient` wrapped in `privateHttp` from `observability.ts` (no client spans,
trace headers, or automatic redirects), and `effect/Cache` for run-local deduplication. Mark a known gap
you cannot fix in the current change as `// TODO(effect/<rule>): <gap>. <fix>.`, placed above the
declaration's JSDoc, and list them with `rg 'TODO\(effect/'`. Remove a marker when its gap is fixed.
Rules:

- `tagged-error`: a `Data.TaggedError` or thrown `Error` subclass that should be `Schema.TaggedError`.
- `effect-fn`: an Effect operation without an `Effect.fn("domain.operation")` name and span.
- `decode-effect`: a throwing `Schema.decodeUnknownSync` inside Effect code instead of
  `Schema.decodeUnknownEffect`.
- `http-client`: outgoing HTTP through raw `fetch` instead of a named Effect using `HttpClient`.
- `cache`: hand-rolled memoization or in-flight dedupe where `effect/Cache` fits.
- `test-sync`: a fixed sleep or poll in a test where deterministic synchronization is available.
- `schema`: a Zod schema in `src/` that should be an Effect Schema.

This project's conventions above take precedence over the skill, so these are not gaps: no
`Context.Service`/Layer wrappers for household modules, Worker `env` bindings instead of `Config`, Zod
in `tools/` and `tests/`, and Promise-based browser code.

## Public contracts and documentation

The existing domain schemas and MCP input/output schemas own their contracts. Update
schemas and consumers together, use truthful examples and authentication metadata,
and verify discovery and actual boundary responses. Do not hand-edit generated
artifacts or invent routes, hostnames, IDs, or request ordering.

Every first-party exported TypeScript/JavaScript declaration, including public class
members, needs directly attached JSDoc stating its sharpest caller-visible constraint,
side effect, or ownership fact. Document an original declaration once; re-exports rely
on it. Avoid comments that merely repeat a name/type. Internal code needs comments
when maintenance depends on an unobvious invariant, tradeoff, lifetime, or safety proof.
Use durable domain vocabulary, not ticket names or migration planning language.
For framework default configuration objects, document the exported composition/config
and public callbacks where they define a runtime contract.

The move of the website from React to Effect UI is the one exception to the rule against
migration planning language. A `// MIGRATION(effect-ui/<topic>): <what must hold>. <strategy>.`
comment, placed above the declaration's JSDoc, records the behavior the Effect UI version must
keep and the agreed way to keep it. List them with `rg 'MIGRATION\(effect-ui/'`, and remove a
marker in the change that migrates its code. Topics: `routing` (links become `#/plan?…` under
Effect UI's hash router; old links still open), `state` (`useHearth` becomes a root provider),
`shopping-queue` (ordered writes and stale-read guards), `dom-timing` (measuring and scrolling
move to mounts), `drag` (hand-written gestures stay), `dialog` (plain modal `<dialog>`, no
portal), `user-gesture` (sound, sharing, storage), `controlled-dom` (menus, selection, form
fields), `markup` (identical tags and classes, same lucide icons), and `cutover` (built beside
React behind `?ui=effect`, then React is removed).

## Shared mutable state

Full-record saves and deletes must compare the caller's original revision atomically with
the write. A null expectation means create-only; an update must never recreate a deleted
record. Keep the revision with the editor's draft, not the latest background read. Both
website and MCP transports use the owning storage operation's guard. Every persisted
content change, including triggers and background matching, must rotate the revision.

Prefer field-scoped commands for immediate actions such as checks and notes.
Do not spread a stale record into a quick-action write. Preserve unrelated fields and
check existence inside the write; compare the original field when replacing drafted text.
Conflicts preserve drafts and require explicit reconciliation, not an automatic retry
using a freshly fetched revision. Refreshing on resume improves freshness but is not a
substitute for write guards. Ignore read responses superseded by newer reads or writes.

Schema migrations must preserve invariants while the previous Workers still serve
requests. Test the old SQL writer against the new schema when introducing a new
required relationship or derived value; a one-time backfill alone is insufficient.

## Interface conventions

Floating menus, dropdowns, pickers, and suggestion lists close when the user presses or
taps anywhere outside them, presses Escape, or moves focus elsewhere — outside presses
behave like Escape. A `<details>` menu opts in with `data-dismiss`; `src/dismiss.ts` owns
the behavior app-wide, so do not add per-component outside-click or Escape handlers to
those menus. Escape returns focus to the menu's summary; an outside press leaves focus
where the user put it. State-driven popups that are not `<details>`, such as ingredient
grocery matches, follow the same rule with a document `pointerdown` listener active only
while open. Inline disclosures that push content down (recipe details, Groceries
sections, timer creation) and side panels used alongside other work (kitchen timers) are
not menus and stay open until the user collapses them.

Pressing or tapping into a prefilled text, search, number, URL, email, or phone input
selects its whole value so typing replaces it; leaving without typing keeps it, and a
second press or an arrow key places the caret to extend it. `src/select-on-focus.ts` owns
this app-wide, so do not add per-field `select()` handlers for it. Text areas keep native
caret placement so a keystroke cannot replace a note or instruction; a wrapping name field
such as a recipe or ingredient name opts in with `data-select-on-focus`.

## Validation and scope

Preserve behavior while correcting standards violations: do not change routes,
status codes, null/omission semantics, ordering, authentication, persistence, or UI
interaction as an incidental cleanup. Keep changes in their owner; avoid speculative
abstractions and unrelated refactors.

Hearth uses integration smoke and E2E tests, not unit tests or mocked modules. The one
exception is high-leverage Effect UI component tests (`Story`, `Scene`, `Play`), on the terms
in `AGENTS.md` under "Effect UI component tests". Check
application-owned transformations, compatibility, persistence, and public failures
through real boundaries rather than restating schema declarations. Run `npx task test`
and relevant browser/Preview smokes; types, lint, formatting, and builds supplement
runtime verification. Inspect rendered states for visual changes. Vendored third-party
code, generated assets, dependency snapshots, and upstream fixtures are not maintained
as Hearth source: preserve their provenance instead of rewriting them to these rules.
