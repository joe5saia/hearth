import { Equal } from "effect";
import { Command } from "effect/ui";
import {
  type Change,
  isShoppingAction,
  type Job,
  type ShoppingAction,
  Message,
  RecordSave,
  Refresh,
  Write,
} from "./Household";
import { currentList, type ShoppingEdit } from "./State";
import { base, go, open, openInitial, refocus, restore } from "./history";
import { listName } from "./lists/format";
import { type Next, type Commands, needsRead, saving } from "./model";

type Refreshed = Extract<typeof Message.Type, { _tag: "Refreshed" }>;

type Receipt = Extract<typeof Message.Type, { _tag: "Written" }>["receipt"];

// The longest a save's result waits for the household it changed before it is reported anyway.
const refetchBudget = "20 seconds";

/** Rereads the household; the options come back in `Refreshed` once the new copy is in. */
export function refresh(commands: Commands, options?: Omit<Refreshed, "_tag">) {
  commands.push(
    options
      ? Refresh.make().pipe(
          Command.map(() => Message.Refreshed(options)),
          Command.afterRefetch(refetchBudget),
        )
      : Refresh.make().pipe(Command.asNoop),
  );
}

function toast(m: Next, text: string) {
  m.toast = text;
  m.undo = null;
}

/** Selecting a list replaces the picker, even when it was opened from a shared link. */
export function openList(m: Next, commands: Commands, list: string) {
  m.modal = null;
  go(m, commands, { ...base, list, mode: "list" }, true);
}

/** Capture the selected list and inverse edit at tap time, before another tap or navigation. */
function shoppingChange(m: Next, action: ShoppingAction) {
  const list = currentList(m);
  const listId = list?.id;
  const entries = m.data.shoppingItems.filter((item) => item.listId === listId);
  let edit: typeof ShoppingEdit.Type | undefined;
  let destination: string | undefined;

  switch (action._tag) {
    case "Undid":
      if (!m.undo) return;
      edit = m.undo.edit;
      m.undo = null;
      break;
    case "Reordered":
      edit = { kind: "order", order: action.order };
      break;
    case "ChangedPackages":
      edit = { kind: "item", listId: action.list.id, groceryId: action.id, packages: action.packages };
      break;
    case "ToggledChecked": {
      if (!listId) return;
      const checked = entries.find((entry) => entry.groceryId === action.id)?.checked ? 0 : 1;
      edit = { kind: "item", listId, groceryId: action.id, checked };

      if (checked) {
        const item = m.data.groceries.find((item) => item.id === action.id);
        m.undo = { message: `Picked up ${item?.name}`, edit: { ...edit, checked: 0 } };
        m.toast = "";
      }

      break;
    }

    case "RemovedFromList": {
      if (!listId) return;
      const { groceryId, packages, checked, sources } = action.entry;
      edit = { kind: "remove", listId, groceryIds: [groceryId] };
      m.undo = {
        message: `Removed ${action.name}`,
        edit: { kind: "add", listId, items: [{ groceryId, packages, checked, sources }] },
      };
      m.toast = "";
      break;
    }

    case "AddedToList":
    case "AddedExisting": {
      if (!listId) return;
      const { id: groceryId, name } = action.item;
      const entry = entries.find((item) => item.groceryId === groceryId);

      if (action._tag === "AddedExisting") {
        if (entry) toast(m, `${name} is ${entry.checked ? "back" : "already"} on this list`);
        m.extra = "";

        if (entry && !entry.checked) return;
      }

      edit =
        entry && action._tag === "AddedExisting"
          ? { kind: "item", listId, groceryId, checked: 0 }
          : { kind: "add", listId, items: [{ groceryId }] };
      break;
    }

    case "AddedFromMeals": {
      destination = listName(action.list);
      edit = { kind: "add", listId: action.list.id, items: action.additions };
      break;
    }

    case "CarriedOver": {
      if (!list) return;

      const items = m.data.shoppingItems
        .filter(
          (entry) =>
            entry.listId === action.from.id &&
            action.groceryIds.includes(entry.groceryId) &&
            !entries.some((other) => other.groceryId === entry.groceryId),
        )
        .map(({ groceryId, packages, sources }) => ({ groceryId, packages, sources }));

      if (!items.length) return;
      edit = { kind: "add", listId: list.id, items };
      destination = listName(list);
      break;
    }
  }

  return edit && { action, edit, destination };
}

