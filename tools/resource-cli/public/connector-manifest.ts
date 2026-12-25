import { Result, Schema } from "effect";
import { ExtensionPageFlowSchema, validateExtensionPageFlows } from "jive-abstract-connector";
import { CLIENT_ENTRYPOINT, COMPONENT_CONFIG_FILE } from "../common/constants";

/**
 * What a connector's published manifest declares about installing it, under `jive.connector`. The build reads it from
 * the connector's own built modules, so an installing organization reads it from npm and never parses the package's
 * code: the organization's `installed.ts` imports `identity` from the package's main entry, and its `convex.config.ts`
 * mounts the component under `component`, giving it the variables of `environment` it has values for.
 */

/** The key of `jive` the block is written under; a source package.json may not set it. */
export const CONNECTOR_MANIFEST_KEY = "connector";

const Identifier = Schema.String.check(Schema.isPattern(/^[A-Za-z_$][\w$]*$/));
/** An environment variable's name, as Convex takes it. */
const VariableName = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/));

export const ConnectorManifestSchema = Schema.Struct({
  /** The main entry's export that is the connector's `ConnectorIdentity`, such as `githubIdentity`. */
  identity: Identifier,
  /** The name the component's `defineComponent` gives it, which an organization mounts it under, such as `github`. */
  component: Identifier,
  /** Every environment variable the component declares, in the order it declares them. */
  environment: Schema.Array(VariableName),
  /** Optional validated declarative extension page flows declared on `identity.connect.extensionFlows`. */
  extensionFlows: Schema.optionalKey(Schema.Array(ExtensionPageFlowSchema)),
});
export type ConnectorManifest = typeof ConnectorManifestSchema.Type;

const ConnectorInputSchema = Schema.Struct({
  name: Schema.String,
  input: Schema.Union([
    Schema.Struct({ _tag: Schema.Literal("FreeText") }),
    Schema.Struct({ _tag: Schema.Literal("Choice"), options: Schema.Array(Schema.String) }),
  ]),
});

const ConnectorSignInStepsSchema = Schema.Union([
  Schema.Tuple([Schema.Struct({ kind: Schema.Literals(["device-code", "oauth-pkce"]) }), Schema.Struct({ kind: Schema.Literal("done") })]),
  Schema.Tuple([Schema.Struct({ kind: Schema.Literal("done") })]),
]);

/**
 * `ConnectorIdentity` (`src/internal/public/declaration.ts`) checked as a value, which the build needs and the
 * interface alone can't give; `connector-manifest.test-d.ts` holds the two types equal. An identity may carry more
 * fields, such as `connectHosts`.
 */
export const ConnectorIdentitySchema = Schema.Struct({
  system: Schema.String,
  name: Schema.String,
  connect: Schema.NullOr(Schema.Struct({
    inputs: Schema.Array(ConnectorInputSchema),
    steps: ConnectorSignInStepsSchema,
    extensionFlows: Schema.optionalKey(Schema.Array(ExtensionPageFlowSchema)),
  })),
});

/**
 * Convex's analysis of a component definition (`definition.export()`, what Convex runs on every `convex.config.js` it
 * pushes): its name, and each environment variable it declares with that variable's validator. A definition shows
 * neither publicly.
 */
const ComponentAnalysisSchema = Schema.Struct({
  name: Schema.String,
  envVars: Schema.optionalKey(Schema.Array(Schema.Tuple([Schema.String, Schema.Unknown]))),
});

const isIdentity = Schema.is(ConnectorIdentitySchema);

const NOT_A_COMPONENT = `The default export of ${COMPONENT_CONFIG_FILE} isn't a component definition this Convex can analyze: export default defineComponent("<name>", { env })`;

const analysisOf = (component: unknown): Result.Result<typeof ComponentAnalysisSchema.Type, string> => {
  const analyze = typeof component === "object" && component !== null ? (component as { readonly export?: unknown }).export : undefined;
  if (typeof analyze !== "function") return Result.fail(NOT_A_COMPONENT);
  let analysis: unknown;
  try {
    analysis = analyze.call(component);
  } catch {
    return Result.fail(NOT_A_COMPONENT);
  }
  return Result.mapError(Schema.decodeUnknownResult(ComponentAnalysisSchema)(analysis), () => NOT_A_COMPONENT);
};

/**
 * The `jive.connector` block of a built connector, from its loaded modules: `entry` holds its main entry's exports by
 * name, of which exactly one must be a `ConnectorIdentity`, and `component` is the default export of its built
 * `convex.config.js`. Fails, naming what it found, for anything else.
 */
export const connectorManifestOf = (input: {
  readonly entry: Readonly<Record<string, unknown>>;
  readonly component: unknown;
}): Result.Result<ConnectorManifest, string> => Result.gen(function* () {
  const identities = Object.entries(input.entry).filter(([, value]) => isIdentity(value)).map(([name]) => name).sort();
  if (identities.length === 0) {
    return yield* Result.fail(`The main entry exports no ConnectorIdentity: export the connector's identity (its system, name and connect) from ${CLIENT_ENTRYPOINT}`);
  }
  if (identities.length > 1) {
    return yield* Result.fail(`The main entry exports more than one ConnectorIdentity (${identities.join(", ")}): export only the connector's own`);
  }
  const identityName = identities[0]!;
  const identity = input.entry[identityName] as typeof ConnectorIdentitySchema.Type;
  const validatedFlows = identity.connect !== null && identity.connect.extensionFlows !== undefined
    ? yield* validateExtensionPageFlows(identity.connect.extensionFlows)
    : undefined;
  const analysis = yield* analysisOf(input.component);
  const declared = analysis.envVars === undefined ? [] : analysis.envVars.map(([name]) => name);
  const candidate = validatedFlows !== undefined && validatedFlows.length > 0
    ? { identity: identityName, component: analysis.name, environment: declared, extensionFlows: validatedFlows }
    : { identity: identityName, component: analysis.name, environment: declared };
  return yield* Result.mapError(
    Schema.decodeUnknownResult(ConnectorManifestSchema)(candidate),
    () => `The identity's export (${identityName}), the component's name (${analysis.name}) and its environment variables (${declared.join(", ")}) must be names an organization can import and mount`,
  );
});
