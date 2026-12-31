import { makeFunctionReference, type FunctionHandle } from "convex/server";
import type { Infer } from "convex/values";
import { Effect, Option, pipe } from "effect";
import type { connection } from "jive-abstract-resource-provider";
import type { passkeySigner, passkeySignerArgs } from "./account";
import { isPasskeySiteOrigin, passkeySiteUrl } from "./passkey-site";
import { assertValidSetupStepMethods } from "./setup-flow";
import type { OrganizationPasskeySetupStep, SystemCtx, SystemFailure } from "./system";
import { authenticatorDataFor, clientDataJSONOf, concatBytes, rawEcdsaToDer, sha256 } from "./webauthn";

/**
 * How a connector's code uses the organization's passkey. The private key stays on the organization's server. That
 * server gives each connector a handle to its signing function and a random key of the connector's own
 * (`connection.configurePasskeySigner`), and signs only for the sites the connector's identity declares
 * (`passkeySites`), whatever the connector asks for.
 */

export interface PasskeySignature {
  readonly credentialId: string;
  /** The raw 64-byte ECDSA P-256 signature, `r || s`. */
  readonly signature: ArrayBuffer;
}

type Signer = FunctionHandle<"action", Infer<typeof passkeySignerArgs>, PasskeySignature>;

const signerOf = makeFunctionReference<"query", { organization: string }, Infer<typeof passkeySigner>>("connection:passkeySignerOf");
const recordStep = makeFunctionReference<"mutation", { connection: Infer<typeof connection>; organization: string; step: string }, void>(
  "connection:recordSetupStep",
);

/** The server stores a handle as text; only one Convex made names a function. */
const isSigner = (signer: string): signer is Signer => signer.startsWith("function://");

const failure = (message: string): SystemFailure => ({ _tag: "SystemFailure", message, maybeCode: Option.none() });

/**
 * Signs a WebAuthn assertion (`authenticatorData || sha256(clientDataJSON)`) with the organization's passkey for `rpId`.
 * What the server throws is never repeated, since the call carries the connector's key.
 */
export const signWithOrganizationPasskey = (
  ctx: SystemCtx,
  input: {
    readonly organization: string;
    readonly rpId: string;
    readonly maybeCredentialId: Option.Option<string>;
    readonly signedBytes: ArrayBuffer;
  },
): Effect.Effect<PasskeySignature, SystemFailure> =>
  Effect.gen(function* () {
    const { organization, rpId, maybeCredentialId, signedBytes } = input;
    const maybeSigner = yield* pipe(
      Effect.tryPromise({
        try: () => ctx.runQuery(signerOf, { organization }),
        catch: () => failure("the organization's passkey signer couldn't be read"),
      }),
      Effect.map(Option.fromNullOr),
    );
    if (Option.isNone(maybeSigner) || !isSigner(maybeSigner.value.signer))
      return yield* Effect.fail(failure("the organization's server gave this connector no passkey signer"));
    const { signer, key } = { ...maybeSigner.value, signer: maybeSigner.value.signer };
    const { credentialId, signature } = yield* Effect.tryPromise({
      try: () =>
        ctx.runAction(signer, {
          key,
          rpId,
          signedBytes,
          ...Option.match(maybeCredentialId, { onNone: () => ({}), onSome: (id) => ({ credentialId: id }) }),
        }),
      catch: () => failure(`the organization's passkey for ${rpId} couldn't sign`),
    });
    return { credentialId, signature };
  });

/** A WebAuthn assertion of the organization's passkey, as a site's own page would post it once each part is base64url. */
export interface OrganizationPasskeyAssertion {
  readonly credentialId: string;
  /** `{"type":"webauthn.get","challenge","origin","crossOrigin":false}` in UTF-8. */
  readonly clientDataJSON: Uint8Array<ArrayBuffer>;
  /** `sha256(rpId)`, the user-present and user-verified flags, and a zero signature counter. */
  readonly authenticatorData: Uint8Array<ArrayBuffer>;
  /** ES256 over `authenticatorData || sha256(clientDataJSON)`, in ASN.1 DER. */
  readonly signature: Uint8Array<ArrayBuffer>;
}

