import { Array as Arr, Option, Predicate, Record, Result, Schema, pipe } from "effect";
import {
  CANONICAL_TYPE_PATTERN,
  OptionalConnectorRuntimeFields,
  sitePageUrl,
  validateConnectorRuntimeConsistency,
  validateConnectorRuntimeMetadata,
  validateWebhookIngressDescriptor,
  WebhookIngressDescriptorSchema,
  WORKER_MANIFEST_STRICT_PARSE_OPTIONS,
} from "jive-abstract-connector";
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
const ConnectionOptionId = Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/));
const CanonicalType = Schema.String.check(Schema.isPattern(CANONICAL_TYPE_PATTERN));
const SignInHost = Schema.String.check(Schema.makeFilter((value) => Option.isSome(sitePageUrl({ host: value, pathSegments: [] }))));
const NonEmptyText = Schema.String.check(Schema.makeFilter((value) => value.trim().length > 0));

export const ConnectorManifestSchema = Schema.Struct({
  /** The main entry's export that is the connector's `ConnectorIdentity`, such as `githubIdentity`. */
  identity: Identifier,
  /** The name the component's `defineComponent` gives it, which an organization mounts it under, such as `github`. */
  component: Identifier,
  /** Every environment variable the component declares, in the order it declares them. */
  environment: Schema.Array(VariableName),
  /** Optional validated secret-free webhook ingress contract declared by the connector's identity. */
  webhookIngress: Schema.optionalKey(WebhookIngressDescriptorSchema),
  ...OptionalConnectorRuntimeFields.fields,
}).check(Schema.makeFilter(validateConnectorRuntimeConsistency));
export type ConnectorManifest = typeof ConnectorManifestSchema.Type;

/** Decodes an unknown `jive.connector` block against {@link ConnectorManifestSchema} with strict excess-property rejection. */
export const decodeConnectorManifest = Schema.decodeUnknownSync(ConnectorManifestSchema, WORKER_MANIFEST_STRICT_PARSE_OPTIONS);

/** Validates an unknown `jive.connector` block against {@link ConnectorManifestSchema} with strict excess-property rejection. */
export const validateConnectorManifest = (value: unknown): Result.Result<ConnectorManifest, string> =>
  Result.mapError(Schema.decodeUnknownResult(ConnectorManifestSchema, WORKER_MANIFEST_STRICT_PARSE_OPTIONS)(value), (error) => error.message);

const ConnectorInputSchema = Schema.Struct({
  name: Schema.String,
  input: Schema.Union([
    Schema.Struct({ _tag: Schema.Literal("FreeText") }),
    Schema.Struct({ _tag: Schema.Literal("Choice"), options: Schema.Array(Schema.String) }),
  ]),
  label: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  optional: Schema.optionalKey(Schema.Boolean),
  secret: Schema.optionalKey(Schema.Boolean),
  file: Schema.optionalKey(Schema.Boolean),
  multiline: Schema.optionalKey(Schema.Boolean),
});

const ConnectorSignInStepsSchema = Schema.Union([
  Schema.Tuple([Schema.Struct({ kind: Schema.Literals(["device-code", "oauth-pkce"]) }), Schema.Struct({ kind: Schema.Literal("done") })]),
  Schema.Tuple([Schema.Struct({ kind: Schema.Literal("done") })]),
]);

const ConnectorConnectDeclarationSchema = Schema.Struct({
  instructions: Schema.optionalKey(Schema.String),
  signInHost: Schema.optionalKey(SignInHost),
  deviceCodeHasUserCode: Schema.optionalKey(Schema.Boolean),
  inputs: Schema.Array(ConnectorInputSchema),
  steps: ConnectorSignInStepsSchema,
});

const ConnectorConnectionOptionSchema = Schema.Struct({
  id: ConnectionOptionId,
  label: NonEmptyText,
  description: NonEmptyText,
  canonicalType: Schema.optionalKey(CanonicalType),
  declaration: ConnectorConnectDeclarationSchema,
});

const UniqueConnectionOptionsSchema = Schema.Array(ConnectorConnectionOptionSchema).check(
  Schema.makeFilter((options) => options.length > 0 && new Set(options.map(({ id }) => id)).size === options.length),
);

const BaseConnectorIdentitySchema = Schema.Struct({
  system: Schema.String,
  name: Schema.String,
  signIn: Schema.Union([
    Schema.Struct({ _tag: Schema.Literal("NotOffered") }),
    Schema.Struct({ _tag: Schema.Literal("None") }),
    Schema.Struct({
      _tag: Schema.Literal("Offered"),
      declaration: ConnectorConnectDeclarationSchema,
      canonicalType: Schema.optionalKey(CanonicalType),
      label: Schema.optionalKey(NonEmptyText),
      description: Schema.optionalKey(NonEmptyText),
    }),
    Schema.Struct({
      _tag: Schema.Literal("Options"),
      options: UniqueConnectionOptionsSchema,
    }),
  ]),
  reach: Schema.Literals(["account", "repositoryOwner"]),
  passkeySites: Schema.Array(Schema.String),
});

/**
 * `ConnectorIdentity` (`src/internal/public/declaration.ts`) checked as a value, which the build needs and the
 * interface alone can't give; `connector-manifest.test-d.ts` holds the two types equal. An identity may carry more
 * fields, such as `connectHosts`.
 */
export const ConnectorIdentitySchema = Schema.Struct({
  ...BaseConnectorIdentitySchema.fields,
  webhookIngress: Schema.optionalKey(WebhookIngressDescriptorSchema),
  ...OptionalConnectorRuntimeFields.fields,
}).check(Schema.makeFilter(validateConnectorRuntimeConsistency));

