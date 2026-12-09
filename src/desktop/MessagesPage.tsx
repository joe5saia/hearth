import { MessagesSquare, PencilLine, Plus, Send } from "lucide-react";
import { Schema } from "effect";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, ApiError } from "../api";
import {
  TicketDetailSchema,
  TicketSummarySchema,
  type TicketDetail,
  type TicketStatus,
  type TicketSummary,
} from "../tickets-contract";

const statusLabel: Record<TicketStatus, string> = {
  sent: "Sent",
  working: "Marcus is working",
  waiting_on_you: "Waiting on you",
  done: "Done",
  failed: "Couldn’t finish",
};

/** A message being sent; its IDs stay fixed until Hearth confirms it, so a retry never duplicates it. */
type Outgoing = { ticketId: string | null; messageId: string; newTicketId: string; text: string };

/** "update_recipes" reads as "updated recipes". */
const changeLabel = (tool: string) => {
  const [verb, ...rest] = tool.split("_");
  const past = verb.endsWith("e") ? `${verb}d` : `${verb}ed`;

  return [past, ...rest].join(" ");
};

const time = (at: string) =>
  new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

/**
 * Desktop conversations with Marcus: the household's tickets on the left, the open one on the right.
 * Refreshes from Hearth every few seconds while open; Marcus replies through Hearth's MCP tools.
 */
export function MessagesPage() {
  const [tickets, setTickets] = useState<readonly TicketSummary[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<TicketDetail | null>(null);
  const [draft, setDraft] = useState("");
  const [outgoing, setOutgoing] = useState<Outgoing | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    try {
      const list = Schema.decodeUnknownSync(Schema.Array(TicketSummarySchema))(
        await (await api("marcus/tickets")).json(),
      );

      setTickets(list);

      if (selected) {
        const ticket = Schema.decodeUnknownSync(TicketDetailSchema)(
          await (await api(`marcus/tickets/${selected}`)).json(),
        );

        // Ignore a response for a ticket the person has already left.
        setDetail((current) => (current === null || current.ticketId === ticket.ticketId ? ticket : current));
      }
    } catch {
      // Background refreshes stay quiet; the next one tries again.
    }
  }, [selected]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5000);

    return () => window.clearInterval(timer);
  }, [refresh]);

  const open = (ticketId: string | null) => {
    if (ticketId === selected) return;
    setSelected(ticketId);
    setDetail(null);
    setDraft("");
    setOutgoing(null);
    setError("");
  };

  const send = async (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();

    if (!text || sending) return;

    // Reuse the pending IDs while the text is unchanged, so a retry after a lost response is a no-op.
    const message: Outgoing =
      outgoing && outgoing.text === text && outgoing.ticketId === selected
        ? outgoing
        : { ticketId: selected, messageId: crypto.randomUUID(), newTicketId: crypto.randomUUID(), text };

    setOutgoing(message);
    setSending(true);
    setError("");

    try {
      const response = message.ticketId
        ? await api(`marcus/tickets/${message.ticketId}/messages`, "POST", {
            messageId: message.messageId,
            text,
          })
        : await api("marcus/tickets", "POST", {
            ticketId: message.newTicketId,
            messageId: message.messageId,
            text,
          });

      const ticket = Schema.decodeUnknownSync(TicketDetailSchema)(await response.json());
      setSelected(ticket.ticketId);
      setDetail(ticket);
      setDraft("");
      setOutgoing(null);
      void refresh();
    } catch (failure) {
      setError(
        failure instanceof ApiError
          ? failure.message
          : "Your message couldn’t be confirmed. Send it again; Marcus won’t get it twice.",
      );
    } finally {
      setSending(false);
    }
  };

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
                  {ticket.openedBy.name} · {time(ticket.updatedAt)}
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
              {[
                ...detail.messages.map((message) => ({ at: message.at, message })),
                ...detail.changes.map((change, index) => ({ at: change.at, change, index })),
              ]
                .sort((a, b) => a.at.localeCompare(b.at))
                .map((entry) =>
                  "message" in entry ? (
                    <li
                      key={entry.message.id}
                      className={entry.message.author === "marcus" ? "from-marcus" : "from-person"}
                    >
                      <span className="messages-author">
                        {entry.message.author === "marcus" ? "Marcus" : entry.message.author.name} ·{" "}
                        {time(entry.message.at)}
                      </span>
                      <p>{entry.message.text}</p>
                    </li>
                  ) : (
                    <li key={`change-${entry.index}`} className="messages-change">
                      <PencilLine size={14} /> Marcus {changeLabel(entry.change.tool)} for{" "}
                      {entry.change.for.name} · {time(entry.change.at)}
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
