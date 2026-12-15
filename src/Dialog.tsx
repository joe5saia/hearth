import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ShareLink } from "./ShareLink";
import { X } from "lucide-react";

// MIGRATION(effect-ui/dialog): Render a plain `h.dialog` with `modal(true)` and map the host's `cancel`
// message to `close`; do not use the kit `Dialog`, which adds its own focus and dismissal rules. Must hold:
// Escape and a backdrop click close (backdrop only when not fullscreen), closing returns focus to the
// invoker, a fullscreen dialog focuses its heading and locks page scroll, and a nested fullscreen dialog
// shares its ancestor's lock. The lock becomes a mount. Unverified: that the host's own scroll restore after
// `showModal()` does not fight the lock.
/**
 * Modal dialog frame with a title, close and share controls, and an optional draft-conflict
 * banner. A full-screen dialog locks page scrolling while open; Escape and backdrop clicks call `close`.
 */
export function Dialog({
  title,
  close,
  children,
  wide = false,
  fullScreen = false,
  shareable = true,
  timerHost,
  recover,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
  wide?: boolean;
  fullScreen?: boolean;
  shareable?: boolean;
  timerHost?: ((element: HTMLDivElement | null) => void) | undefined;
  recover?: (() => Promise<void>) | undefined;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [confirmReload, setConfirmReload] = useState(false);
  const [reloading, setReloading] = useState(false);
  useEffect(() => {
    if (!recover) setConfirmReload(false);
  }, [recover]);
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();

    // Close while still connected so the browser can restore the invoker's focus.
    return () => dialog?.close();
  }, []);

  useEffect(() => {
    if (!fullScreen) return;

    // A nested fullscreen dialog shares its ancestor's lock, including when both unmount together.
    if (ref.current?.parentElement?.closest("dialog.fullscreen")) return;

    const scrollY = window.scrollY;
    const bodyStyle = document.body.style.cssText;

    document.body.style.position = "fixed";
    document.body.style.top = `-${scrollY}px`;
    document.body.style.width = "100%";
    document.body.style.overflow = "hidden";

    return () => {
      document.body.style.cssText = bodyStyle;
      window.scrollTo({ top: scrollY, behavior: "instant" });
    };
  }, [fullScreen]);

  return (
    <dialog
      ref={ref}
      aria-label={title}
      className={`modal${wide ? " wide" : ""}${fullScreen ? " fullscreen" : ""}`}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
      onClick={(event) => {
        if (!fullScreen && event.target === event.currentTarget) close();
      }}
    >
      <div className="modal-heading">
        <h2 tabIndex={fullScreen ? -1 : undefined} autoFocus={fullScreen}>
          {title}
        </h2>
        {timerHost && <div className="timer-slot" ref={timerHost} />}
        {shareable && <ShareLink compact />}
        <button className="icon-button" aria-label="Close dialog" onClick={close}>
          <X size={20} />
        </button>
      </div>
      {recover && (
        <div className="save-conflict" role="status">
          <p>
            {confirmReload
              ? "Replace your unsaved edits with the latest saved version?"
              : "Your draft is still here. Load the latest version to review what changed."}
          </p>
          <div className="meal-note-actions">
            {confirmReload && (
              <button className="text-button" disabled={reloading} onClick={() => setConfirmReload(false)}>
                Keep editing
              </button>
            )}
            <button
              className="secondary small-button"
              disabled={reloading}
              onClick={async () => {
                if (!confirmReload) {
                  setConfirmReload(true);

                  return;
                }

                setReloading(true);

                try {
                  await recover();
                } finally {
                  setReloading(false);
                }
              }}
            >
              {reloading ? "Loading…" : confirmReload ? "Replace draft" : "Load latest"}
            </button>
          </div>
        </div>
      )}
      {children}
    </dialog>
  );
}
