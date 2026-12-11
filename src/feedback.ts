import { Effect, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { privateHttp } from "./observability";
import { database, decodeStored } from "./storage";
import { FeedbackInputSchema, FeedbackSchema, feedbackURL, type Feedback } from "./feedback-contract";

/** Server-only delivery bindings; absent credentials leave drafts recoverable instead of faking acceptance. */
export type FeedbackEnv = {
  DB: D1Database;
  FEEDBACK_WEBHOOK_URL?: string;
  FEEDBACK_SIGNING_KEY?: string;
};

/** Requires household/write guards upstream; persists immutable context before signing and deduplicating delivery. */
export async function submitFeedback(
  request: Request,
  env: FeedbackEnv,
  delivery: Feedback["delivery"],
): Promise<Response> {
  const reply = (error: string, status: number) =>
    Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });

  if (request.method !== "POST") return reply("Use POST to file a ticket.", 405);
  // Bound the actual stream, not an attacker-controlled Content-Length header.
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  const reader = request.body?.getReader();

  if (!reader) return reply("Enter your request.", 400);

  try {
    while (true) {
      const chunk = await reader.read();

      if (chunk.done) break;
      bytes += chunk.value.byteLength;

      if (bytes > 32000) {
        await reader.cancel();

        return reply("Please keep your request under 4,000 characters.", 413);
      }

      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }

  let ticket;

  try {
    const body = new Uint8Array(bytes);
    let offset = 0;

    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }

    ticket = Schema.decodeUnknownSync(FeedbackInputSchema, { onExcessProperty: "error" })(
      JSON.parse(new TextDecoder().decode(body)),
    );
    ticket = {
      ...ticket,
      context: {
        ...ticket.context,
        page: { ...ticket.context.page, url: feedbackURL(ticket.context.page.url) },
      },
    };
  } catch {
    return reply("Enter a request of up to 4,000 characters with valid page context.", 400);
  }

  const outcome = await Effect.runPromise(
    deliverFeedback(env, ticket.id, JSON.stringify(ticket), { ...ticket, delivery }),
  );

  if (outcome === "queued")
    return Response.json(
      { id: ticket.id, status: "queued" },
      { status: 202, headers: { "Cache-Control": "no-store" } },
    );

  return {
    unconnected: reply("Ticket intake isn’t connected yet. Your draft is still here.", 503),
    busy: reply("A few tickets just came in. Please try again in ten minutes.", 429),
    conflict: reply("This ticket already has a different request. Close it and start a new ticket.", 409),
    rejected: reply("Amp couldn’t receive this ticket yet. Retry safely with the same draft.", 503),
    uncertain: reply("We couldn’t confirm delivery. Retry safely with the same draft.", 503),
  }[outcome];
}

/** A ticket was not confirmed as queued; message says whether resending is safe. */
export class FeedbackUnavailable extends Schema.TaggedError<FeedbackUnavailable>()("FeedbackUnavailable", {
  message: Schema.String,
}) {}

/** Why a ticket was not queued; every outcome except conflict leaves a same-ID retry safe. */
export type FeedbackOutcome = "queued" | "unconnected" | "busy" | "conflict" | "rejected" | "uncertain";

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
    yield* database(() =>
      env.DB.prepare(`INSERT OR IGNORE INTO feedback(id,body,envelope,createdAt)
      SELECT ?,?,?,? WHERE (SELECT COUNT(*) FROM feedback WHERE createdAt > ?) < 10`)
        .bind(id, body, envelope, Date.now(), Date.now() - 600000)
        .run(),
    );

    const row = yield* database(() =>
      env.DB.prepare("SELECT body,envelope,queued FROM feedback WHERE id=?").bind(id).first(),
    );

    if (row === null) return "busy" as const;
    const saved = yield* decodeSaved(row);

    if (saved.body !== body) return "conflict" as const;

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
    yield* database(() => env.DB.prepare("UPDATE feedback SET queued=1 WHERE id=?").bind(id).run());

    return "queued" as const;
  },
  // Neither errors nor outbound response bodies are logged: they may contain capabilities.
  Effect.catch(() => Effect.succeed("uncertain" as const)),
  privateHttp,
);

const decodeSaved = decodeStored(
  Schema.Struct({ body: Schema.String, envelope: Schema.String, queued: Schema.Literals([0, 1]) }),
);
