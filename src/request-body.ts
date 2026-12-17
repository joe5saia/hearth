import { Effect, Schema, Stream } from "effect";

/** The request body was longer than the route allows; reading stopped at the limit. */
export class BodyTooLarge extends Schema.TaggedError<BodyTooLarge>()("BodyTooLarge", {}) {}

/** The request body could not be read. */
export class BodyUnreadable extends Schema.TaggedError<BodyUnreadable>()("BodyUnreadable", {
  cause: Schema.Defect(),
}) {}

const empty: readonly Uint8Array[] = [];

/**
 * Reads a request body up to `limit` bytes, counting the stream itself rather than the caller's
 * Content-Length. Reading stops and the body is cancelled as soon as it passes the limit.
 */
export const readBounded = Effect.fnUntraced(function* (request: Request, limit: number) {
  const { body } = request;

  if (!body) return yield* new BodyUnreadable({ cause: new Error("No request body.") });

  const chunks = yield* Stream.fromReadableStream({
    evaluate: () => body,
    onError: (cause) => new BodyUnreadable({ cause }),
  }).pipe(
    Stream.runFoldEffect(
      () => ({ bytes: 0, chunks: empty }),
      (read, chunk: Uint8Array) =>
        read.bytes + chunk.byteLength > limit
          ? Effect.fail(new BodyTooLarge())
          : Effect.succeed({ bytes: read.bytes + chunk.byteLength, chunks: [...read.chunks, chunk] }),
    ),
  );

  const bytes = new Uint8Array(chunks.bytes);
  let offset = 0;

  for (const chunk of chunks.chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(bytes);
});
