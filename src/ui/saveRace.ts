import { Schema } from "effect";
import type { Command } from "effect/ui";
import type { Story } from "effect/ui/testing";
import { expect } from "vitest";

/** Read the attempt from the issued form Command, never from the component's private slot. */
export const attempt = Schema.decodeUnknownSync(
  Schema.Struct({
    operationId: Schema.String,
    proposal: Schema.Unknown,
    identity: Schema.Unknown,
  }),
);

/** A lost answer allows a new local attempt but never another durable write. */
export function expectRetry(original: ReturnType<typeof attempt>, next: ReturnType<typeof attempt>) {
  expect(next.operationId).not.toBe(original.operationId);
  expect(next.identity).toEqual(original.identity);
  expect(next.proposal).toEqual(original.proposal);

  return next.operationId;
}

/** Hold the actual issued Command across competing steps. Count writes, not transport retries or reads. */
export function freezeSave<D extends Command.Definition.Any & { readonly key: string }>(
  story: Pick<Story.Steps.Any, "pending" | "keepPending" | "resolve" | "waitExpired">,
  command: D,
) {
  const writes = () => story.pending.filter((run) => run.command.name === command.key);
  story.keepPending(command);
  const [run] = writes();
  const original = structuredClone(run.command.args);

  const held = () => {
    expect(writes().map(({ command }) => command.args)).toEqual([original]);
    expect(writes()[0].status).toBe("running");
  };

  held();

  return {
    original,
    compete(change: () => void, restore: () => void) {
      change();
      held();
      restore();
      held();
    },
    answer(result: Command.Result<D>) {
      held();
      story.resolve(command, result);

      if (writes()[0]?.status === "awaiting") story.waitExpired(command);
      expect(writes()).toHaveLength(0);
    },
    noReplay: () => expect(writes()).toHaveLength(0),
  };
}