function additionNotice(job: typeof Job.Type, result: NonNullable<Receipt["additions"]>) {
  const { action } = job;
  const added = result.added.length;
  const updated = result.updated.length;
  const conflicts = result.conflicts.length;
  const items = (n: number) => `${n} ${n === 1 ? "item" : "items"}`;

  const kept =
    conflicts === 1
      ? "1 conflict: kept the existing item"
      : conflicts
        ? `${conflicts} conflicts: kept existing items`
        : "";

  if ("destination" in job && job.destination) {
    const summary =
      action._tag === "CarriedOver"
        ? `Added ${items(added)} from ${listName(action.from)} to ${job.destination}`
        : !added && updated
          ? `${items(updated)} updated on ${job.destination}`
          : `${items(added)} added to ${job.destination}`;

    return [summary, added && updated && `${items(updated)} updated`, kept].filter(Boolean).join(" · ");
  }

  if (action._tag === "AddedExisting")
    return added ? `Added ${action.item.name}` : `${action.item.name} is already on this list`;

  return kept;
}

/** Queue a household write; a grocery added from a list keeps that list even if navigation changes it. */
export function save(m: Next, commands: Commands, action: typeof Change.Type) {
  if (m.pending.some(needsRead)) return;
  let change;

  if (isShoppingAction(action)) {
    change = shoppingChange(m, action);

    if (!change) return;
  } else {
    let extraListId: string | undefined;

    if (action._tag === "SubmittedGrocery" && m.modal?.kind === "grocery" && m.modal.addToList) {
      extraListId = currentList(m)?.id;

      if (!extraListId) return;
    }

    change = { action, extraListId };
  }

  m.error = "";

  const job: typeof Job.Type = {
    ...change,
    operationId: "operationId" in action ? action.operationId : crypto.randomUUID(),
    sequence: ++m.issued,
    entry: m.entry,
    editorGeneration: m.editorGeneration,
    depth: saving(m).shoppingPending + 1,
    started: performance.now(),
  };

  // Writes run one at a time in issue order. A result waits for the household it changed, except a rejection
  // that needs no reread, which is reported and rolled back at once.
  commands.push(
    Write.make({ job }).pipe(
      Command.match({
        onSuccess: (message) => message,
        onFailure: ({ receipt }) => Message.Written({ receipt }),
      }),
      Command.afterRefetch(refetchBudget),
    ),
  );
  m.pending = [...m.pending, { job }];
}

function ownsEditor(m: Next, owner: Pick<Next, "entry" | "editorGeneration">) {
  return owner.entry === m.entry && owner.editorGeneration === m.editorGeneration;
}

// An amount and a check on the same grocery are independent writes.
function superseded(m: Next, job: typeof Job.Type) {
  if (!("edit" in job)) return false;
  const { edit } = job;

  return m.pending.some(({ job: next }) => {
    if (next.sequence <= job.sequence || !("edit" in next)) return false;
    const other = next.edit;

    if (edit.kind === "order") return other.kind === "order";

    return (
      edit.kind === "item" &&
      other.kind === "item" &&
      edit.listId === other.listId &&
      edit.groceryId === other.groceryId &&
      (edit.packages === undefined) === (other.packages === undefined)
    );
  });
}

// A lost answer is not an acknowledgement. Finish a draft only if the household shows its intended state.
function reflected(data: Next["data"], job: typeof Job.Type) {
  if (!("edit" in job)) {
    const { action } = job;

    switch (action._tag) {
      case "SubmittedList":
        return data.shoppingLists.some(
          ({ id, date, label }) =>
            id === action.list.id && date === action.list.date && label === action.list.label,
        );
      case "DeletedList":
        return !data.shoppingLists.some(({ id }) => id === action.list.id);
      case "SubmittedNote":
        return data.meals.some(({ id, note }) => id === action.meal.id && note === action.note);
      default:
        return false;
    }
  }

  const { edit } = job;

  if (edit.kind === "order")
    return (
      data.shoppingOrder !== null &&
      Equal.equals(data.shoppingOrder.aisles, edit.order.aisles) &&
      Equal.equals(data.shoppingOrder.items, edit.order.items)
    );

  const row = (id: string) =>
    data.shoppingItems.find((item) => item.listId === edit.listId && item.groceryId === id);

  if (edit.kind === "remove") return edit.groceryIds.every((id) => !row(id));

  if (edit.kind === "item") {
    const item = row(edit.groceryId);

    return (
      !!item &&
      (edit.packages === undefined || item.packages === edit.packages) &&
      (edit.checked === undefined || item.checked === edit.checked)
    );
  }

  return edit.items.every((addition) => {
    const item = row(addition.groceryId);

    return (
      !!item &&
      item.checked === (addition.checked ?? 0) &&
      (addition.packages === undefined || item.packages === addition.packages) &&
      addition.sources?.every((source) => item.sources.some((saved) => Equal.equals(source, saved))) !== false
    );
  });
}

