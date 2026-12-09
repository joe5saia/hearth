import { MessagesSquare, PencilLine, Plus, Send } from "lucide-react";
import { changeLabel, messageTime, statusLabel, useMarcusConversations } from "../marcus-conversations";

/**
 * Desktop conversations with Marcus: the household's tickets on the left, the open one on the right.
 */
export function MessagesPage() {
  const { tickets, selected, detail, timeline, draft, setDraft, sending, error, open, send } =
    useMarcusConversations();

  return (
    <div className="messages-page">
      <aside className="messages-list" aria-label="Conversations">
        <button className="primary messages-new" onClick={() => open(null)} aria-pressed={selected === null}>
          <Plus size={17} /> New message
        </button>
        {tickets.length === 0 && <p className="messages-hint">No conversations yet.</p>}
        <ul>
          {tickets.map((ticket) => (
            <li key={ticket.ticketId}>
              <button
                className={ticket.ticketId === selected ? "active" : ""}
                aria-current={ticket.ticketId === selected ? "true" : undefined}
                onClick={() => open(ticket.ticketId)}
              >
                <strong>{ticket.title}</strong>
                <span className={`messages-status status-${ticket.status}`}>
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
      <section className="messages-thread" aria-label={detail ? detail.title : "New message"}>
        {selected === null ? (
          <div className="empty-state">
            <MessagesSquare size={40} />
            <h2>Ask Marcus</h2>
            <p>Ask for a change to a recipe, your meal plan or the shopping list. Marcus replies here.</p>
          </div>
        ) : !detail ? (
          <p className="messages-hint">Loading conversation…</p>
        ) : (
          <>
            <header>
              <h2>{detail.title}</h2>
              <span className={`messages-status status-${detail.status}`}>
                {statusLabel[detail.status]}
                {detail.statusLine && ` · ${detail.statusLine}`}
              </span>
            </header>
            <ol className="messages-bubbles">
              {timeline.map((entry) =>
                "message" in entry ? (
                  <li
                    key={entry.message.id}
                    className={entry.message.author === "marcus" ? "from-marcus" : "from-person"}
                  >
                    <span className="messages-author">
                      {entry.message.author === "marcus" ? "Marcus" : entry.message.author.name} ·{" "}
                      {messageTime(entry.message.at)}
                    </span>
                    <p>{entry.message.text}</p>
                  </li>
                ) : (
                  <li key={`change-${entry.index}`} className="messages-change">
                    <PencilLine size={14} /> Marcus {changeLabel(entry.change.tool)} for{" "}
                    {entry.change.for.name} · {messageTime(entry.change.at)}
                  </li>
                ),
              )}
            </ol>
          </>
        )}
        <form className="messages-composer" onSubmit={send}>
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
            rows={3}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey))
                event.currentTarget.form?.requestSubmit();
            }}
          />
          <button className="primary" disabled={sending || !draft.trim()}>
            <Send size={16} /> {sending ? "Sending…" : error ? "Send again" : "Send"}
          </button>
        </form>
      </section>
    </div>
  );
}
