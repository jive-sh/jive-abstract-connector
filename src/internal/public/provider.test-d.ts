import type { DataModelFromSchemaDefinition, FunctionReference, RegisteredAction, RegisteredMutation, RegisteredQuery, SchemaDefinition } from "convex/server";
import type { Infer, ObjectType, VLiteral, VNull, VObject, VRecord, VString, v } from "convex/values";
import type { Effect, Schema } from "effect";
import type { ComponentApi as TemplateComponentApi } from "../../template/src/component/_generated/component";
import type { connectShared } from "../../testing/sample/connection";
import type { sampleHost } from "../../testing/sample/system";
import type {
  ConnectorComponentApi,
  ConnectorConnectionApi,
  DeviceSignInAttempt,
  LocalConnectorSystem,
  LocalSystemResource,
  OnName,
  OPERATION_DEFAULTS,
  ResourceTypeApi,
  SETUP_DEFAULTS,
  SystemCall,
  SystemError,
  SystemFailure,
  SystemLocalCall,
  SystemMutationCall,
  SystemPasskeyApproval,
  SystemQueryCall,
  SystemResolveResult,
  SystemResource,
  connectionTables,
  defineConnector,
  defineResourceType,
  ensuredOf,
  passkeyApproval,
  resourceRefOf,
} from "../../index";

type Repository = typeof sampleHost.resourceTypes.repository;
type Archive = Repository["operations"]["archiveLink"];
type WithArchive = Omit<Repository, "operations"> & {
  readonly operations: { readonly archiveLink: Omit<Archive, "args"> & { readonly args: { readonly ref: ReturnType<typeof v.string> } } };
};
type Expected = FunctionReference<
  "action",
  "internal",
  {
    connection: string;
    id: string;
    organization: string;
    ref: string;
  },
  { status: "issued"; url: string } | { status: "refused"; reason: string },
  "resource"
>;
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Check<T extends true> = T;
export type ArchiveLinkMatchesCodegen = Check<Equal<ResourceTypeApi<WithArchive, "resource">["archiveLink"], Expected>>;
/** What codegen writes for an argument a caller may leave out and for an answer of nothing, said with Convex's own types. */
type ParentArgs = ObjectType<{
  connection: VString;
  id: VString;
  organization: VString;
  spec: VObject<{ name: string }, Record<string, VString>>;
  source: VString<string, "optional">;
}>;
export type ParentOperationMatchesCodegen = Check<
  Equal<
    ResourceTypeApi<Repository, "resource">["previewImport"],
    FunctionReference<"action", "internal", ParentArgs, Infer<VNull> | { status: "refused"; reason: string }, "resource">
  >
>;

type TwoProviders = readonly [
  { kind: "git-host"; resourceTypes: Pick<typeof sampleHost.resourceTypes, "repository"> },
  { kind: "task-board"; resourceTypes: Pick<typeof sampleHost.resourceTypes, "issueTracker"> },
];
type Component = ConnectorComponentApi<TwoProviders, "resource">;
export type ConnectorChecksEveryProvider = Check<Equal<keyof Component, "connection" | "repositories" | "issueTrackers">>;
export type ConnectorChecksProviderFunctions = Check<Equal<Component["repositories"], ResourceTypeApi<Repository, "resource">>>;
/** The connection functions this abstract adds or extends on the provider contract, each exactly as codegen writes it. */
type AddedConnectionFunctions =
  | "clearGrants"
  | "connect"
  | "importSealed"
  | "issue"
  | "request"
  | "schema"
  | "options"
  | "forOrganization"
  | "configurePasskeySigner"
  | "completeSetupStep"
  | "startSetupStep"
  | "pollSetupStep";
export type TemplateMatchesConnectorConnectionApi = Check<
  Equal<
    { [Name in AddedConnectionFunctions]: Equal<TemplateComponentApi<"resource">["connection"][Name], ConnectorConnectionApi<"resource">[Name]> },
    { [Name in AddedConnectionFunctions]: true }
  >
