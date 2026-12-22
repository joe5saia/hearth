import { Component } from "effect/ui";
import { HtmlCommand } from "effect/ui/html";
import { Story } from "effect/ui/testing";
import { expect, it, vi } from "vitest";
import type { FeedbackDraft } from "../../feedback-contract";
import { attempt, expectRetry, freezeSave } from "../saveRace";

vi.stubGlobal("location", new URL("http://localhost/?device=desktop"));

const { Feedback, Load, Save, Submit } = await import("./FeedbackForm");

const context: FeedbackDraft["context"] = {
  app: { name: "Hearth", build: "local" },
  page: {
    name: "shopping",
    detail: "Groceries",
    url: "https://example.org/#/shopping",
    view: {
      week: "2026-12-20",
      mode: "list",
      hideChecked: false,
      collection: "",
      search: "",
      selected: [],
      checklist: false,
    },
  },
  browser: {
    userAgent: "Desktop",
    language: "en",
    timeZone: "UTC",
    display: "browser",
    viewport: { width: 1200, height: 800, pixelRatio: 2 },
    touchPoints: 0,
    pointer: "fine",
    online: true,
  },
};

const ticket: FeedbackDraft = { schemaVersion: 2, id: crypto.randomUUID(), context, request: "More carrots" };

it("keeps the original ticket through lost acknowledgements and ignores its success on a new submission", () => {
  const s = Story.start(Feedback, { context })
    .resolve(Load, { _tag: "Loaded", ticket })
    .resolve(HtmlCommand.Focus, { found: true })
    .send({ _tag: "Submitted" });

  const save = freezeSave(s, Submit);
  const first = attempt(save.original);
  expect(first.proposal).toEqual({ schemaVersion: 2, request: ticket.request, context });
  expect(first.identity).toMatchObject({ id: ticket.id, clientSubmittedAt: expect.stringMatching(/Z$/) });
  save.compete(
    () => s.send({ _tag: "Edited", request: "Other" }),
    () => s.send({ _tag: "Submitted" }),
  );
  save.answer({
    _tag: "Answered",
    operationId: first.operationId,
    outcome: "unknown",
    error: "Not confirmed",
  });
  s.send({ _tag: "Submitted" });
  const retry = freezeSave(s, Submit);
  const operationId = expectRetry(first, attempt(retry.original));
  retry.answer({ _tag: "Answered", operationId, outcome: "unknown", error: "Not confirmed" });
  const next = { ...ticket, id: crypto.randomUUID(), request: "" };
  s.send({ _tag: "StartedNew" })
    .resolve(Load, { _tag: "Loaded", ticket: next })
    .send({ _tag: "Edited", request: "Add bread" })
    .resolve(Save, Component.noop)
    .send({ _tag: "Submitted" });
  const replacement = freezeSave(s, Submit);
  expect(replacement.original).toMatchObject({
    identity: { id: next.id },
    proposal: { context, request: "Add bread" },
  });
  s.send({ _tag: "Answered", operationId, outcome: "accepted", error: "" });
  replacement.answer({
    _tag: "Answered",
    operationId: attempt(replacement.original).operationId,
    outcome: "unknown",
    error: "Not confirmed",
  });
  s.send({ _tag: "Submitted" });
  const last = freezeSave(s, Submit);
  last.answer({
    _tag: "Answered",
    operationId: expectRetry(attempt(replacement.original), attempt(last.original)),
    outcome: "accepted",
    error: "",
  });
  s.send({ _tag: "Submitted" });
  last.noReplay();
});
