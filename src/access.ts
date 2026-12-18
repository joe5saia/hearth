import { Effect, Layer, ManagedRuntime, Ref, Schema } from "effect";
import { SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient, HttpClient } from "effect/http";
import { Jwks, Jwt } from "effect/jose";

const issuer = "https://saiaai.cloudflareaccess.com";

const ampIssuer = "https://ampcode.com/api/workload-identity";

/**
 * Verifies JWTs against one issuer's remote key set. The key set is built once per isolate, fetched once and reused
 * across requests until it expires; redirects are not followed, so it must come from the issuer itself.
 */
const keySet = (url: string) => {
  const make = () =>
    ManagedRuntime.make(
      Layer.mergeAll(Jwks.layerRemote({ url }), Signature.layerWebCrypto).pipe(
        Layer.provide([
          // The key-set fetch carries no client span or trace header to the issuer.
          Layer.succeed(HttpClient.TracerDisabledWhen, () => true),
          SecureRandom.layerWebCrypto,
          FetchHttpClient.layer.pipe(
            Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" })),
          ),
        ]),
      ),
    );

  const keys = Ref.makeUnsafe(make());

  // A failed fetch would refuse every request in the isolate for the key set's cooldown, so a fresh key set replaces
  // the one that failed and the next request fetches again. The cooldown still limits refetches for unknown key IDs.
  const retryKeysLater = (failed: ReturnType<typeof make>) =>
    Ref.modify(keys, (current) => (current === failed ? [true, make()] : [false, current])).pipe(
      Effect.flatMap((replaced) => (replaced ? Effect.promise(() => failed.dispose()) : Effect.void)),
    );

  return <S extends Schema.Constraint>(claims: S, token: string, options: Jwt.VerifyWithKeySetOptions) =>
    Ref.get(keys).pipe(
      Effect.flatMap((runtime) =>
        runtime.contextEffect.pipe(
          Effect.flatMap((context) =>
            Jwt.verifyWithKeySet(claims, token, options).pipe(Effect.provide(context)),
          ),
          Effect.tapError((error) =>
            error._tag === "JoseError" && error.reason._tag === "KeySetUnavailable"
              ? retryKeysLater(runtime)
              : Effect.void,
          ),
        ),
      ),
    );
};

const accessKeys = keySet(`${issuer}/cdn-cgi/access/certs`);

const ampKeys = keySet(`${ampIssuer}/jwks.json`);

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

  const { claims, registeredClaims } = yield* accessKeys(AccessClaims, token, {
    issuer,
    audience,
    algorithms: ["RS256"],
    requiredClaims: ["exp", "sub"],
  }).pipe(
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

// Amp's workload identity for one thread: `mcp` from a remote MCP definition, `exchanged` from an orb, such as a plugin.
const AmpClaims = Schema.Struct({
  user_id: Schema.String,
  thread_id: Schema.String.check(Schema.isMinLength(1)),
  token_use: Schema.Literals(["mcp", "exchanged"]),
});

/** Why an Amp identity was refused; `code` names the verification failure, never the token or its claims. */
export class AmpIdentityDenied extends Schema.TaggedError<AmpIdentityDenied>()("AmpIdentityDenied", {
  reason: Schema.Literals(["missing_token", "verification_failed", "unlisted_user"]),
  code: Schema.NullOr(Schema.String),
}) {}

/**
 * Verifies an Amp workload identity token minted for this origin and accepts only the Amp users the environment
 * lists, comma-separated. The identity is the thread owner's, also when other people prompt a shared thread.
 */
export const verifyAmpIdentity = Effect.fn("auth.ampIdentity")(function* (
  token: string | undefined,
  audience: string,
  users: string | undefined,
) {
  if (!token) return yield* new AmpIdentityDenied({ reason: "missing_token", code: null });

  const { claims, registeredClaims } = yield* ampKeys(AmpClaims, token, {
    issuer: ampIssuer,
    audience,
    algorithms: ["RS256"],
    requiredClaims: ["exp", "sub"],
  }).pipe(
    Effect.mapError(
      (error) =>
        new AmpIdentityDenied({
          reason: "verification_failed",
          code: error._tag === "JoseError" ? error.reason._tag : error._tag,
        }),
    ),
  );

  const listed = (users ?? "").split(",").map((user) => user.trim());

  if (!claims.user_id || !listed.includes(claims.user_id))
    return yield* new AmpIdentityDenied({ reason: "unlisted_user", code: null });

  return { userId: claims.user_id, threadId: claims.thread_id, expiresAt: registeredClaims.exp };
});
