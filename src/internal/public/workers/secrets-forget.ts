import { Array as Arr, Effect, Option, Schema } from "effect";
import { refusedBecause, type Refused } from "../answers";
import type { WorkerSqlAllResult } from "./secrets-store";

// D1 executes a batch in a single transaction. Keep the bound statement type private to
// the driver. A prepare-only adapter cannot safely emulate this with separate awaits.
interface AtomicDatabase<Statement> {
  readonly prepare: (sql: string) => { readonly bind: (...values: ReadonlyArray<string | number>) => Statement };
  readonly batch: (statements: Array<Statement>) => Promise<ReadonlyArray<WorkerSqlAllResult>>;
}

interface ForgetInput {
  readonly connection: string;
  readonly system: string;
  readonly organization: string;
  readonly was: string;
  readonly shared: boolean;
  readonly requireAccountActivation: boolean;
}

const REMEMBER_INCUMBENT = `INSERT INTO connector_account_admission (organization, system, incumbent, active)
SELECT ?, system, connection, 0 FROM connector_connections AS c
WHERE connection = ? AND system = ? AND sealed = ? AND shared = ?
  AND ((shared = 0 AND organization = ?) OR (shared = 1 AND EXISTS (
    SELECT 1 FROM connector_connection_uses AS u WHERE u.connection = c.connection AND u.organization = ?
  )))
ON CONFLICT (organization, system) DO NOTHING`;

const CLEAR_SHARED_SETUP = `DELETE FROM connector_completed_setup_steps
WHERE connection = ? AND organization = ? AND EXISTS (
  SELECT 1 FROM connector_connections AS c
  JOIN connector_connection_uses AS u ON u.connection = c.connection
  WHERE c.connection = connector_completed_setup_steps.connection AND c.system = ? AND c.sealed = ?
    AND c.shared = 1 AND u.organization = connector_completed_setup_steps.organization
)`;

const DETACH_USE = `DELETE FROM connector_connection_uses
WHERE connection = ? AND organization = ? AND EXISTS (
  SELECT 1 FROM connector_connections AS c
  WHERE c.connection = connector_connection_uses.connection AND c.system = ? AND c.sealed = ? AND c.shared = 1
)`;

const REMOVE_DIRECT = `DELETE FROM connector_connections
WHERE connection = ? AND organization = ? AND system = ? AND sealed = ? AND shared = 0`;

// A missing attachment is already forgotten. Only a sign-in the caller can still use
// warrants another read and end attempt. Never reveal another organization's replacement.
const FORGET_RESULT = `SELECT CASE WHEN EXISTS (
  SELECT 1 FROM connector_connections AS c
  WHERE connection = ? AND system = ?
    AND ((shared = 0 AND organization = ?) OR (shared = 1 AND EXISTS (
      SELECT 1 FROM connector_connection_uses AS u WHERE u.connection = c.connection AND u.organization = ?
    )))
) THEN 'replaced' ELSE 'forgotten' END AS outcome`;

const decodeOutcome = Schema.decodeUnknownOption(Schema.Tuple([Schema.Struct({ outcome: Schema.Literals(["forgotten", "replaced"]) })]));

/** After readAllowed, compare the observed ciphertext and kind again inside the removal transaction. */
export function forgetWorkerConnection<Statement>(db: AtomicDatabase<Statement>, input: ForgetInput): Effect.Effect<"forgotten" | "replaced", Refused> {
  return Effect.gen(function* () {
    const { connection, organization, system, was, shared } = input;
    const failure = refusedBecause("could not confirm connection removal");
    const results = yield* Effect.tryPromise({
      try: () => {
        const statements: Array<Statement> = [];
        if (input.requireAccountActivation) {
          statements.push(db.prepare(REMEMBER_INCUMBENT).bind(organization, connection, system, was, shared ? 1 : 0, organization, organization));
        }
        if (shared) {
          statements.push(db.prepare(CLEAR_SHARED_SETUP).bind(connection, organization, system, was));
          statements.push(db.prepare(DETACH_USE).bind(connection, organization, system, was));
        } else {
          // The connection foreign key cascades to every setup step, across organizations.
          statements.push(db.prepare(REMOVE_DIRECT).bind(connection, organization, system, was));
        }
        statements.push(db.prepare(FORGET_RESULT).bind(connection, system, organization, organization));
        return db.batch(statements);
      },
      catch: () => failure,
    });
    const maybeOutcome = Option.flatMap(Arr.last(results), (result) => decodeOutcome(result.results));
    if (Option.isNone(maybeOutcome)) return yield* Effect.fail(failure);
    return maybeOutcome.value[0].outcome;
  });
}
