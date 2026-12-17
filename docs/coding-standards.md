# Coding standards

Adapted from [cf-workflow-pool coding standards](https://github.com/dmmulroy/cf-workflow-pool/blob/main/docs/coding-standards.md)
for Hearth's TypeScript, Effect UI, D1, and Cloudflare Workers architecture.
The source project's monorepo, OpenAPI generation, Option-only representation, and
Durable Object service conventions do not apply to this app.

## Ownership and composition

- `src/main.ts` mounts the Effect UI website. Components own browser interaction;
  `src/domain.ts` owns household schemas and pure domain rules.
- The website has two UI families. `src/device.ts` picks desktop for a hover-capable fine
  pointer and touch for everything else, including iPad at any orientation; window width
  does not decide it, and it is fixed for the page load. The `Hearth` provider in
  `src/ui/Hearth.ts` owns shared household state, routing and writes. Both families
  render from it. Keep drafts in the component that edits them. Put family-specific
  presentation beside the relevant view in `src/ui/`, and scope desktop styles to
  `:root[data-device="desktop"]` in `src/desktop/desktop.css`.
- Keep views pure. Use Commands for requests and browser actions, Subscriptions for
  ongoing events and Mounts for DOM work tied to an element's lifetime. Provide the
  services a component needs at its composition root. The hash router owns browser
  history; only saved state belongs in `src/navigation.ts`.
- `src/household-api.ts` declares the household API once with `HttpApi`: paths, methods,
  request and response schemas, the writes that carry `expectedRevision`, headers, and each
  public failure with its status and `{ error }` body. The Worker serves it with
  `HttpApiBuilder` in `src/household-http.ts`, and the browser calls it through the
  `HouseholdClient` service in `src/api.ts`. Change a route or a body there, never as a path string
  or a hand-written type in one consumer. Input schemas that both the website and MCP
  accept live in `src/domain.ts`, and `toPublicFailure` gives both transports one wording.
- The browser holds household data in the `HouseholdQuery` cache (`src/ui/Household.ts`).
  Writes go through the queued `Write` Command with optimistic patches and wait for their
  refetch; do not keep a second copy of the household in a Model or guard reads by hand.
  The same holds for any other fetched data: the Marcus conversations are polled queries
  (`src/ui/support/MessagesPage.ts`), and a Model keeps only what the person is doing.
- A Command or query that reaches the household API is a `Command.Service` or
  `Query.Service` whose Layer takes `HouseholdClient`, so a test can replace it with a Layer.
  Derive it from the endpoint with `UiHttpApi` when its args map straight onto the request,
  as recipe import and the Marcus queries do; write the Layer by hand when the call needs
  work first, as ingredient sync and `Write` do. `Command.make` is only for Effects that need
  nothing but the runtime. Each component provides the Layers of the Commands and queries it
  uses, with `HouseholdClient.layer` under them; that Layer is shared, so the app has one client.
- Use the kit (`effect/ui/kit`) for toasts, menus, dialogs and dismissal, styled with
  Hearth's own classes. A new form validates with `Validation` from `effect/ui`, mirroring
  the server's schema, and draws its fields with the kit's `Form` and `Field`, as the
  Collection editor does; the error shows under its field. Keep native `<select>` and date
  inputs, and the long-press shopping reorder, because they serve touch better than the
  kit's replacements.
- `src/server.ts` and `src/mcp-worker.ts` are separate transport/authentication
  composition roots. Both verify Cloudflare Access with `verifyAccess` in `src/access.ts`.
  Share household operations through `recipes.ts`, `groceries.ts`, `household.ts`, and
  matching modules; do not route one Worker through the other's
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
request bodies read with `readBounded` from `src/request-body.ts`, work past the response run with
`background` from `observability.ts` so it exports with its request, JWTs verified with `effect/jose`,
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
`Context.Service`/Layer wrappers for household storage modules, Worker `env` bindings instead of
`Config`, and Zod in `tools/` and `tests/`. Browser I/O is Effect: requests fail with the tagged
`ApiError` or `ApiUnavailable`, never a thrown exception.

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
behave like Escape. The kit's dismissal stack owns this, shared with dialogs, so Escape
closes only the innermost layer: use the kit's `Menu` for a list of actions, and mount
`DismissDisclosure` from `src/ui/Disclosure.ts` on a floating `<details>` panel. Do not add
per-component outside-click or Escape handlers to those menus. Escape returns focus to the
menu's trigger or summary; an outside press leaves focus where the user put it.
State-driven popups that are not `<details>`, such as ingredient grocery matches, follow the same rule with a document `pointerdown` listener active only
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
