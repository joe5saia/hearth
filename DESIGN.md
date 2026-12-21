# Hearth design guidelines

Make each household rule easy to find, change and verify. A reader should be able to tell why an
operation is allowed, what it changes and what it leaves alone without tracing every caller.
Apply these patterns where they remove ambiguity or duplication. A small change rarely needs a new
module, service or abstraction. Preserve existing behavior unless the task calls for changing it.

## 1. Separate domain decisions from execution

Give each business decision one owner. When a rule is mixed with I/O or repeated across callers,
express it as a pure function of the relevant facts. Return a decision the caller can act on, including
the values to use or the reason for refusal. Let Effect coordinate reads, time, writes and external
calls. Keep transport details out of the rule.

For example, adding a grocery can mean inserting a purchase, replacing one, adding sources only or
reporting a conflict. Share that distinction between optimistic display and result reporting. Keep the
atomic SQL guard: predicting the outcome and enforcing it against the live row are different jobs.

## 2. Preserve evidence in types

Decode unknown input at its boundary and carry the established facts forward. If a saved record is
known to have a revision, keep it required on that path. Do not widen it to an optional draft field
and later guess whether a missing revision means creation. Keep a target, its observed version and
the validated change together rather than joining parallel arrays by position.

Prefer returning the validated value over returning `true` and making the caller parse it again.
Recheck facts that can change between observation and use. A valid revision token identifies what
was observed; it does not prove the record is still current.

## 3. Model intent explicitly

When similar inputs authorize different actions, name the alternatives. Translate wire conventions
such as omission and explicit `null` into meaningful choices at the boundary without changing their
public semantics. Prefer a tagged union when combinations of flags would permit contradictory states.

Omitting a meal's recipe can preserve its private copy; explicitly clearing it is a different request.
Likewise, a suggested package count is not the household's decision to buy that many. Keep the facts
the person reviewed with their choice. A background refresh must not silently renew permission to
overwrite a changed purchase.

## 4. Construct validated intermediate representations

When several steps repeatedly resolve the same relationships, resolve them once per snapshot.
Construct a value that downstream code can use directly, or return a specific problem. Do not hide
missing links behind defaults, casts or non-null assertions.

For example, resolve task references and establish an acyclic order before scheduling. The scheduler
can then distinguish an impossible deadline from an invalid graph. For shopping, resolve each
ingredient occurrence once and use it for totals, missing-link warnings and attribution. Two identical
lines still contribute twice even if the display shows one source label.

## 5. Derive state rather than synchronize it

Keep one authoritative representation of each fact. Derive counts, busy indicators and optimistic
views from the work in progress and the last successful read. Keep drafts separate from saved data.
Capture the target and owner of an asynchronous operation when it starts; match the result by
identity, not arrival order.

A late save can settle its own operation without closing a different editor. A read that started
before a save may arrive afterward without reflecting it. Retire an optimistic edit only when the
outcome or a sufficiently fresh read justifies doing so.

## 6. Make publication a deliberate boundary

Identify the point at which a change becomes authoritative. Check the relevant preconditions at the
write, not just in an earlier read. When a change requires an event, receipt or audit record, guard
and commit them together. A successful no-op may still need a receipt so a retry cannot become a new
edit. Keep external delivery separate from the local commit.

Distinguish a known refusal, an uncertain write and a confirmed save followed by a failed refresh.
Reconcile uncertainty before repeating a mutation. If the save was confirmed, retry the read, not the
write. Follow the [error and recovery guidance](docs/errors.md).

## 7. Specify what must not change

For each operation, identify the smallest set of records and fields it may change, including intended
cascades. Verify both the result and the surrounding data that must survive. Consider a sequence of
actions across the website and MCP, not just one successful response.

For example, edit a planned meal privately, edit the source recipe, then move the meal. Reopen it and
check that its private instructions survived, another meal kept its own copy and an adjusted shopping
list stayed intact. Use the [core journeys](docs/user-flows.md) and existing
[validation rules](AGENTS.md#validation). Choose an observation that would catch a plausible wrong
implementation; two callers agreeing is not independent evidence if they share the same rule.
