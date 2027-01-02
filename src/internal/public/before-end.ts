import { Option, type Effect } from "effect";
import { isRefused, runSystem, type Refused } from "./answers";
import { endCredential, openSealedCredential, type CredentialOperations } from "./core-engine";
import type { SealedConnectionRecord } from "./ports";
import type { SystemCall, SystemFailure } from "./system";

/** The host binds the system receiver and its own context before passing the hook. */
type BeforeEnd<Token> = (input: Pick<SystemCall<Token>, "connection" | "token">) => Effect.Effect<void, SystemFailure>;

// Only an opening failure is eligible for the caller's explicit forgetUnreadable path.
type DisconnectEnd = { readonly status: "shared" } | { readonly status: "unreadable"; readonly refusal: Refused } | { readonly status: "ended" } | Refused;

const cleanupFailure = () => "connection cleanup failed";

/**
 * One authorized external disconnect attempt. Use the same snapshot for cleanup and
 * revocation, even if another sign-in replaces it while the hook runs. The caller
 * owns detachment and removal against the original ciphertext. A refusal keeps it.
 */
export async function endForDisconnect<Token>(input: {
  readonly connection: SystemCall<Token>["connection"];
  readonly read: SealedConnectionRecord;
  readonly credentials: Pick<CredentialOperations<Token>, "system" | "maybeConnectionKey" | "tokenOf" | "secretsOf" | "end">;
  readonly maybeBeforeEnd: Option.Option<BeforeEnd<Token>>;
}): Promise<DisconnectEnd> {
  const { connection, read, credentials, maybeBeforeEnd } = input;
  if (read.shared) return { status: "shared" };

  const opened = await openSealedCredential(credentials, read);
  if (isRefused(opened)) return { status: "unreadable", refusal: opened };

  if (Option.isSome(maybeBeforeEnd)) {
    // Cleanup can fail with secrets outside the credential's known secret set.
    await runSystem("cleaning up the connection", cleanupFailure, () => maybeBeforeEnd.value({ connection, token: opened.token }));
  }
  const maybeNotEnded = await endCredential(credentials, opened);
  return Option.isSome(maybeNotEnded) ? maybeNotEnded.value : { status: "ended" };
}
