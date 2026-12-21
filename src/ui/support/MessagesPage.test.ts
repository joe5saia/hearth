import { Story } from "effect/ui/testing";
import { it, vi } from "vitest";
import type { TicketDetail } from "../../tickets-contract";

vi.stubGlobal("location", new URL("http://localhost/?device=desktop"));

const { Conversations, Send } = await import("./MessagesPage");

const ticket: TicketDetail = {
  ticketId: crypto.randomUUID(),
  title: "Dinner",
  openedBy: { id: "cook", name: "Cook" },
  status: "sent",
  statusLine: "",
  updatedAt: "2026-12-21T18:00:00Z",
  messages: [],
  changes: [],
};

const sending = () =>
  Story.start(Conversations, { touch: false })
    .loaded("tickets", [ticket])
    .send({ _tag: "Opened", ticketId: ticket.ticketId })
    .loaded("detail", ticket)
    .send({ _tag: "Edited", draft: "Plan soup" })
    .send({ _tag: "Submitted" })
    .keepPending(Send);

it("keeps the next reply when the submitted one arrives", () => {
  sending()
    .send({ _tag: "Edited", draft: "Add bread" })
    .resolve(Send, { _tag: "Sent", generation: 1, detail: ticket })
    .waitExpired(Send)
    .send({ _tag: "Submitted" })
    .expectHas(Send.make({ ticketId: ticket.ticketId, text: "Add bread", retry: null, generation: 2 }));
});

it("leaves another conversation's draft alone when the reply arrives", () => {
  sending()
    .send({ _tag: "Opened", ticketId: null })
    .send({ _tag: "Edited", draft: "Plan lunch" })
    .resolve(Send, { _tag: "Sent", generation: 1, detail: ticket })
    .waitExpired(Send)
    .send({ _tag: "Submitted" })
    .expectHas(Send.make({ ticketId: null, text: "Plan lunch", retry: null, generation: 2 }));
});
