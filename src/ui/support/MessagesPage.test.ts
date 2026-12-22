import { Schema } from "effect";
import { Story } from "effect/ui/testing";
import { expect, it, vi } from "vitest";
import type { TicketDetail } from "../../tickets-contract";
import { attempt, expectRetry, freezeSave } from "../saveRace";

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

function sending(ticketId: string | null) {
  const s = Story.start(Conversations, { touch: false }).loaded("tickets", [ticket]);

  if (ticketId) s.send({ _tag: "Opened", ticketId }).loaded("detail", ticket);

  return s.send({ _tag: "Edited", draft: "Plan soup" }).send({ _tag: "Submitted" });
}

it.each([null, ticket.ticketId])(
  "retries one message to %s and keeps a retyped reply through a late answer",
  (ticketId) => {
    const s = sending(ticketId);
    const save = freezeSave(s, Send);
    const first = attempt(save.original);
    expect(first.proposal).toEqual({ ticketId, text: "Plan soup" });
    save.compete(
      () => s.send({ _tag: "Edited", draft: "Add bread" }),
      () => s.send({ _tag: "Edited", draft: "Plan soup" }),
    );
    save.answer({
      _tag: "Answered",
      operationId: first.operationId,
      outcome: "unknown",
      error: "Not confirmed",
    });
    save.noReplay();
    s.send({ _tag: "Submitted" });
    const retry = freezeSave(s, Send);
    const operationId = expectRetry(first, attempt(retry.original));
    s.send({ _tag: "Answered", operationId: first.operationId, outcome: "rejected", error: "Old refusal" });
    s.send({ _tag: "Submitted" });
    s.send({ _tag: "Edited", draft: "Add butter" });
    retry.answer({ _tag: "Answered", operationId, outcome: "accepted", error: "" });

    if (!ticketId) s.keepPending("detail");
    s.send({ _tag: "Submitted" });
    const next = attempt(freezeSave(s, Send).original);
    expect(next.identity).not.toEqual(first.identity);

    const { newTicketId } = Schema.decodeUnknownSync(Schema.Struct({ newTicketId: Schema.String }))(
      first.identity,
    );

    expect(next.proposal).toEqual({ text: "Add butter", ticketId: ticketId ?? newTicketId });
  },
);

it("leaves a reopened conversation's new reply alone when its previous send arrives", () => {
  const s = sending(ticket.ticketId);
  const save = freezeSave(s, Send);
  save.compete(
    () => s.send({ _tag: "Opened", ticketId: null }).send({ _tag: "Edited", draft: "Plan lunch" }),
    () =>
      s
        .send({ _tag: "Opened", ticketId: ticket.ticketId })
        .loaded("detail", ticket)
        .send({ _tag: "Edited", draft: "Plan soup" }),
  );
  save.answer({
    _tag: "Answered",
    operationId: attempt(save.original).operationId,
    outcome: "accepted",
    error: "",
  });
  s.send({ _tag: "Submitted" });
  const next = attempt(freezeSave(s, Send).original);
  expect(next.proposal).toEqual({ ticketId: ticket.ticketId, text: "Plan soup" });
  expect(next.identity).not.toEqual(attempt(save.original).identity);
});
