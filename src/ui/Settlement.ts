import { Equal, Schema } from "effect";

/** A refusal is final. Neither an unanswered write nor a failed refresh is a refusal. */
export const Outcome = Schema.Literals(["accepted", "rejected", "unknown"]);

type Job = { readonly operationId: string; readonly owner: unknown };

type Answer = { readonly operationId: string; readonly outcome: typeof Outcome.Type };

type Work<J, R> = { readonly job: J; readonly receipt?: R };

/** Issue the same immutable value to the Command and its owner. Never reconstruct a proposal on arrival. */
export function review<O, P>(owner: O, proposal: P, operationId: string = crypto.randomUUID()) {
  return { ...proposal, owner, operationId };
}

/** Pending work stays in issue order, including answered work still awaiting evidence. */
export const work = <J extends Schema.Top, R extends Schema.Top>(job: J, receipt: R) =>
  Schema.Struct({ job, receipt: Schema.optionalKey(receipt) });

/** The owner can change while a request is in flight, including by leaving and reopening the same editor. */
export const owns = <J extends Job>(job: J, current: J["owner"]) => Equal.equals(job.owner, current);

/**
 * Only the first answer to a live operation can change anything, including the confirmed snapshot.
 * The caller supplies its evidence: a covering household read, a server day, or a final form answer.
 */
export function settle<J extends Job, R extends Answer>(
  pending: readonly Work<J, R>[],
  receipt: NoInfer<R>,
  current: J["owner"],
  covered: (job: J) => boolean,
) {
  const index = pending.findIndex(({ job }) => job.operationId === receipt.operationId);
  const original = pending[index];

  if (!original || original.receipt) return;
  const { job } = original;
  const waiting = receipt.outcome !== "rejected" && !covered(job);
  const next = pending.slice();

  if (waiting) next[index] = { job, receipt };
  else next.splice(index, 1);

  return { job, pending: next, waiting, owns: owns(job, current), index };
}

/** A read can retire answered jobs only. A late Command still gets its own completion exactly once. */
export function reconcile<J, R extends Answer>(
  pending: readonly Work<J, R>[],
  covered: (job: J, index: number) => boolean,
) {
  const retired: { job: J; receipt: R }[] = [];

  const remaining = pending.filter(({ job, receipt }, index) => {
    if (!receipt || !covered(job, index)) return true;
    retired.push({ job, receipt });

    return false;
  });

  return { pending: remaining, retired };
}

/** The local operation changes on every attempt. Only the server identity can be reused. */
export const formJob = <O extends Schema.Top, P extends Schema.Top, I extends Schema.Top>(
  owner: O,
  proposal: P,
  identity: I,
) => Schema.Struct({ operationId: Schema.String, owner, proposal, identity });

/** A draft's attempt can fail without making it safe to issue a different write under its identity. */
export const FormAnswer = Schema.Struct({
  operationId: Schema.String,
  outcome: Outcome,
  error: Schema.String,
});

/** A form has one slot, independent of every other form and both optimistic queues. */
export const savingForm = (slot: Work<Job, Answer> | null) => !!slot && slot.receipt?.outcome !== "unknown";

/** A retry resends the original identity only for the same owner's unconfirmed proposal. */
export function submit<O, P, I>(
  slot: Work<Job & { readonly proposal: unknown; readonly identity: I }, Answer> | null,
  owner: O,
  proposal: P,
  identity: I,
) {
  if (savingForm(slot)) return;
  const retry = slot && owns(slot.job, owner) && Equal.equals(slot.job.proposal, proposal);

  return review(owner, { proposal, identity: retry ? slot.job.identity : identity });
}

/** Keep only unresolved retries or acknowledgements still awaiting their covering read. */
export function finish<J extends Job, R extends Answer>(
  slot: Work<J, R> | null,
  receipt: NoInfer<R>,
  current: J["owner"],
  covered = true,
) {
  if (!slot) return;
  const result = settle([slot], receipt, current, () => receipt.outcome === "accepted" && covered);

  if (!result) return;

  return { job: result.job, owns: result.owns, pending: result.pending[0] ?? null };
}
