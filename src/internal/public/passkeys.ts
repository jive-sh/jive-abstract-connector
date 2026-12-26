import { makeFunctionReference, type FunctionHandle } from "convex/server";
import type { Infer } from "convex/values";
import { Effect, Option, pipe } from "effect";
import type { connection } from "jive-abstract-resource-provider";
import type { passkeySigner, passkeySignerArgs } from "./account";
import type { SystemCtx, SystemFailure } from "./system";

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

/** Records that a step is done, for a connector whose own use of the account just proved it. */
export const recordSetupStep = (
  ctx: SystemCtx,
  input: { readonly connection: Infer<typeof connection>; readonly organization: string; readonly step: string },
): Effect.Effect<void, SystemFailure> =>
  Effect.tryPromise({ try: () => ctx.runMutation(recordStep, { ...input }), catch: () => failure("the setup step couldn't be recorded") });