/**
 * Answers a site's WebAuthn request (`navigator.credentials.get`) for `challenge` with the organization's passkey for
 * `rpId`, as a browser at `origin` would. `origin` must be an https origin of `rpId`'s site, and the server signs through
 * `signWithOrganizationPasskey`, so only for a site the connector's identity declares.
 */
export const buildOrganizationPasskeyAssertion = (
  ctx: SystemCtx,
  input: {
    readonly organization: string;
    readonly rpId: string;
    readonly origin: string;
    readonly challenge: Uint8Array;
    readonly maybeCredentialId: Option.Option<string>;
  },
): Effect.Effect<OrganizationPasskeyAssertion, SystemFailure> =>
  Effect.gen(function* () {
    const { organization, rpId, origin, challenge, maybeCredentialId } = input;
    if (!isPasskeySiteOrigin({ rpId, origin })) return yield* Effect.fail(failure(`${origin} is no https origin of ${rpId}`));
    const clientDataJSON = clientDataJSONOf({ challenge, origin });
    const authenticatorData = yield* authenticatorDataFor(rpId);
    const signedBytes = concatBytes([authenticatorData, yield* sha256(clientDataJSON)]);
    const { credentialId, signature } = yield* signWithOrganizationPasskey(ctx, { organization, rpId, maybeCredentialId, signedBytes: signedBytes.buffer });
    const maybeDer = rawEcdsaToDer(new Uint8Array(signature));
    if (Option.isNone(maybeDer)) return yield* Effect.fail(failure(`the organization's passkey for ${rpId} gave no P-256 signature`));
    return { credentialId, clientDataJSON, authenticatorData, signature: maybeDer.value };
  });

/** Who a setup step's `guide` is for. */
type GuideInput = Parameters<OrganizationPasskeySetupStep<unknown>["guide"]>[0];

interface PasskeyStepOptions<Token> extends Pick<OrganizationPasskeySetupStep<Token>, "methods" | "prove"> {
  /** Its name in the account's status: "passkey". */
  readonly step: string;
  readonly rpId: string;
  readonly instructions: (on: GuideInput) => string;
  /** The path of the site's page where the person adds a security key to this account, one segment each, unencoded. */
  readonly pagePathSegmentsOf: (on: GuideInput) => Option.Option<ReadonlyArray<string>>;
}

/**
 * The `OrganizationPasskey` setup step of a connector whose system takes the organization's passkey as a security key. Its
 * link is always a page at `rpId`'s own site, `https://<rpId>/<pathSegments>`, and none where `pagePathSegmentsOf` gives
 * none or a path that isn't one (`passkeySiteUrl`). Throws for an `rpId` that is no host name, as `defineConnector` does for
 * what a connector declares wrong.
 */
export const organizationPasskeyStep = <Token>(input: PasskeyStepOptions<Token>): OrganizationPasskeySetupStep<Token> => {
  const { step, rpId, instructions, pagePathSegmentsOf, prove } = input;
  if (Option.isNone(passkeySiteUrl({ rpId, pathSegments: [] }))) throw new Error(`the setup step "${step}" names "${rpId}", which is no site's host name`);
  const maybeMethods = Option.fromUndefinedOr(input.methods);
  if (Option.isSome(maybeMethods)) assertValidSetupStepMethods(step, maybeMethods.value);
  return {
    _tag: "OrganizationPasskey",
    step,
    rpId,
    guide: (on) => ({
      instructions: instructions(on),
      maybeUrl: Option.flatMap(pagePathSegmentsOf(on), (pathSegments) => passkeySiteUrl({ rpId, pathSegments })),
    }),
    prove,
    ...Option.match(maybeMethods, { onNone: () => ({}), onSome: (methods) => ({ methods: [...methods] }) }),
  };
};

/** Records that a step is done, for a connector whose own use of the account just proved it. */
export const recordSetupStep = (
  ctx: SystemCtx,
  input: { readonly connection: Infer<typeof connection>; readonly organization: string; readonly step: string },
): Effect.Effect<void, SystemFailure> =>
  Effect.tryPromise({ try: () => ctx.runMutation(recordStep, { ...input }), catch: () => failure("the setup step couldn't be recorded") });
