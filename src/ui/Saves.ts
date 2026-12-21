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
import type { Next, Commands } from "./model";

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

  if ("edit" in change) m.shoppingPending++;

  if (!("edit" in change) || action._tag === "AddedFromMeals") m.busy = true;

  const job: typeof Job.Type = {
    ...change,
    entry: m.entry,
    depth: m.shoppingPending,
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
  m.pending = [...m.pending, job];

  if ("edit" in job) m.unconfirmed = [...m.unconfirmed, job.edit];
}

/** Reports a save once the household has been reread; `refreshFailed` says the reread did not arrive. */
export function written(m: Next, commands: Commands, receipt: Receipt, refreshFailed: boolean) {
  const [job, ...remaining] = m.pending;
  const { action, entry } = job;
  const edit = "edit" in job ? job.edit : undefined;
  const { acknowledged, close, status } = receipt;

  // A rejected edit leaves the overlay; it is the oldest of the unanswered ones at its end.
  if (edit && !acknowledged) {
    const index = m.unconfirmed.length - unanswered(m.pending);
    m.unconfirmed = m.unconfirmed.filter((_, at) => at !== index);
  }

  m.pending = remaining;
  m.busy = remaining.some((next) => !("edit" in next) || next.action._tag === "AddedFromMeals");

  if (acknowledged && !edit) m.conflictPath = "";

  if (edit) {
    m.shoppingPending--;

    const superseded = remaining.some(
      (other) =>
        "edit" in other &&
        other.edit.kind === edit.kind &&
        (edit.kind === "order" ||
          (edit.kind === "item" &&
            other.edit.kind === "item" &&
            other.edit.listId === edit.listId &&
            other.edit.groceryId === edit.groceryId)),
    );

    if (acknowledged) {
      if (action._tag === "AddedFromMeals" && entry === m.entry) open(m, commands, null);

      if (refreshFailed && !superseded)
        m.error ||=
          "Your shopping change was saved, but the household could not be refreshed. Reload to retry.";
    } else if (!superseded) m.error = receipt.error;
  } else if (!acknowledged) {
    if ((status === 409 || status === 404) && entry === m.entry) m.conflictPath = receipt.path;
    m.error = receipt.error;
  } else {
    if (entry === m.entry) {
      if (close) {
        go(m, commands, base, true);
        m.modal = null;
        m.drafts = {};

        if ("extraListId" in job && job.extraListId) {
          m.extra = "";
          refocus(m, "extra");
        }
      } else if (!refreshFailed) {
        if (action._tag === "SubmittedList" && !action.list.revision) openList(m, commands, action.list.id);

        if (action._tag === "SubmittedCollection" || action._tag === "DeletedCollection")
          open(m, commands, { kind: "collections" });
      }
    }

    if (refreshFailed)
      m.error = close
        ? "Your change was saved, but the household could not be refreshed. Retry to refresh the list."
        : "Your change was saved, but the latest household data is unavailable. Refresh the list before making further changes.";
  }

  const notice = receipt.additions ? additionNotice(job, receipt.additions) : receipt.toast;

  if (acknowledged && notice) toast(m, notice);
  m.result = {
    action: action._tag,
    ok: acknowledged && (!refreshFailed || close || !!edit),
    report: receipt.report,
    sequence: (m.result?.sequence ?? 0) + 1,
    grocery:
      action._tag === "SubmittedGrocery"
        ? m.data.groceries.find((item) => item.id === action.item.id)
        : undefined,
  };
  commands.push(RecordSave.make({ job, receipt, refreshFailed }).pipe(Command.asNoop));
}

const unanswered = (pending: ReadonlyArray<typeof Job.Type>) => pending.filter((job) => "edit" in job).length;

/** The first household opens the dialog in the URL; later copies leave open editors alone. */
export function loaded(m: Next, commands: Commands) {
  if (!m.loaded) openInitial(m, commands);
  m.loaded = true;
  // A household read holds every accepted edit, so only the unanswered ones stay in the overlay.
  m.unconfirmed = m.unconfirmed.slice(m.unconfirmed.length - unanswered(m.pending));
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

  if (!recovery) return;
  m.busy = false;

  if (recovery.entry !== m.entry) return;

  if (recovery.id) {
    const grocery = ok ? m.data.groceries.find((item) => item.id === recovery.id) : undefined;
    m.result = {
      action: "RecoveredGrocery",
      ok: !!grocery,
      grocery,
      sequence: (m.result?.sequence ?? 0) + 1,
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
