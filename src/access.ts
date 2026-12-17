import { Effect, Layer, ManagedRuntime, Ref, Schema } from "effect";
import { SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient, HttpClient } from "effect/http";
import { Jwks, Jwt } from "effect/jose";

const issuer = "https://saiaai.cloudflareaccess.com";

// Built once per isolate, so the Access key set is fetched once and reused across requests until it expires.
// Redirects are not followed: the key set must come from Access itself.
const makeKeys = () =>
  ManagedRuntime.make(
    Layer.mergeAll(
      Jwks.layerRemote({ url: `${issuer}/cdn-cgi/access/certs` }),
      Signature.layerWebCrypto,
    ).pipe(
      Layer.provide([
        // The key-set fetch carries no client span or trace header to Access.
        Layer.succeed(HttpClient.TracerDisabledWhen, () => true),
        SecureRandom.layerWebCrypto,
        FetchHttpClient.layer.pipe(
          Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" })),
        ),
      ]),
    ),
  );

type Keys = ReturnType<typeof makeKeys>;

const keys = Ref.makeUnsafe(makeKeys());

// A failed fetch would refuse every request in the isolate for the key set's cooldown, so a fresh key set replaces
// the one that failed and the next request fetches again. The cooldown still limits refetches for unknown key IDs.
const retryKeysLater = (failed: Keys) =>
  Ref.modify(keys, (current) => (current === failed ? [true, makeKeys()] : [false, current])).pipe(
    Effect.flatMap((replaced) => (replaced ? Effect.promise(() => failed.dispose()) : Effect.void)),
  );

// Claims Hearth reads besides the registered ones; others are ignored.
const AccessClaims = Schema.Struct({
  common_name: Schema.optionalKey(Schema.String),
  email: Schema.optionalKey(Schema.Unknown),
  name: Schema.optionalKey(Schema.Unknown),
});

/** Why an Access assertion was refused; `code` names the verification failure, never the token or its claims. */
export class AccessDenied extends Schema.TaggedError<AccessDenied>()("AccessDenied", {
  reason: Schema.Literals([
    "missing_assertion",
    "missing_audience",
    "verification_failed",
    "unrecognized_service_identity",
  ]),
  code: Schema.NullOr(Schema.String),
}) {}

/**
 * Verifies a Cloudflare Access assertion for one application, by its audience tag. Both Workers use it.
 * Returns the subject, which is empty for a service token, and the claims Hearth reads.
 */
export const verifyAccess = Effect.fn("auth.access")(function* (
  token: string | null,
  audience: string | undefined,
) {
  if (!token) return yield* new AccessDenied({ reason: "missing_assertion", code: null });

  if (!audience) return yield* new AccessDenied({ reason: "missing_audience", code: null });

  const runtime = yield* Ref.get(keys);

  const { claims, registeredClaims } = yield* runtime.contextEffect.pipe(
    Effect.flatMap((context) =>
      Jwt.verifyWithKeySet(AccessClaims, token, {
        issuer,
        audience,
        algorithms: ["RS256"],
        requiredClaims: ["exp", "sub"],
      }).pipe(Effect.provide(context)),
    ),
    Effect.tapError((error) =>
      error._tag === "JoseError" && error.reason._tag === "KeySetUnavailable"
        ? retryKeysLater(runtime)
        : Effect.void,
    ),
    Effect.mapError(
      (error) =>
        new AccessDenied({
          reason: "verification_failed",
          code: error._tag === "JoseError" ? error.reason._tag : error._tag,
        }),
    ),
  );

  return { ...claims, sub: registeredClaims.sub ?? "" };
});
