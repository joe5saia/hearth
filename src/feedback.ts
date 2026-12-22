import type { Storage } from "./storage";
import { Effect, Option, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { privateHttp, record } from "./observability";
import { readBounded } from "./request-body";
import { execute, bookkeeping, database, decodeStored, Conflict, RetryMiss } from "./storage";
import { FeedbackInputSchema, FeedbackSchema, feedbackURL, type Feedback } from "./feedback-contract";

/** Server-only delivery bindings; absent credentials leave drafts recoverable instead of faking acceptance. */
export type FeedbackEnv = {
  DB: Storage;
  FEEDBACK_WEBHOOK_URL?: string;
  FEEDBACK_SIGNING_KEY?: string;
};

const reply = (error: string, status: number) =>
  Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });

const decodeTicket = Schema.decodeUnknownEffect(Schema.fromJsonString(FeedbackInputSchema), {
  onExcessProperty: "error",
});

/** Requires household/write guards upstream; persists immutable context before signing and deduplicating delivery. */
export const submitFeedback = Effect.fn("feedback.submit")(function* (
  request: Request,
  env: FeedbackEnv,
  delivery: Feedback["delivery"],
) {
  if (request.method !== "POST") return reply("Use POST to file a ticket.", 405);

  // Bound the actual stream, not an attacker-controlled Content-Length header.
  const body = yield* readBounded(request, 32000).pipe(
    Effect.catchTags({
      BodyTooLarge: () => Effect.succeed(reply("Please keep your request under 4,000 characters.", 413)),
      BodyUnreadable: () => Effect.succeed(reply("Enter your request.", 400)),
    }),
  );

  if (body instanceof Response) return body;

  const decoded = yield* decodeTicket(body).pipe(Effect.option);

  if (Option.isNone(decoded))
    return reply("Enter a request of up to 4,000 characters with valid page context.", 400);

  const ticket = {
    ...decoded.value,
    context: {
      ...decoded.value.context,
      page: { ...decoded.value.context.page, url: feedbackURL(decoded.value.context.page.url) },
    },
  };

  const outcome = yield* deliverFeedback(env, ticket.id, JSON.stringify(ticket), { ...ticket, delivery });

  if (outcome === "queued")
    return Response.json(
      { id: ticket.id, status: "queued" },
      { status: 202, headers: { "Cache-Control": "no-store" } },
    );

  if (outcome !== "busy" && outcome !== "conflict")
    yield* record("api_failure", { reason: `feedback_${outcome}`, outcome: "error" });

  return {
    unconnected: reply("Ticket intake isn’t connected yet. Your draft is still here.", 503),
    busy: reply("A few tickets just came in. Please try again in ten minutes.", 429),
    conflict: reply("This ticket already has a different request. Close it and start a new ticket.", 409),
    rejected: reply("Amp couldn’t receive this ticket yet. Retry safely with the same draft.", 503),
    uncertain: reply("We couldn’t confirm delivery. Retry safely with the same draft.", 503),
  }[outcome];
});

/** A ticket was not confirmed as queued; message says whether resending is safe. */
export class FeedbackUnavailable extends Schema.TaggedError<FeedbackUnavailable>()("FeedbackUnavailable", {
  message: Schema.String,
  outcome: Schema.Literals(["unconnected", "busy", "conflict", "rejected", "uncertain"]),
}) {}

/** Why a ticket was not queued; every outcome except conflict leaves a same-ID retry safe. */
export type FeedbackOutcome = "queued" | FeedbackUnavailable["outcome"];

/**
 * Persists the immutable ticket once, then signs and delivers its exact stored envelope to the Amp intake.
 * Never fails: a failure that may have reached the intake is reported as uncertain.
 */
export const deliverFeedback = Effect.fn("feedback.deliver")(
  function* (env: FeedbackEnv, id: string, body: string, ticket: Feedback) {
    const { FEEDBACK_WEBHOOK_URL: webhook, FEEDBACK_SIGNING_KEY: secret } = env;

    if (!webhook || !secret) return "unconnected" as const;

    // Server identity and receipt/correlation data never come from client fields.
    // Persist once: retries retain the original receipt, identity and exact signed bytes.
    const envelope = JSON.stringify(yield* Schema.decodeUnknownEffect(FeedbackSchema)(ticket));
    // Atomic quota plus insert. Reusing an ID must never replace the original ask.
    const row = env.DB.prepare("SELECT body,envelope,queued FROM feedback WHERE id=?").bind(id);

    const decision = yield* execute(env.DB, { id, body, envelope }, ({ id, body, envelope }) => ({
      replay: "ticket",
      admission: {
        kind: "predicate",
        statements: [
          env.DB.prepare(`INSERT OR IGNORE INTO feedback(id,body,envelope,createdAt)
      SELECT ?,?,?,? WHERE (SELECT COUNT(*) FROM feedback WHERE createdAt > ?) < 10`).bind(
            id,
            body,
            envelope,
            Date.now(),
            Date.now() - 600000,
          ),
        ],
        test: { sql: "EXISTS (SELECT 1 FROM feedback WHERE id=? AND body=?)", bindings: [id, body] },
      },
      evidence: { sql: "json_object('id',?)", bindings: [id] },
      after: [row],
      miss: (result) =>
        result(row).results.length ? new Conflict({ message: "Feedback ID already used." }) : new RetryMiss(),
    })).pipe(
      Effect.catchTag("RetryMiss", () => Effect.succeed("busy" as const)),
      Effect.catchTag("Conflict", () => Effect.succeed("conflict" as const)),
    );

    if (decision === "busy" || decision === "conflict") return decision;
    const saved = yield* decodeSaved(decision.result(row).results[0]);

    if (saved.queued) return "queued" as const;

    const signature = yield* Effect.tryPromise(async () => {
      const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );

      return Array.from(
        new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(saved.envelope))),
        (value) => value.toString(16).padStart(2, "0"),
      ).join("");
    });

    const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk, HttpClient.withScope);

    const accepted = yield* client
      .execute(
        HttpClientRequest.post(webhook).pipe(
          HttpClientRequest.setHeaders({ "Idempotency-Key": id, "X-Hearth-Signature": signature }),
          HttpClientRequest.bodyText(saved.envelope, "application/json"),
        ),
      )
      .pipe(
        Effect.as(true),
        Effect.timeout("8 seconds"),
        // A non-2xx status proves the intake refused the ticket; transport failures prove nothing.
        Effect.catchTag("HttpClientError", (error) =>
          error.reason._tag === "StatusCodeError" ? Effect.succeed(false) : Effect.fail(error),
        ),
        Effect.scoped,
      );

    if (!accepted) return "rejected" as const;
    yield* database(() =>
      bookkeeping(env.DB, {
        replay: "intake",
        statement: env.DB.prepare("UPDATE feedback SET queued=1 WHERE id=? AND body=?").bind(id, body),
      }),
    );

    return "queued" as const;
  },
  // Neither errors nor outbound response bodies are logged: they may contain capabilities.
  Effect.catch(() => Effect.succeed("uncertain" as const)),
  privateHttp,
);

const decodeSaved = decodeStored(
  Schema.Struct({ body: Schema.String, envelope: Schema.String, queued: Schema.Literals([0, 1]) }),
);
