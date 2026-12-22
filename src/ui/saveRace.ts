import type { Command } from "effect/ui";
import type { Story } from "effect/ui/testing";
import { expect } from "vitest";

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