>;
type ConnectRefusal = Extract<TemplateComponentApi<"resource">["connection"]["connect"]["_returnType"], { status: "refused" }>;
type DeviceRetry = Extract<DeviceSignInAttempt, { status: "retry" }>;
type Flatten<T> = { [K in keyof T]: T[K] };
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type OptionalDelay = Schema.Struct<{ readonly retryAfterMs: Schema.optionalKey<Schema.Number> }>["Type"];
export type ExchangeDelayIsOptional = Check<Equal<Pick<SystemFailure, "retryAfterMs">, OptionalDelay>>;
export type ConnectDelayIsOptional = Check<Equal<ConnectRefusal, Flatten<{ status: "refused"; reason: string } & Mutable<OptionalDelay>>>>;
type SharedReply = typeof connectShared extends RegisteredAction<"public", infer _Args, infer Reply> ? Awaited<Reply> : never;
export type SharedRefusalMatchesConnect = Check<Equal<Extract<SharedReply, { status: "refused" }>, ConnectRefusal>>;
export type RetryStillRequiresExtraMs = Check<Equal<DeviceRetry, Flatten<{ readonly status: "retry"; readonly extraMs: number } & OptionalDelay>>>;
export type ImportRefusalIsUnchanged = Check<
  Equal<Extract<ConnectorConnectionApi<"resource">["importSealed"]["_returnType"], { status: "refused" }>, RefusedResult>
>;
export type SetupStepsIsOptionalOnConnectorConnectionApi = Check<
  Record<never, never> extends Pick<ConnectorConnectionApi<"resource">, "setupSteps"> ? true : false
>;
export type TemplateSetupStepsMatchesConnectorConnectionApi = Check<
  Equal<TemplateComponentApi<"resource">["connection"]["setupSteps"], Required<ConnectorConnectionApi<"resource">>["setupSteps"]>
>;
export type ConnectorContractHasTheConnectorsConnectionApi = Check<Equal<Component["connection"], ConnectorConnectionApi<"resource">>>;
export type ConnectorConnectionHasNoOffers = Check<Equal<"offers" extends keyof ConnectorConnectionApi<"resource"> ? true : false, false>>;
export type TemplateConnectionHasNoOffers = Check<Equal<"offers" extends keyof TemplateComponentApi<"resource">["connection"] ? true : false, false>>;
export type ConnectorConnectionHasNoAllow = Check<Equal<"allow" extends keyof ConnectorConnectionApi<"resource"> ? true : false, false>>;
export type TemplateConnectionHasNoAllow = Check<Equal<"allow" extends keyof TemplateComponentApi<"resource">["connection"] ? true : false, false>>;
type ClearGrantsArgs = ObjectType<{ limit: ReturnType<typeof v.optional<ReturnType<typeof v.number>>> }>;
export type ClearGrantsMatchesCodegen = Check<
  Equal<
    ConnectorConnectionApi<"resource">["clearGrants"],
    FunctionReference<"mutation", "internal", ClearGrantsArgs, { deleted: number; done: boolean }, "resource">
  >
>;
export type ResolveMatchesCodegen = Check<
  Equal<
    ResourceTypeApi<Repository, "resource">["resolve"],
    FunctionReference<
      "action",
      "internal",
      { connection: string; name: string; organization: string },
      { status: "resolved"; immutableId: string } | { status: "not_found" } | { status: "refused"; reason: string },
      "resource"
    >
  >
>;
export type TemplateResolveMatchesConnectorResourceTypeApi = Check<
  Equal<TemplateComponentApi<"resource">["items"]["resolve"], ResourceTypeApi<Repository, "resource">["resolve"]>
>;
export type SystemCallHasReach = Check<Equal<SystemCall<string>["reach"], ReadonlyArray<string>>>;
export type SystemResourceHasOptionalResolve = Check<
  Equal<Required<SystemResource<Repository, string>>["resolve"], (input: SystemCall<string> & OnName) => Effect.Effect<SystemResolveResult, SystemError>>
>;

/** A resource type declaring an optional `setup` contract with required and optional linked cross-resource arguments. */
type PackageResource = VObject<{ id: string; name: string }, { id: VString; name: VString }>;
type PackageWithSetup = ReturnType<
  typeof defineResourceType<
    VObject<{ scope: string; name: string }, { scope: VString; name: VString }>,
    PackageResource,
    VObject<Record<string, never>, Record<string, never>>,
    VObject<{ scope: string }, { scope: VString }>,
    "read" | "publish",
    Record<never, never>,
    "scope" | "name",
    "scope" | "name",
    "scope",
    "packages",
    typeof SETUP_DEFAULTS & {
      readonly requires: "publish";
      readonly resourceArguments: readonly [
        { readonly argument: "repository"; readonly provider: "git-host"; readonly resourceType: "repository"; readonly optional: false },
        { readonly argument: "site"; readonly provider: "static-site-host"; readonly resourceType: "site"; readonly optional: true },
      ];
      readonly args: { readonly workflowFile: VString<string, "optional"> };
      readonly returns: ReturnType<typeof ensuredOf<PackageResource>>;
    },
    Record<never, never>
  >
>;

type PackageProvider = { readonly kind: "package-registry"; readonly resourceTypes: { readonly package: PackageWithSetup } };
type PackageComponent = ConnectorComponentApi<readonly [PackageProvider], "resource">;