function complete(m: Next, commands: Commands, job: typeof Job.Type, receipt: Receipt) {
  const { action, operationId } = job;
  const owns = ownsEditor(m, job);
  const accepted = receipt.outcome === "accepted";
  const ok = accepted || (receipt.outcome === "unknown" && reflected(m.data, job));

  if (action._tag === "ChangedPackages" || action._tag === "RenamedAisle") {
    if (!m.inlineResult || job.sequence > m.inlineResult.sequence)
      m.inlineResult = { operationId, sequence: job.sequence, ok };
  } else if (owns && !("edit" in job)) {
    m.result = {
      operationId,
      action: action._tag,
      ok,
      report: receipt.report,
      grocery:
        action._tag === "SubmittedGrocery"
          ? m.data.groceries.find((item) => item.id === action.item.id)
          : undefined,
    };
  }

  if (!ok) {
    if (owns && !("edit" in job) && (receipt.status === 409 || receipt.status === 404))
      m.conflictPath = receipt.path;

    if ((owns || ("edit" in job && !m.modal)) && !superseded(m, job)) m.error = receipt.error;

    return;
  }

  if (owns) {
    if (!("edit" in job)) m.conflictPath = "";

    if (receipt.close) {
      go(m, commands, base, true);
      m.modal = null;
      m.drafts = {};

      if ("extraListId" in job && job.extraListId) {
        m.extra = "";
        refocus(m, "extra");
      }
    } else if (action._tag === "SubmittedList" && action.list.revision === null)
      openList(m, commands, action.list.id);
    else if (action._tag === "SubmittedCollection" || action._tag === "DeletedCollection")
      open(m, commands, { kind: "collections" });
    else if (action._tag === "AddedFromMeals") open(m, commands, null);
  }

  const notice = receipt.additions ? additionNotice(job, receipt.additions) : receipt.toast;

  if (accepted && notice && job.sequence === m.issued) toast(m, notice);
}

/** Settle one operation exactly once. A failed read keeps its place in issue order, never a replay command. */
export function written(m: Next, commands: Commands, receipt: Receipt, through: number) {
  const pending = m.pending.find(({ job }) => job.operationId === receipt.operationId);

  if (!pending || pending.receipt) return;
  const { job } = pending;
  const refreshFailed = receipt.outcome !== "rejected" && through < job.sequence;
  m.pending = refreshFailed
    ? m.pending.map((work) => (work === pending ? { job, receipt } : work))
    : m.pending.filter((work) => work !== pending);

  if (!refreshFailed || !needsRead({ job, receipt })) complete(m, commands, job, receipt);
  commands.push(RecordSave.make({ job, receipt, refreshFailed }).pipe(Command.asNoop));
}

/** The first household opens the dialog in the URL; later copies leave open editors alone. */
export function loaded(m: Next, commands: Commands, through: number) {
  if (!m.loaded) openInitial(m, commands);
  m.loaded = true;

  for (const work of m.pending) {
    const { job, receipt } = work;

    if (receipt && job.sequence <= through && needsRead(work)) complete(m, commands, job, receipt);
  }

  m.pending = m.pending.filter(({ job, receipt }) => !receipt || job.sequence > through);
}

/** A failed read during a save is reported with the save; a failed read keeps an error already shown. */
export function failed(m: Next, error: string) {
  if (m.pending.length) return;

  // The cache rereads after a rejected save too, and that save's error says more than the read's.
  m.error ||= m.resuming ? "Couldn’t refresh the household. Retry when you’re connected." : error;
}

/** "Load latest" replaces the drafts only with a household that arrived. */
export function refreshed(m: Next, { resume, recovery }: Refreshed, ok: boolean) {
  if (resume) m.resuming = false;

  if (!recovery || m.recovery?.operationId !== recovery.operationId) return;
  m.recovery = null;

  if (!ownsEditor(m, recovery)) return;

  if (recovery.id) {
    const grocery = ok ? m.data.groceries.find((item) => item.id === recovery.id) : undefined;
    m.result = {
      action: "RecoveredGrocery",
      ok: !!grocery,
      grocery,
      operationId: recovery.operationId,
    };

    if (ok) {
      m.conflictPath = "";
      m.error = grocery ? "" : "That grocery item no longer exists.";
    }
  } else if (ok) {
    m.drafts = {};
    restore(m);
    m.editorGeneration++;
  }

  if (!ok) m.error = "Couldn’t load the latest version. Your draft is still here. Try again when connected.";
}
