import { ChevronLeft, MessagesSquare, PencilLine, Plus, Send } from "lucide-react";
import { useState } from "react";
import { changeLabel, messageTime, statusLabel, useMarcusConversations } from "../marcus-conversations";

/**
 * iPad and iPhone conversations with Marcus. iPad shows the conversation list beside the open
 * conversation; iPhone shows one at a time, with a back link from the conversation to the list.
 */
export function MessagesPage() {
  const { tickets, selected, detail, timeline, draft, setDraft, sending, error, open, send } =
    useMarcusConversations();

  // On iPhone, whether the conversation pane replaces the list; iPad always shows both.
  const [reading, setReading] = useState(false);

  const show = (ticketId: string | null) => {
    open(ticketId);
    setReading(true);
  };

  return (
    <div className={`touch-messages${reading ? " reading" : ""}`}>
      <aside className="touch-messages-list" aria-label="Conversations">
        <button className="primary" onClick={() => show(null)} aria-pressed={selected === null}>
          <Plus size={17} /> New message
        </button>
        {tickets.length === 0 && <p className="touch-messages-hint">No conversations yet.</p>}
        <ul>
          {tickets.map((ticket) => (
            <li key={ticket.ticketId}>
              <button
                className={ticket.ticketId === selected ? "active" : ""}
                aria-current={ticket.ticketId === selected ? "true" : undefined}
                onClick={() => show(ticket.ticketId)}
              >
                <strong>{ticket.title}</strong>
                <span className={`touch-messages-status status-${ticket.status}`}>
                  {statusLabel[ticket.status]}
                </span>
                <small>
                  {ticket.openedBy.name} · {messageTime(ticket.updatedAt)}
                </small>
              </button>
            </li>
          ))}
        </ul>
      </aside>
      <section className="touch-messages-thread" aria-label={detail ? detail.title : "New message"}>
        <button className="text-button touch-messages-back" onClick={() => setReading(false)}>
          <ChevronLeft size={18} /> Conversations
        </button>
        {selected === null ? (
          <div className="empty-state">
            <MessagesSquare size={36} />
            <h2>Ask Marcus</h2>
            <p>Ask for a change to a recipe, your meal plan or the shopping list. Marcus replies here.</p>
          </div>
        ) : !detail ? (
          <p className="touch-messages-hint">Loading conversation…</p>
        ) : (
          <>
            <header>
              <h2>{detail.title}</h2>
              <span className={`touch-messages-status status-${detail.status}`}>
                {statusLabel[detail.status]}
                {detail.statusLine && ` · ${detail.statusLine}`}
              </span>
            </header>
            <ol className="touch-messages-bubbles">
              {timeline.map((entry) =>
                "message" in entry ? (
                  <li
                    key={entry.message.id}
                    className={entry.message.author === "marcus" ? "from-marcus" : "from-person"}
                  >
                    <span className="touch-messages-author">
                      {entry.message.author === "marcus" ? "Marcus" : entry.message.author.name} ·{" "}
                      {messageTime(entry.message.at)}
                    </span>
                    <p>{entry.message.text}</p>
                  </li>
                ) : (
                  <li key={`change-${entry.index}`} className="touch-messages-change">
                    <PencilLine size={14} /> Marcus {changeLabel(entry.change.tool)} for{" "}
                    {entry.change.for.name} · {messageTime(entry.change.at)}
                  </li>
                ),
              )}
            </ol>
          </>
        )}
        <form className="touch-messages-composer" onSubmit={send}>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <textarea
            aria-label="Message to Marcus"
            placeholder={selected ? "Reply to Marcus" : "What should Marcus do?"}
            value={draft}
            maxLength={4000}
            rows={2}
            onChange={(event) => setDraft(event.target.value)}
          />
          <button className="primary" aria-label="Send" disabled={sending || !draft.trim()}>
            <Send size={18} /> <span>{sending ? "Sending…" : error ? "Send again" : "Send"}</span>
          </button>
        </form>
      </section>
    </div>
  );
}