type SetupOwnArgs = ObjectType<{
  repository: ReturnType<typeof resourceRefOf<"git-host", "repository">>;
  site: ReturnType<typeof v.optional<ReturnType<typeof resourceRefOf<"static-site-host", "site">>>>;
  workflowFile: VString<string, "optional">;
}>;
type ExpectedSetupArgs = ObjectType<{
  connection: VString;
  organization: VString;
  id: VString;
  repository: ReturnType<typeof resourceRefOf<"git-host", "repository">>;
  site: ReturnType<typeof v.optional<ReturnType<typeof resourceRefOf<"static-site-host", "site">>>>;
  workflowFile: VString<string, "optional">;
}>;
type ExpectedSetupReturns = Infer<ReturnType<typeof ensuredOf<PackageResource>>>;

export type SetupDeclaredRequiresMatchingComponentAction = Check<
  Equal<PackageComponent["packages"]["setup"], FunctionReference<"action", "internal", ExpectedSetupArgs, ExpectedSetupReturns, "resource">>
>;
export type SetupOmittedDoesNotRequireComponentAction = Check<Equal<"setup" extends keyof Component["repositories"] ? true : false, false>>;
export type SetupOmittedDoesNotRequireResourceTypeAction = Check<Equal<"setup" extends keyof ResourceTypeApi<Repository, "resource"> ? true : false, false>>;

type ExpectedSystemSetupReturns = Exclude<ExpectedSetupReturns, Infer<typeof passkeyApproval>> | SystemPasskeyApproval;

export type SetupDeclaredRequiresTypedSystemHandler = Check<
  Equal<
    SystemResource<PackageWithSetup, string>["setup"],
    (
      input: SystemCall<string> & { readonly id: string; readonly parts: Readonly<Record<string, string>> } & SetupOwnArgs,
    ) => Effect.Effect<ExpectedSystemSetupReturns, SystemError>
  >
>;
export type SetupOmittedDoesNotRequireSystemHandler = Check<Equal<"setup" extends keyof SystemResource<Repository, string> ? true : false, false>>;

type ExpectedRepositoryRef = ObjectType<{
  provider: VLiteral<"git-host">;
  resourceType: VLiteral<"repository">;
  id: VString;
  system: VString<string, "optional">;
  parts: VRecord<Record<string, string>, VString, VString, "optional">;
  immutableId: VString<string, "optional">;
}>;
type PackageSetupActionArgs = PackageComponent["packages"]["setup"]["_args"];
type PackageSetupHandlerInput = Parameters<SystemResource<PackageWithSetup, string>["setup"]>[0];
type LinkedRepoWithImmutableId = {
  provider: "git-host";
  resourceType: "repository";
  id: "acme/site";
  system: "github";
  immutableId: "123456789";
};
type LinkedRepoWithoutImmutableId = {
  provider: "git-host";
  resourceType: "repository";
  id: "acme/site";
  system: "github";
};
type LinkedRepoWithInvalidImmutableId = {
  provider: "git-host";
  resourceType: "repository";
  id: "acme/site";
  system: "github";
  immutableId: number;
};

export type SetupComponentActionRepositoryMatchesResourceRefWithImmutableId = Check<Equal<PackageSetupActionArgs["repository"], ExpectedRepositoryRef>>;
export type SetupSystemHandlerRepositoryMatchesResourceRefWithImmutableId = Check<Equal<PackageSetupHandlerInput["repository"], ExpectedRepositoryRef>>;
export type SetupComponentActionAcceptsImmutableId = Check<
  {
    connection: string;
    organization: string;
    id: string;
    repository: LinkedRepoWithImmutableId;
  } extends PackageSetupActionArgs
    ? true
    : false
>;
export type SetupComponentActionAllowsOmittingImmutableId = Check<
  {
    connection: string;
    organization: string;
    id: string;
    repository: LinkedRepoWithoutImmutableId;
  } extends PackageSetupActionArgs
    ? true
    : false
>;
export type SetupComponentActionRejectsNonStringImmutableId = Check<
  Equal<LinkedRepoWithInvalidImmutableId extends PackageSetupActionArgs["repository"] ? true : false, false>
>;
export type SetupSystemHandlerAcceptsImmutableId = Check<LinkedRepoWithImmutableId extends PackageSetupHandlerInput["repository"] ? true : false>;
export type SetupSystemHandlerAllowsOmittingImmutableId = Check<LinkedRepoWithoutImmutableId extends PackageSetupHandlerInput["repository"] ? true : false>;

