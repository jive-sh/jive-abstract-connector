import { Effect, Option, Result } from "effect";
import { isRefused, refusedBecause, type Refused } from "../answers";
import { endForDisconnect } from "../before-end";
import { DISCONNECT_TRIES, NO_CONNECTION, type CredentialOperations } from "../core-engine";
import type { OrgConnectorMapping } from "../gateway/mapping";
import type { RpcCallContext } from "../gateway/protocol";
import type { PasskeySignerClient } from "../ports";
import type { SystemFailure } from "../system";
import type { WorkerExternalCall } from "./entrypoint";
import { forgetWorkerConnection } from "./secrets-forget";
import { createWorkerConnectionSecretsStore, type WorkerSqlAllResult, type WorkerSqlStatement } from "./secrets-store";

interface Cleanup<Token> {
  readonly beforeEnd: (call: WorkerExternalCall<Token>) => Effect.Effect<void, SystemFailure>;
}

interface Host<Token, Statement extends WorkerSqlStatement> {
  readonly db: {
    readonly prepare: (sql: string) => Omit<WorkerSqlStatement, "bind"> & { readonly bind: (...values: ReadonlyArray<unknown>) => Statement };
    readonly batch: (statements: Array<Statement>) => Promise<ReadonlyArray<WorkerSqlAllResult>>;
  };
  readonly requireAccountActivation: boolean;
  readonly passkeySigner: PasskeySignerClient;
  readonly credentials: Pick<CredentialOperations<Token>, "system" | "maybeConnectionKey" | "tokenOf" | "secretsOf" | "end">;
  readonly maybeCleanup: Option.Option<Cleanup<Token>>;
}

interface AuthorizedDisconnect {
  readonly mapping: Pick<OrgConnectorMapping, "active" | "connector" | "organizationUuid" | "organizationSlug">;
  readonly context: RpcCallContext;
  readonly connection: string;
  /** The organization's explicit owner decision, never copied from unvalidated RPC arguments. */
  readonly forgetUnreadable: boolean;
}

type Removal = { readonly status: "missing" } | { readonly status: "disconnected" } | { readonly status: "disconnected"; readonly notEnded: string } | Refused;

function bindCleanup<Token>(receiver: Cleanup<Token>, input: Omit<WorkerExternalCall<Token>, "token">) {
  return ({ token }: { readonly token: Token }) => receiver.beforeEnd({ ...input, token });
}

/**
 * Private external-credential operation. The caller authenticates the mapping, checks
 * authorization and resolves the connection ID first. No projection is sent here.
 * A delivery retry must never re-enter this operation.
 */
export async function disconnectWorkerCredential<Token, Statement extends WorkerSqlStatement>(
  host: Host<Token, Statement>,
  request: AuthorizedDisconnect,
): Promise<Removal> {
  const { mapping, context, connection, forgetUnreadable } = request;
  const { credentials, maybeCleanup, passkeySigner, requireAccountActivation } = host;
  const { system } = credentials;
  if (
    !mapping.active ||
    mapping.connector !== system ||
    context.connector !== system ||
    context.organization !== mapping.organizationUuid ||
    context.target.kind !== "connection" ||
    context.target.action !== "disconnect" ||
    connection.trim().length === 0 ||
    Option.exists(context.connection, (id) => id !== connection)
  ) {
    return refusedBecause(NO_CONNECTION);
  }

  const organization = mapping.organizationSlug;
  const store = createWorkerConnectionSecretsStore({ db: host.db, system });
  for (let attempt = 0; attempt < DISCONNECT_TRIES; attempt += 1) {
    const readEffect = Effect.tryPromise({
      try: () => store.readAllowed({ connection, organization, checks: [], maybeTarget: Option.none() }),
      catch: () => refusedBecause("could not read the connection"),
    });
    const lookup = await Effect.runPromise(Effect.result(readEffect));
    if (Result.isFailure(lookup)) return lookup.failure;
    const access = lookup.success;
    if (isRefused(access)) return { status: "missing" };
    const read = access.connection;
    const cleanupInput: Omit<WorkerExternalCall<Token>, "token"> = {
      connection,
      organization,
      organizationUuid: mapping.organizationUuid,
      reach: access.reach,
      context: { ...context, reach: access.reach, connection: Option.some(connection) },
      passkeySigner,
    };
    const maybeBeforeEnd = Option.map(maybeCleanup, (receiver) => bindCleanup(receiver, cleanupInput));
    const ended = await endForDisconnect<Token>({ connection, read, credentials, maybeBeforeEnd });
    if (ended.status === "refused") return ended;
    if (ended.status === "unreadable" && !forgetUnreadable) return ended.refusal;

    const forgetEffect = forgetWorkerConnection<Statement>(host.db, {
      connection,
      organization,
      system,
      was: read.sealed,
      shared: read.shared,
      requireAccountActivation,
    });
    const removal = await Effect.runPromise(Effect.result(forgetEffect));
    if (Result.isFailure(removal)) return removal.failure;
    if (removal.success === "replaced") continue;
    if (ended.status === "unreadable") return { status: "disconnected", notEnded: ended.refusal.reason };
    return { status: "disconnected" };
  }
  return refusedBecause("the connection kept being replaced while it was ended");
}
