import { useState } from "react";
import { Trash2 } from "lucide-react";
import { type Collection } from "./domain";

/** Edits one recipe collection; shows Delete only when the caller passes `remove`. */
export function CollectionForm({
  collection,
  busy,
  error,
  save,
  remove,
}: {
  collection: Collection;
  busy: boolean;
  error: string;
  save: (collection: Collection) => Promise<void>;
  remove?: (() => Promise<void>) | undefined;
}) {
  const [name, setName] = useState(collection.name);
  const [confirmDelete, setConfirmDelete] = useState(false);

  return (
    <form
      className="modal-form"
      onSubmit={(event) => {
        event.preventDefault();
        save({ ...collection, name });
      }}
    >
      <label>
        Collection name
        <input
          required
          maxLength={100}
          value={name}
          disabled={busy}
          onChange={(event) => setName(event.target.value)}
          autoFocus
        />
      </label>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {confirmDelete ? (
        <div className="delete-confirm">
          <p>
            Delete “{collection.name}”? Its recipes will stay saved as Uncollected. This cannot be undone.
          </p>
          <button type="button" className="danger" disabled={busy} onClick={remove}>
            Delete collection
          </button>
          <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmDelete(false)}>
            Cancel
          </button>
        </div>
      ) : (
        <div className="form-actions">
          {remove && (
            <button type="button" className="danger" disabled={busy} onClick={() => setConfirmDelete(true)}>
              <Trash2 size={16} /> Delete collection
            </button>
          )}
          <button className="primary" disabled={busy || !name.trim()}>
            Save collection
          </button>
        </div>
      )}
    </form>
  );
}
