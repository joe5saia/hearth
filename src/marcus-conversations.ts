import { Schema } from "effect";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, ApiError } from "./api";
import {
  TicketDetailSchema,
  TicketSummarySchema,
  type TicketDetail,
  type TicketStatus,
  type TicketSummary,
} from "./tickets-contract";

/** How each family labels a conversation's status. */
export const statusLabel: Record<TicketStatus, string> = {
  sent: "Sent",
  working: "Marcus is working",
  waiting_on_you: "Waiting on you",
  done: "Done",
  failed: "Couldn’t finish",
};

/** "update_recipes" reads as "updated recipes". */
export const changeLabel = (tool: string) => {
  const [verb, ...rest] = tool.split("_");
  const past = verb.endsWith("e") ? `${verb}d` : `${verb}ed`;

  return [past, ...rest].join(" ");
};

/** Short local date and time for a message or change. */
export const messageTime = (at: string) =>
  new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

/** A message being sent; its IDs stay fixed until Hearth confirms it, so a retry never duplicates it. */
type Outgoing = { ticketId: string | null; messageId: string; newTicketId: string; text: string };

/** One timeline entry of an open conversation: a message or a change Marcus made. */
export type TimelineEntry =
  | { at: string; message: TicketDetail["messages"][number] }
  | { at: string; change: TicketDetail["changes"][number]; index: number };

// MIGRATION(effect-ui/cutover): Port this page first: it reads nothing from `useHearth`, so it proves the
// component, Command, polling Subscription (every 5 s while shown) and two-family view pattern on a small
// surface. Keep the rule that a response for a conversation the person already left is ignored, and that an
// unchanged retry reuses its IDs.
/**
 * The household's conversations with Marcus and the open one, refreshed from Hearth every few
 * seconds while mounted. `selected === null` means composing a new conversation. Both UI families
 * render from this; Marcus replies through Hearth's MCP tools.
 */
export function useMarcusConversations() {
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

  const timeline: readonly TimelineEntry[] = detail
    ? [
        ...detail.messages.map((message) => ({ at: message.at, message })),
        ...detail.changes.map((change, index) => ({ at: change.at, change, index })),
      ].sort((a, b) => a.at.localeCompare(b.at))
    : [];

  return { tickets, selected, detail, timeline, draft, setDraft, sending, error, open, send };
}