/** Operation execution kinds (`action`, `mutation`, `query` + `watchable`) and org-local (`auth: "none"`) connector types. */
type TaskResource = VObject<{ id: string }, { id: VString }>;
type TaskType = ReturnType<
  typeof defineResourceType<
    VObject<{ id: string }, { id: VString }>,
    TaskResource,
    VObject<Record<string, never>, Record<string, never>>,
    VObject<Record<string, never>, Record<string, never>>,
    "read" | "execute",
    {
      readonly claim: typeof OPERATION_DEFAULTS & {
        readonly execution: "mutation";
        readonly args: { readonly worker: VString };
        readonly returns: VString;
        readonly requires: "execute";
      };
      readonly watch: typeof OPERATION_DEFAULTS & {
        readonly execution: "query";
        readonly watchable: true;
        readonly args: { readonly limit: VString };
        readonly returns: VString;
        readonly requires: "read";
      };
      readonly ping: typeof OPERATION_DEFAULTS & {
        readonly args: { readonly note: VString };
        readonly returns: VString;
        readonly requires: "read";
      };
    },
    "id",
    "id",
    "id",
    "tasks"
  >
>;
type WorkpoolProvider = { readonly kind: "workpool"; readonly resourceTypes: { readonly task: TaskType } };
type WorkpoolComponent = ConnectorComponentApi<readonly [WorkpoolProvider], "resource">;
type RefusedResult = { status: "refused"; reason: string };

export type MutationOpMapsToMutationFunctionReference = Check<
  Equal<
    WorkpoolComponent["tasks"]["claim"],
    FunctionReference<"mutation", "internal", { connection: string; id: string; organization: string; worker: string }, string | RefusedResult, "resource">
  >
>;
export type WatchableQueryOpMapsToQueryFunctionReference = Check<
  Equal<
    WorkpoolComponent["tasks"]["watch"],
    FunctionReference<"query", "internal", { connection: string; id: string; limit: string; organization: string }, string | RefusedResult, "resource">
  >
>;
export type OmittedExecutionOpMapsToActionFunctionReference = Check<
  Equal<
    WorkpoolComponent["tasks"]["ping"],
    FunctionReference<"action", "internal", { connection: string; id: string; note: string; organization: string }, string | RefusedResult, "resource">
  >
>;

type CustomDataModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof connectionTables, true>>;
type LocalTaskHandlers = LocalSystemResource<TaskType, CustomDataModel>;
export type LocalMutationHandlerGetsMutationCall = Check<
  Equal<
    Parameters<LocalTaskHandlers["claim"]>[0],
    SystemMutationCall<CustomDataModel> & { readonly id: string; readonly parts: Readonly<Record<string, string>> } & { worker: string }
  >
>;
export type LocalQueryHandlerGetsQueryCall = Check<
  Equal<
    Parameters<LocalTaskHandlers["watch"]>[0],
    SystemQueryCall<CustomDataModel> & { readonly id: string; readonly parts: Readonly<Record<string, string>> } & { limit: string }
  >
>;
export type LocalActionHandlerGetsLocalCallWithoutToken = Check<
  Equal<
    Parameters<LocalTaskHandlers["ping"]>[0],
    SystemLocalCall & { readonly id: string; readonly parts: Readonly<Record<string, string>> } & { note: string }
  >
>;
export type LocalConnectorSystemAcceptsWorkpool = Check<
  LocalConnectorSystem<readonly [WorkpoolProvider], CustomDataModel> extends { readonly auth: "none"; readonly system: string } ? true : false
>;

type WorkpoolConnector = ReturnType<typeof defineConnector<readonly [WorkpoolProvider], never, CustomDataModel>>;
export const tasksModuleOf = (connector: WorkpoolConnector) => connector.resourceType("task");
type TaskOps = ReturnType<typeof tasksModuleOf>;
export type ResourceTypeCompilesMutationOpAsRegisteredMutation = Check<
  TaskOps["claim"] extends RegisteredMutation<"public", infer _Args, infer _Returns> ? true : false
>;
export type ResourceTypeCompilesQueryOpAsRegisteredQuery = Check<
  TaskOps["watch"] extends RegisteredQuery<"public", infer _Args, infer _Returns> ? true : false
>;
export type ResourceTypeCompilesActionOpAsRegisteredAction = Check<
  TaskOps["ping"] extends RegisteredAction<"public", infer _Args, infer _Returns> ? true : false
>;
export type LocalSystemResourceHasOptionalResolve = Check<
  Equal<
    Required<LocalSystemResource<TaskType, CustomDataModel>>["resolve"],
    (input: SystemLocalCall & OnName) => Effect.Effect<SystemResolveResult, SystemError>
  >
>;
