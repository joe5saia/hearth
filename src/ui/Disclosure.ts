import { Effect, Stream } from "effect";
import { Mount } from "effect/ui";
import { Dismissal } from "effect/ui/kit";

/** Closes `details` and returns focus to its summary after Escape. */
const close = (details: HTMLDetailsElement, request: Dismissal.Request) =>
  Effect.sync(() => {
    details.open = false;

    if (request.reason === "escape-key") details.querySelector("summary")?.focus();
  });

/**
 * A floating `<details>` panel that joins the kit's dismissal stack while it is open: a press outside it, focus
 * leaving it or Escape closes it, and Escape returns focus to its summary. Dialogs share the stack, so Escape closes
 * only the innermost layer. Leave `open` uncontrolled so the host doesn't reopen it on the next render.
 * Inline disclosures that push content down, such as recipe details or Groceries sections, don't use it.
 */
export const DismissDisclosure = Mount.makeStream("DismissDisclosure", {}, (details: HTMLDetailsElement) =>
  Stream.fromEventListener(details, "toggle").pipe(
    Stream.map(() => details.open),
    Stream.changes,
    Stream.switchMap((open) =>
      open
        ? Stream.mapEffect(Dismissal.trackDismissal(details), (request) => close(details, request))
        : Stream.empty,
    ),
    Stream.drain,
  ),
);