/**
 * Convex's analysis of a component definition (`definition.export()`, what Convex runs on every `convex.config.js` it
 * pushes): its name, and each environment variable it declares with that variable's validator. A definition shows
 * neither publicly.
 */
const ComponentAnalysisSchema = Schema.Struct({
  name: Schema.String,
  envVars: Schema.OptionFromOptionalKey(Schema.Array(Schema.Tuple([Schema.String, Schema.Unknown]))),
});

const isBaseIdentity = Schema.is(BaseConnectorIdentitySchema);

const NOT_A_COMPONENT = `The default export of ${COMPONENT_CONFIG_FILE} isn't a component definition this Convex can analyze: export default defineComponent("<name>", { env })`;

const isDefinition = (component: unknown): component is { export(): unknown } =>
  Predicate.hasProperty(component, "export") && Predicate.isFunction(component.export);

const analysisOf = (component: unknown): Result.Result<typeof ComponentAnalysisSchema.Type, string> => {
  if (!isDefinition(component)) return Result.fail(NOT_A_COMPONENT);
  return pipe(
    Result.try(() => component.export()),
    Result.flatMap(Schema.decodeUnknownResult(ComponentAnalysisSchema)),
    Result.mapError(() => NOT_A_COMPONENT),
  );
};

/**
 * The `jive.connector` block of a built connector, from its loaded modules: `entry` holds its main entry's exports by
 * name, of which exactly one must be a `ConnectorIdentity`, and `component` is the default export of its built
 * `convex.config.js`. Fails, naming what it found, for anything else.
 */
export const connectorManifestOf = (input: {
  readonly entry: Readonly<Record<string, unknown>>;
  readonly component: unknown;
}): Result.Result<ConnectorManifest, string> =>
  Result.gen(function* () {
    const identities = Object.entries(input.entry)
      .filter(([, value]) => isBaseIdentity(value))
      .sort(([a], [b]) => a.localeCompare(b));
    if (Arr.isArrayEmpty(identities)) {
      return yield* Result.fail(
        `The main entry exports no ConnectorIdentity: export the connector's identity (its system, name, signIn, reach and passkeySites) from ${CLIENT_ENTRYPOINT}`,
      );
    }
    if (!Predicate.isTupleOf(identities, 1)) {
      const names = identities.map(([name]) => name);
      return yield* Result.fail(`The main entry exports more than one ConnectorIdentity (${names.join(", ")}): export only the connector's own`);
    }
    const [[identity, identityValue]] = identities;
    const maybeRawWebhookIngress = Predicate.isObject(identityValue)
      ? Option.flatMap(Record.get(identityValue, "webhookIngress"), Option.fromUndefinedOr)
      : Option.none();
    const maybeWebhookIngress = Option.isSome(maybeRawWebhookIngress)
      ? Option.some(
          yield* Result.mapError(
            validateWebhookIngressDescriptor(maybeRawWebhookIngress.value),
            (reason) => `Invalid webhookIngress on ${identity}: ${reason}`,
          ),
        )
      : Option.none();
    const maybeRawRuntime = Predicate.isObject(identityValue) ? Option.flatMap(Record.get(identityValue, "runtime"), Option.fromUndefinedOr) : Option.none();
    const maybeRawWorker = Predicate.isObject(identityValue) ? Option.flatMap(Record.get(identityValue, "worker"), Option.fromUndefinedOr) : Option.none();
    const maybeRuntimeMetadata =
      Option.isSome(maybeRawRuntime) || Option.isSome(maybeRawWorker)
        ? Option.some(
            yield* Result.mapError(
              validateConnectorRuntimeMetadata({
                ...Option.match(maybeRawRuntime, { onNone: () => ({}), onSome: (runtime) => ({ runtime }) }),
                ...Option.match(maybeRawWorker, { onNone: () => ({}), onSome: (worker) => ({ worker }) }),
                ...Option.match(maybeWebhookIngress, { onNone: () => ({}), onSome: (webhookIngress) => ({ webhookIngress }) }),
              }),
              (reason) => `Invalid runtime/worker manifest on ${identity}: ${reason}`,
            ),
          )
        : Option.none();
    const analysis = yield* analysisOf(input.component);
    const declared = pipe(
      analysis.envVars,
      Option.getOrElse(() => []),
      Arr.map(([name]) => name),
    );
    const candidate = {
      identity,
      component: analysis.name,
      environment: declared,
      ...Option.match(maybeWebhookIngress, { onNone: () => ({}), onSome: (webhookIngress) => ({ webhookIngress }) }),
      ...Option.match(maybeRuntimeMetadata, {
        onNone: () => ({}),
        onSome: (metadata) => ({
          ...Option.match(Option.fromUndefinedOr(metadata.runtime), { onNone: () => ({}), onSome: (runtime) => ({ runtime }) }),
          ...Option.match(Option.fromUndefinedOr(metadata.worker), { onNone: () => ({}), onSome: (worker) => ({ worker }) }),
        }),
      }),
    };
    return yield* Result.mapError(
      Schema.decodeUnknownResult(ConnectorManifestSchema, WORKER_MANIFEST_STRICT_PARSE_OPTIONS)(candidate),
      () =>
        `The identity's export (${identity}), the component's name (${analysis.name}) and its environment variables (${declared.join(", ")}) must be names an organization can import and mount`,
    );
  });
